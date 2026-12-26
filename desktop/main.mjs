import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, screen, shell, Tray } from 'electron'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// 统一开发态与打包态 userData 到 %APPDATA%\Elysee
app.setName('Elysee')
if (process.platform === 'win32') {
  app.setAppUserModelId('com.elysee.desktop')
}
if (process.env.ELYS_USER_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.ELYS_USER_DATA_DIR))
} else {
  app.setPath('userData', path.join(app.getPath('appData'), 'Elysee'))
}
try {
  fs.mkdirSync(app.getPath('userData'), { recursive: true })
} catch { /* ignore */ }

const logPath = path.join(app.getPath('userData'), 'desktop.log')
const smokeRawGlobal = process.env.ELYS_SMOKE_EXIT_MS
const isSmokeMode = Boolean(smokeRawGlobal && /^\d+$/.test(smokeRawGlobal.trim()) && Number(smokeRawGlobal.trim()) > 0)

function logLine(msg) {
  try {
    const line = `[${new Date().toISOString()}] ${msg}\n`
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 256 * 1024) {
      fs.writeFileSync(logPath, line, 'utf8')
    } else {
      fs.appendFileSync(logPath, line, 'utf8')
    }
  } catch { /* ignore */ }
}

let mainWindow = null
let srv = null
let tray = null
let isQuitting = false
let closingServerPromise = null

/* ---------- 图标与资源路径 ---------- */

function resolveIconPath(filename) {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'icons', filename),
        path.join(__dirname, 'assets', filename),
      ]
    : [path.join(__dirname, 'assets', filename)]
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p
    } catch { /* ignore */ }
  }
  return candidates[0]
}

function loadNativeIcon(filenames) {
  for (const name of filenames) {
    const p = resolveIconPath(name)
    try {
      if (!fs.existsSync(p)) continue
      const img = nativeImage.createFromPath(p)
      if (img && !img.isEmpty()) return img
    } catch { /* ignore */ }
  }
  return nativeImage.createEmpty()
}

/* ---------- 窗口状态持久化 ---------- */

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeJsonSafe(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
  } catch { /* ignore */ }
}

function isRectVisibleOnAnyDisplay(bounds) {
  if (
    typeof bounds.x !== 'number' ||
    typeof bounds.y !== 'number' ||
    typeof bounds.width !== 'number' ||
    typeof bounds.height !== 'number'
  ) {
    return false
  }
  const displays = screen.getAllDisplays()
  return displays.some((d) => {
    const wa = d.workArea
    const overlapX = Math.min(bounds.x + bounds.width, wa.x + wa.width) - Math.max(bounds.x, wa.x)
    const overlapY = Math.min(bounds.y + bounds.height, wa.y + wa.height) - Math.max(bounds.y, wa.y)
    return overlapX >= 80 && overlapY >= 60
  })
}

function loadWindowState(statePath) {
  const defaults = { width: 1380, height: 880, isMaximized: false, closeToTray: false }
  const saved = readJsonSafe(statePath)
  if (!saved || typeof saved !== 'object') return defaults
  const width = Number.isFinite(saved.width) && saved.width >= 920 ? Math.round(saved.width) : defaults.width
  const height = Number.isFinite(saved.height) && saved.height >= 620 ? Math.round(saved.height) : defaults.height
  const state = {
    width,
    height,
    isMaximized: Boolean(saved.isMaximized),
    closeToTray: Boolean(saved.closeToTray),
  }
  if (isRectVisibleOnAnyDisplay({ x: saved.x, y: saved.y, width, height })) {
    state.x = Math.round(saved.x)
    state.y = Math.round(saved.y)
  }
  return state
}

/* ---------- 路径与默认工作区 ---------- */

function resolveDefaultWorkspace(configPath) {
  const cfg = readJsonSafe(configPath)
  const configured = cfg && typeof cfg.workspace === 'string' ? cfg.workspace.trim() : ''
  if (configured) {
    try {
      const resolved = path.resolve(configured)
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        return resolved
      }
    } catch { /* fallback */ }
  }
  try {
    const docs = app.getPath('documents')
    if (docs && fs.existsSync(docs) && fs.statSync(docs).isDirectory()) {
      return docs
    }
  } catch { /* fallback */ }
  return os.homedir()
}

