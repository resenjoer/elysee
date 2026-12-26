'use strict'

const { contextBridge, ipcRenderer } = require('electron')

const desktopApi = {
  isDesktop: true,
  platform: process.platform,
  minimize: () => ipcRenderer.invoke('win:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('win:toggleMaximize'),
  close: () => ipcRenderer.invoke('win:close'),
  isMaximized: () => ipcRenderer.invoke('win:isMaximized'),
  onMaximizedChange: (cb) => {
    if (typeof cb !== 'function') return () => {}
    const fn = (_e, v) => cb(Boolean(v))
    ipcRenderer.on('win:maximized', fn)
    return () => ipcRenderer.removeListener('win:maximized', fn)
  },
  pickFolder: (defaultPath) => ipcRenderer.invoke('dialog:pickFolder', defaultPath),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
  getVersion: () => ipcRenderer.invoke('app:version'),
  getPrefs: () => ipcRenderer.invoke('desktop:getPrefs'),
  setPrefs: (patch) => ipcRenderer.invoke('desktop:setPrefs', patch),
  clipboardWriteText: (text) => ipcRenderer.invoke('clipboard:writeText', text),
  clipboardReadText: () => ipcRenderer.invoke('clipboard:readText'),
}

contextBridge.exposeInMainWorld('elyseeDesktop', desktopApi)
contextBridge.exposeInMainWorld('ELYSEE_DESKTOP', desktopApi)
