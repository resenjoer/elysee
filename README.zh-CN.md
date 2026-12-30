<p align="center">
  <img src="./ui/elysee-wordmark.png" alt="Elysee" width="300" />
</p>

<p align="center">
  <strong>本地优先的 AI Agent 工作台与桌面端：所有记录与记忆落在纯文本只追加账本里，不强制压缩上下文、核心零第三方依赖，并内置可跨客户端复用的 MCP 记忆服务。</strong>
</p>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

---

## Elysee 是什么？

大多数 AI 客户端和编程 Agent 会把对话不断堆进消息数组，上下文快满时就悄悄做一次摘要压缩，结果越聊越丢细节，换个模型或换个软件就彻底失忆。

**Elysee** 的做法很直接：把你的每一条对话、工具调用、规则、笔记和工件原文，全部按行追加进本地一个人类可读的 `.elys` 账本文件里。每次向模型提问时，再按 token 预算从账本里动态挑出当前需要的上下文——**历史原件永远留在你硬盘上，不丢信息，也不绑定任何一家模型厂商。**

你可以按三种方式使用它：

1. **桌面端 / Web 工作台**：在本机运行暗色系界面（浏览器直开或 Electron 桌面软件），像常规 AI 编程客户端一样对话、调本地工具、看 Git Diff、开分支和检查账本原文。
2. **零依赖命令行（CLI）**：在终端里直接建账本、记笔记、加硬规则、做关键词召回、校验和归档。
3. **跨工具 MCP 记忆服务**：把自带的 `mcp/elys-mcp.mjs` 接进 Claude Desktop、Claude Code、Antigravity 等任意支持 stdio MCP 的客户端，给它们挂上持久跨会话记忆与本地文档混合检索（RAG）。

---

## 核心功能

- **只追加、不压缩的本地记忆**
  所有记录落盘为纯文本 `.elys` 文件，支持断流半行恢复与索引加速。对话长了不会把旧内容压成糊涂摘要，而是按需从实体、关系、近时笔记与全文里召回相关片段，每条结论都能一路回查到源记录。
- **任意 OpenAI 兼容模型即插即用**
  设置面板（`Ctrl+,`）内置 **DeepSeek**、**DeepSeek R1**、**OpenAI**、**OpenRouter** 与本地 **Ollama** 预设，支持自定义 `baseUrl` / `model` / `apiKey` 和一键拉取可用模型列表。密钥单独保存在本地 `config.json`，不会混进账本。
- **思考过程流式展示、任意节点分叉与支线浮窗**
  原生流式渲染 `reasoning_content` 与 `<think>` 思考过程（带实时计时）；任意一轮支持编辑、重试、审计或从该节点拉出新分支；右下角可随时呼出**侧边支线浮窗**（`Ctrl+;`）临时查问题，不污染主线对话。
- **本地工具、三级审批与硬边界沙箱**
  内置 `list_files`、`read_file`、`write_file`、`exec`、`read_artifact`、`read_ledger` 6 个工具。提供 3 档审批策略（`ask_exec` / `ask_destructive` / `auto`）和 `workspace` / `docker` / `bwrap` / `seatbelt` / `none` 沙箱（不可用时 fail-closed 直接报错，不静默降级）；自动拦截高危破坏命令、禁止 Shell 改写 `.elys` 账本，并在子进程中剥离 API Key 环境变量。
- **右侧 7 页工作台抽屉与运维工具**
  按 `Ctrl+Shift+B` 打开右侧检视抽屉：**工作区文件树**、**实时 Git Diff**、**置顶规则**、**带权重的用户画像**、**记忆巩固与孤儿修复**、**分支切换**，以及**原始 `.elys` 账本查看器**（分页、搜索高亮、结构化对照）；底栏自带一键诊断体检、账本备份以及 `.elys` / `.jsonl` / 微调格式导出。
- **内置 MCP 记忆与本地混合 RAG**
  `mcp/elys-mcp.mjs` 基于 Node 内置的 `node:sqlite` 提供单一工具 `elys_memory`，覆盖分区流式状态记忆（`read_state` / `append` / `commit_state` / `rollback` / `slice`）、历史会话检索和本地目录增量 RAG（`corpus_list` / `corpus_sync` / `corpus_slice`）。默认走 **FTS5 BM25 + 本地向量余弦 RRF 混合召回**，未启动 Ollama 时自动无感降级为纯 BM25。