async function closeServer() {
  if (closingServerPromise) return closingServerPromise
  if (!srv) return
  const target = srv
  srv = null
  closingServerPromise = (async () => {
    try {
      if (typeof target.close === 'function') {
        let timedOut = false
        await Promise.race([
          Promise.resolve(target.close()),
          new Promise((resolve) => setTimeout(() => {
            timedOut = true
            resolve()
          }, 3000)),
        ])
        if (timedOut) {
          logLine('closeServer timed out after 3000ms, forcing connection close')
          try { target.server?.closeAllConnections?.() } catch { /* ignore */ }
        }
      } else if (target.server) {
        if (typeof target.server.closeAllConnections === 'function') target.server.closeAllConnections()
        if (typeof target.server.close === 'function') {
          await Promise.race([
            new Promise((resolve) => target.server.close(() => resolve())),
            new Promise((resolve) => setTimeout(resolve, 3000)),
          ])
        }
      }
    } catch (err) {
      logLine(`closeServer error: ${err?.message || err}`)
    } finally {
      closingServerPromise = null
    }
  })()
  return closingServerPromise
}

function destroyTray() {
  if (!tray) return
  const t = tray
  tray = null
  try {
    if (!t.isDestroyed()) t.destroy()
  } catch { /* ignore */ }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (!mainWindow.isVisible()) mainWindow.show()
  if (process.platform === 'win32') {
    try {
      mainWindow.setAlwaysOnTop(true)
      mainWindow.setAlwaysOnTop(false)
    } catch { /* ignore */ }
  }
  mainWindow.focus()
}

/* ---------- 兜底异常记录 ---------- */

process.on('uncaughtException', (err) => {
  const detail = err?.stack || String(err)
  logLine(`uncaughtException: ${detail}`)
  console.error('[elysee-desktop] uncaughtException:', err)
  if (!isSmokeMode && app.isReady()) {
    try {
      dialog.showErrorBox('Elysee 运行异常', `${err?.message || err}\n\n日志：${logPath}`)
    } catch { /* ignore */ }
  }
})

process.on('unhandledRejection', (reason) => {
  const detail = reason?.stack || String(reason)
  logLine(`unhandledRejection: ${detail}`)
  console.error('[elysee-desktop] unhandledRejection:', reason)
})

/* ---------- 单实例锁与生命周期 ---------- */

const gotLock = app.requestSingleInstanceLock()

