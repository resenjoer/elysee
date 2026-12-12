# 可迁移性（MIGRATION）—— 基础约定

> 用户明确要求（2026-11-21）：**后期要能迁到 Linux，甚至跨系统迁移。现在就要打好基础。**

---

## 一、铁律：账本只存"可移植"的东西

| 层 | 规则 | 理由 |
|---|---|---|
| **路径** | 账本里**只存 POSIX 风格**（`art/a4.json`），读写时用 `paths.mjs` 转换 | Windows 的 `\` 搬到 Linux 就不认 |
| **编码** | UTF-8，**无 BOM** | BOM 会进第一个字段，污染解析 |
| **换行** | 写入一律 `\n`；读取容忍 `\r\n` | 被人用 Windows 编辑器改过也能读 |
| **时间** | ISO8601 带时区（`t:` 类型） | 不存本地时间戳 |
| **数字** | 统一 `n:`（不区分整数/浮点前缀） | 避免平台差异 |
| **排序** | 字段名排序固定 | 同一记录跨平台字节一致 |

---

## 二、平台差异只允许出现在三个地方

```
paths.mjs     —— 路径分隔符、默认 shell
sandbox.mjs   —— 执行后端（none/workspace/docker/bwrap/seatbelt/win-acl）
shell.mjs     —— 默认 shell 调用（与 portability-lint.mjs 放行名单一致）
```

**内核其余部分不得出现 `\`、`C:`、`powershell`、`win32` 之类的字面量。**

检查方法（CI 里可跑）：

```powershell
Get-ChildItem *.mjs | Where-Object { $_.Name -notmatch '^(test-|bench|run-|make-|verify-)' } |
  Select-String -Pattern 'powershell|win32|C:\\|\.exe'
# 只允许出现在 paths/sandbox/shell 三个文件里
```

---

## 三、执行后端：能力探测 + fail-closed

| 后端 | 平台 | 状态 |
|---|---|---|
| `none` | 全平台 | ✅ 本机直接执行 |
| `workspace` | 全平台 | ✅ 本机 + 路径/命令策略检查（**协作式，非强制**） |
| `docker` | 有 docker 时 | ✅ 容器隔离，默认 `--network none` |
| `bwrap` | Linux | ✅ 已实现（需 bwrap） |
| `seatbelt` | macOS | ✅ 已实现（需 sandbox-exec） |
| `win-acl` | Windows | ❌ **未实现**（需 Win32 FFI，参考 DSH 的 koffi 方案） |

**规则：探测不到就必须报错，绝不静默降级到裸执行。**

---

## 四、迁移检查清单（迁 Linux 前逐条过）

- [ ] 账本文件全部无 `\` 路径字段（`grep '\\\\' *.elys`）
- [ ] 所有相对路径以 `/` 分隔
- [ ] `ELYS_FILE` 等环境变量用 POSIX 路径
- [ ] 工件目录名与 id 大小写一致（Linux 区分大小写）
- [ ] 执行后端改成 `bwrap` 或 `none`（win-acl 只在 Windows 上存在）
- [ ] 归档包内的 `originalPath` 是 POSIX（已保证）
- [ ] 二进制镜像（`.elb`）跨平台无差异（纯字节，已保证）
- [ ] 跑 `node test-all.mjs` 必须全绿

---

## 五、已知的"不可移植"负债

| 项 | 影响 | 计划 |
|---|---|---|
| `win-acl` 未实现 | Windows 上没有强制隔离，只有协作式检查 | 可选：后续用 koffi 补 |
| `import-memory.mjs:18` 与 `trace.mjs:6` 硬编码 `D:/` | 非本机/Linux 跑默认值必报找不到路径（且 `portability-lint.mjs` 漏检正斜杠盘符 `D:/`） | 迁移前改为环境变量/相对路径，并补齐静态检查 |
| 测试里有 `D:/ai content/...` 硬编码 | 测试在 Linux 上要改路径 | 迁移动工时统一改成 `os.tmpdir()` |
| `bench-*.mjs` 里写死本机路径 | 同上 | 同上 |
| 无文件锁 | 两个进程同时写会坏 seq | 迁移后若有并发需求再做 |

---

## 六、迁移时的"验证脚本"

```js
// 迁到新系统后先跑这个，确认账本能读、路径能还原
import { ElysStore } from './store.mjs'
import { resolveStored } from './paths.mjs'
const st = ElysStore.open(process.env.ELYS_FILE)
const recs = st.readAll()
const bad = recs.filter((r) => r.path && r.path.includes('\\\\'))
console.log('记录数', recs.length, '含反斜杠路径', bad.length)
```

**含反斜杠路径 > 0 → 说明这份账本是在 Windows 上写的旧版本，需要一次批量重写。**

---

## 七、实测结果（2026-11-21）

**真机验证：Windows 11 + WSL2 Ubuntu（Node v22.22.1）**

| 平台 | 结果 |
|---|---|
| Windows（Node 24） | **351 项全过**（2026-11-21 基线）；截至 2026-12-12 回归扩至 **512 项全过** |
| Linux / WSL Ubuntu（Node 22） | **350 项全过**（2026-11-21 基线；新模块待随迁复跑） |

**结论：可迁移不是口号，是跑出来的。**

### 迁 Linux 时实际踩到并修掉的问题

| # | 问题 | 修法 |
|---|---|---|
| 1 | 工件路径写成 `art\a4.json`（反斜杠） | 账本只存 POSIX，`paths.mjs` 负责转换 |
| 2 | `shell.mjs` 硬编码 PowerShell 参数（`-NoProfile -Command`） | 用 `defaultShell()`，Linux 走 `bash -lc` |
| 3 | 工作区检查把带空格的路径截断（`D:\ai content`） | 分词后逐段拼接再判断 |
| 4 | 相对路径按进程 cwd 解析 | 改为按工作区根解析 |
| 5 | `cd` 检查被"非写操作提前返回"跳过 | 调整检查顺序 |
| 6 | 测试自己写死 PowerShell 命令/Windows 盘符 | 平台条件分支 + `os.tmpdir()` |

### WSL 环境准备（一次性）

```powershell
wsl --install -d Ubuntu --no-launch     # 装发行版
wsl --update                             # 更新内核
wsl -d Ubuntu -e bash -lc "apt-get update && apt-get install -y nodejs"
```

跑测试：

```powershell
wsl -d Ubuntu -e bash -lc 'rm -rf ~/elys && cp -r "/mnt/d/ai content/ds/exo/elys" ~/elys && cd ~/elys && node test-all.mjs'
```

**注意**：WSL 启动时会警告 NAT 网段与 Docker 默认网段（172.17.144.0/20）冲突——本机没装 Docker，无害。真要装 Docker 需先改网段。