- **核心零依赖 & 内容层无墙**
  内核、CLI、Web 后端与 MCP 服务只依赖 Node.js（≥ 22）标准库，`dependencies: {}`；只有运行或打包桌面端时才需要 Electron。除所选模型自身行为外，软件不在提示词或输出层叠加额外内容过滤，同时保留高危操作审批与工作区沙箱。详见 [PRINCIPLES.md](./PRINCIPLES.md)。

---

## 快速开始

**环境要求**：Node.js ≥ 22（Windows 与 Linux/WSL 均已实测）。

```bash
git clone https://github.com/resenjoer/elysee.git
cd elysee
```

### 1. 直接启动 Web 工作台（无需 `npm install`）

```bash
# 自动创建账本并启动，浏览器访问 http://127.0.0.1:4317/
node web.mjs main.elys 4317 --auto-create

# 或者直接挂载仓库自带的演示账本体验界面
node web.mjs fixtures/demo.elys 4317
```

打开 `http://127.0.0.1:4317/` 后，点顶栏模型胶囊（或按 `Ctrl+,`）选一个模型预设并填入 API Key，就能直接开始用。

### 2. 启动或打包桌面端（Electron）

只有这一步需要安装依赖：

```bash
cd desktop
npm install
npm start                 # 启动桌面应用

# 可选：打包 Windows 发行版 → 输出到 desktop/dist/
npm run pack:portable     # 绿色便携 exe
npm run pack:nsis         # Windows 安装包
```

### 3. 使用命令行（CLI）

```bash
node elys.mjs new main.elys
node elys.mjs rule add r1 "回答尽量直给结论" --file main.elys
node elys.mjs log "完成仓库初始化" --file main.elys
node elys.mjs tail 20 --file main.elys
```

### 4. 接入 MCP 记忆服务（Claude / Antigravity / 其他客户端）

在支持 stdio MCP 的客户端配置中加入：

```json
{
  "mcpServers": {
    "elysee-memory": {
      "command": "node",
      "args": ["/你的绝对路径/elysee/mcp/elys-mcp.mjs"],
      "env": {
        "ELYS_MCP_DIR": "/你的绝对路径/elysee/mcp/ledgers"
      }
    }
  }
}
```

常用可选环境变量：
- `ELYS_CORPUS_CONFIG`：指定本地知识库目录配置 JSON，供 `corpus_*` 增量切块与检索。
- `ELYS_EMBED_MODE`（`ollama` | `openai` | `off`）、`ELYS_EMBED_URL`、`ELYS_EMBED_MODEL`：配置向量模型（默认连本机 Ollama `quentinz/bge-small-zh-v1.5`，未启动时自动退回纯 FTS5 BM25）。

### 5. 运行测试

```bash
npm test
```

---

## 目录一览

```text
elysee/
├── elys.mjs          # CLI 入口
├── web.mjs           # 零依赖 HTTP + SSE 后端与内置工具执行器
├── store.mjs         # 只追加 .elys 存储、断流恢复与索引
├── loop.mjs          # 回合主循环、预算控制、审批闸门与熔断
├── viewport.mjs      # 按 token 预算从账本投影上下文
├── recall.mjs        # 实体 / 关系 / 近时 / 文本四线召回
├── sandbox.mjs       # fail-closed 沙箱（workspace / docker / bwrap / seatbelt）
├── ui/               # 暗色 Web 界面、原始账本查看器与手写星光开场动画
├── desktop/          # Electron 桌面壳、托盘菜单与 Windows 打包脚本
├── mcp/              # 独立 stdio MCP 服务与 SQLite FTS5 + 向量混合检索
└── fixtures/         # 演示账本（demo.elys）
```

想了解底层理念、命名或路线图，可以看：[PRINCIPLES.md](./PRINCIPLES.md) · [ROADMAP.md](./ROADMAP.md) · [NAMING.md](./NAMING.md) · [MIGRATION.md](./MIGRATION.md)

---

## 许可协议

**禁止商业用途，允许自由学习与魔改**（详见 [LICENSE](./LICENSE)）。

个人使用、学习研究、二次开发、换皮与非商业分享均可自由进行（保留署名与本许可声明即可）；任何商业用途需事先获得作者书面授权。