if (!gotLock) {
  logLine('second instance detected, quitting')
  app.quit()
} else {
  app.on('second-instance', () => {
    showMainWindow()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      isQuitting = true
      app.quit()
    }
  })

  app.on('before-quit', (event) => {
    isQuitting = true
    destroyTray()
    if (srv || closingServerPromise) {
      event.preventDefault()
      closeServer().finally(() => {
        app.quit()
      })
    }
  })

  app.on('will-quit', () => {
    destroyTray()
    if (srv) void closeServer()
  })

  app.whenReady().then(async () => {
    logLine(`app ready, packaged=${app.isPackaged}, userData=${app.getPath('userData')}`)
    // 注册标准编辑菜单以保障 Ctrl+C/V/X/A/Z/Y 快捷键在无边框窗口下始终生效，同时在 Windows 隐藏菜单栏
    const editMenu = Menu.buildFromTemplate([
      {
        label: '编辑',
        submenu: [
          { label: '撤销', role: 'undo' },
          { label: '重做', role: 'redo' },
          { type: 'separator' },
          { label: '剪切', role: 'cut' },
          { label: '复制', role: 'copy' },
          { label: '粘贴', role: 'paste' },
          { label: '粘贴为纯文本', role: 'pasteAndMatchStyle' },
          { label: '删除', role: 'delete' },
          { type: 'separator' },
          { label: '全选', role: 'selectAll' },
        ],
      },
    ])
    Menu.setApplicationMenu(editMenu)

    const coreDir = app.isPackaged
      ? path.join(process.resourcesPath, 'elys-core')
      : path.resolve(__dirname, '..')

    const { ElysStore } = await import(pathToFileURL(path.join(coreDir, 'store.mjs')).href)
    const { createServer } = await import(pathToFileURL(path.join(coreDir, 'web.mjs')).href)

    const userDataDir = app.getPath('userData')
    const ledgersDir = path.join(userDataDir, 'ledgers')
    fs.mkdirSync(ledgersDir, { recursive: true })

    const mainFile = path.join(ledgersDir, 'main.elys')
    if (!fs.existsSync(mainFile)) {
      const st = ElysStore.create(mainFile)
      st.close?.()
    }

    const configPath = path.join(userDataDir, 'config.json')
    const statePath = path.join(userDataDir, 'window-state.json')
    const initWorkspace = resolveDefaultWorkspace(configPath)

    srv = createServer({ file: mainFile, port: 0, workspace: initWorkspace, configPath })
    const listened = await srv.listen()
    const port = typeof listened === 'number' ? listened : srv.server?.address?.()?.port
    const baseUrl = `http://127.0.0.1:${port}/`
    logLine(`local server listening at ${baseUrl}, workspace=${initWorkspace}`)

    const winState = loadWindowState(statePath)

    const windowIcon = loadNativeIcon(['elysee.png', 'elysee.ico'])

    const win = new BrowserWindow({
      width: winState.width,
      height: winState.height,
      ...(typeof winState.x === 'number' && typeof winState.y === 'number'
        ? { x: winState.x, y: winState.y }
        : {}),
      minWidth: 920,
      minHeight: 620,
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: '#101114',
        symbolColor: '#8e96a6',
        height: 40,
      },
      backgroundColor: '#101114',
      autoHideMenuBar: true,
      show: false,
      icon: windowIcon.isEmpty() ? undefined : windowIcon,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    mainWindow = win
    if (process.platform !== 'darwin') {
      win.setMenuBarVisibility(false)
    }

    // 放行本地网关页面的剪贴板权限，确保复制按钮与粘贴始终可用
    win.webContents.session.setPermissionRequestHandler((_wc, permission, callback, details) => {
      const origin = details?.requestingUrl || ''
      if (
        origin.startsWith(baseUrl) &&
        (permission === 'clipboard-read' || permission === 'clipboard-sanitized-write')
      ) {
        callback(true)
        return
      }
      callback(false)
    })

    // 原生右键上下文菜单（支持输入框粘贴/剪切/撤销，以及对话/思考链/账本选区复制与全选）
    win.webContents.on('context-menu', (_event, params) => {
      const template = []
      if (params.isEditable) {
        template.push(
          { label: '撤销', role: 'undo', enabled: Boolean(params.editFlags?.canUndo) },
          { label: '重做', role: 'redo', enabled: Boolean(params.editFlags?.canRedo) },
          { type: 'separator' },
          { label: '剪切', role: 'cut', enabled: Boolean(params.editFlags?.canCut) },
          { label: '复制', role: 'copy', enabled: Boolean(params.editFlags?.canCopy) },
          { label: '粘贴', role: 'paste', enabled: Boolean(params.editFlags?.canPaste) },
          { label: '粘贴为纯文本', role: 'pasteAndMatchStyle', enabled: Boolean(params.editFlags?.canPaste) },
          { label: '删除', role: 'delete', enabled: Boolean(params.editFlags?.canDelete) },
          { type: 'separator' },
          { label: '全选', role: 'selectAll', enabled: Boolean(params.editFlags?.canSelectAll) },
        )
      } else {
        if (params.selectionText && params.selectionText.length > 0) {
          template.push({ label: '复制', role: 'copy' })
        }
        template.push({ label: '全选', role: 'selectAll' })
      }
      if (template.length > 0) {
        Menu.buildFromTemplate(template).popup({ window: win })
      }
    })

    let lastNormalBounds = {
      x: winState.x,
      y: winState.y,
      width: winState.width,
      height: winState.height,
    }
    let saveTimer = null
    const persistWindowState = () => {
      if (win.isDestroyed()) return
      const isMax = win.isMaximized()
      if (!isMax) {
        lastNormalBounds = win.getBounds()
      }
      writeJsonSafe(statePath, {
        ...lastNormalBounds,
        isMaximized: isMax,
        closeToTray: Boolean(winState.closeToTray),
      })
    }
    const scheduleSave = () => {
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(persistWindowState, 250)
    }

    win.on('resize', scheduleSave)
    win.on('move', scheduleSave)
    win.on('maximize', () => {
      persistWindowState()
      if (!win.isDestroyed()) win.webContents.send('win:maximized', true)
    })
    win.on('unmaximize', () => {
      persistWindowState()
      if (!win.isDestroyed()) win.webContents.send('win:maximized', false)
    })
    win.on('close', (event) => {
      if (saveTimer) clearTimeout(saveTimer)
      persistWindowState()
      if (!isQuitting && winState.closeToTray && tray && !tray.isDestroyed()) {
        event.preventDefault()
        win.hide()
      }
    })
    win.on('closed', () => {
      if (mainWindow === win) mainWindow = null
    })
    win.on('unresponsive', () => {
      logLine('mainWindow unresponsive')
    })
    win.on('responsive', () => {
      logLine('mainWindow responsive')
    })
    win.webContents.on('render-process-gone', async (_event, details) => {
      const reason = details?.reason || 'unknown'
      const exitCode = details?.exitCode ?? ''
      logLine(`render-process-gone: reason=${reason} exitCode=${exitCode}`)
      if (isQuitting || isSmokeMode || win.isDestroyed()) return
      try {
        const { response } = await dialog.showMessageBox(win, {
          type: 'error',
          title: 'Elysee 界面异常终止',
          message: `渲染进程意外退出（${reason}）`,
          detail: `您可以尝试立即重新加载界面恢复工作，或关闭窗口。\n日志：${logPath}`,
          buttons: ['重新加载界面', '关闭'],
          defaultId: 0,
          cancelId: 1,
        })
        if (response === 0 && !win.isDestroyed()) {
          win.webContents.reload()
        }
      } catch (err) {
        logLine(`render-process-gone dialog error: ${err?.message || err}`)
      }
    })

    /* ---------- Windows 右下角系统托盘 ---------- */

    const buildTrayMenu = () => {
      return Menu.buildFromTemplate([
        {
          label: '显示 Elysee 主窗口',
          click: () => showMainWindow(),
        },
        {
          label: '隐藏到系统托盘',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide()
          },
        },
        { type: 'separator' },
        {
          label: '关闭窗口时最小化到托盘',
          type: 'checkbox',
          checked: Boolean(winState.closeToTray),
          click: (item) => {
            winState.closeToTray = Boolean(item.checked)
            persistWindowState()
            if (tray && !tray.isDestroyed()) tray.setContextMenu(buildTrayMenu())
          },
        },
        {
          label: '打开账本目录',
          click: () => { shell.openPath(ledgersDir) },
        },
        {
          label: '打开运行日志',
          click: () => { shell.openPath(logPath) },
        },
        {
          label: '重新加载界面',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              showMainWindow()
              mainWindow.webContents.reload()
            }
          },
        },
        { type: 'separator' },
        {
          label: '退出 Elysee',
          click: async () => {
            isQuitting = true
            destroyTray()
            await closeServer()
            app.quit()
          },
        },
      ])
    }

    try {
      const trayIcon = loadNativeIcon(['elysee-tray.ico', 'elysee-tray.png', 'elysee.png'])
      if (!trayIcon.isEmpty()) {
        tray = new Tray(trayIcon)
        tray.setToolTip('Elysee')
        tray.setContextMenu(buildTrayMenu())
        tray.on('click', () => {
          if (!mainWindow || mainWindow.isDestroyed()) return
          if (mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused()) {
            mainWindow.hide()
          } else {
            showMainWindow()
          }
        })
        tray.on('double-click', () => showMainWindow())
        logLine('system tray created')
      } else {
        logLine('warning: tray icon image was empty')
      }
    } catch (trayErr) {
      logLine(`tray init failed: ${trayErr?.message || trayErr}`)
    }

    // 外链拦截：仅放行 http/https 至系统浏览器，拒绝其他协议与新窗口
    win.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          shell.openExternal(parsed.toString())
        }
      } catch { /* ignore */ }
      return { action: 'deny' }
    })

    win.webContents.on('will-navigate', (event, url) => {
      if (url.startsWith(baseUrl)) return
      event.preventDefault()
      try {
        const parsed = new URL(url)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          shell.openExternal(parsed.toString())
        }
      } catch { /* ignore */ }
    })

    // 快捷键：Ctrl+Shift+I / F12 开关 DevTools，Ctrl+R 刷新
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return
      const key = String(input.key || '').toLowerCase()
      const ctrlOrMeta = input.control || input.meta
      if (key === 'f12' || (ctrlOrMeta && input.shift && key === 'i')) {
        event.preventDefault()
        win.webContents.toggleDevTools()
      } else if (ctrlOrMeta && !input.shift && !input.alt && key === 'r') {
        event.preventDefault()
        win.webContents.reload()
      }
    })

    // 注册 IPC
    ipcMain.handle('win:minimize', () => {
      if (win && !win.isDestroyed()) win.minimize()
    })
    ipcMain.handle('win:toggleMaximize', () => {
      if (!win || win.isDestroyed()) return false
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
      return win.isMaximized()
    })
    ipcMain.handle('win:close', () => {
      if (win && !win.isDestroyed()) win.close()
    })
    ipcMain.handle('win:isMaximized', () => {
      return Boolean(win && !win.isDestroyed() && win.isMaximized())
    })
    ipcMain.handle('dialog:pickFolder', async (_e, defaultPath) => {
      const opts = { properties: ['openDirectory', 'createDirectory'] }
      if (typeof defaultPath === 'string' && defaultPath.trim()) {
        try {
          if (fs.existsSync(defaultPath)) opts.defaultPath = defaultPath
        } catch { /* ignore */ }
      }
      const res = win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts)
      if (res.canceled || !res.filePaths?.length) return null
      return res.filePaths[0]
    })
    ipcMain.handle('shell:openExternal', async (_e, url) => {
      try {
        const parsed = new URL(String(url || ''))
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
        await shell.openExternal(parsed.toString())
        return true
      } catch {
        return false
      }
    })
    ipcMain.handle('shell:openPath', async (_e, p) => {
      if (typeof p !== 'string' || !p.trim()) return 'invalid path'
      return shell.openPath(p)
    })
    ipcMain.handle('app:version', () => app.getVersion())
    ipcMain.handle('desktop:getPrefs', () => ({
      closeToTray: Boolean(winState.closeToTray),
    }))
    ipcMain.handle('desktop:setPrefs', (_e, patch) => {
      if (patch && typeof patch === 'object' && Object.prototype.hasOwnProperty.call(patch, 'closeToTray')) {
        winState.closeToTray = Boolean(patch.closeToTray)
        persistWindowState()
        if (tray && !tray.isDestroyed()) tray.setContextMenu(buildTrayMenu())
      }
      return { closeToTray: Boolean(winState.closeToTray) }
    })
    ipcMain.handle('clipboard:writeText', (_e, text) => {
      try {
        clipboard.writeText(String(text ?? ''))
        return true
      } catch {
        return false
      }
    })
    ipcMain.handle('clipboard:readText', () => {
      try {
        return clipboard.readText()
      } catch {
        return ''
      }
    })

    // 自动化验机诊断模式
    const smokeMs = isSmokeMode ? Number(smokeRawGlobal.trim()) : 0
    if (smokeMs > 0) {
      win.webContents.once('did-finish-load', () => {
        setTimeout(async () => {
          const title = win.isDestroyed() ? '' : win.getTitle()
          const hasTray = Boolean(tray && !tray.isDestroyed())
          console.log(`DESKTOP_SMOKE_OK port=${port} title=${title} tray=${hasTray} userData=${userDataDir}`)
          isQuitting = true
          destroyTray()
          await closeServer()
          app.quit()
        }, smokeMs)
      })
    }

    let shown = false
    let showFallbackTimer = null
    const clearShowFallback = () => {
      if (showFallbackTimer) {
        clearTimeout(showFallbackTimer)
        showFallbackTimer = null
      }
    }
    const showOnce = () => {
      clearShowFallback()
      if (shown || win.isDestroyed()) return
      shown = true
      if (winState.isMaximized) win.maximize()
      win.show()
      win.focus()
      logLine('window shown')
    }
    win.once('ready-to-show', showOnce)
    win.once('closed', clearShowFallback)
    showFallbackTimer = setTimeout(showOnce, 2500)

    await win.loadURL(baseUrl)
  }).catch(async (err) => {
    const detail = err?.stack || String(err)
    logLine(`startup error: ${detail}`)
    console.error('[elysee-desktop] startup error:', err)
    if (!isSmokeMode) {
      try {
        dialog.showErrorBox('Elysee 启动失败', `${err?.message || err}\n\n日志：${logPath}`)
      } catch { /* ignore */ }
    }
    destroyTray()
    await closeServer()
    app.quit()
  })
}
