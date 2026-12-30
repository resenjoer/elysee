<p align="center">
  <img src="./ui/elysee-wordmark.png" alt="Elysee" width="300" />
</p>

<p align="center">
  <strong>A local-first AI agent workspace &amp; desktop app backed by a plain-text, append-only ledger — no forced context compression, zero runtime dependencies, and a built-in MCP memory server.</strong>
</p>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

---

## What is Elysee?

Most AI chat apps and coding agents keep your conversation in a growing message array until the context window fills up, then quietly compress or drop earlier turns. **Elysee** takes a different approach: every message, tool call, rule, note, and artifact is appended to a single plain-text `.elys` ledger file on your disk. Each turn builds a fresh token-budgeted context window from that ledger on the fly, so nothing is silently summarized away and nothing locks you to one model provider.

You can use Elysee in three ways:

1. **Desktop App / Web Workbench** — Run a local dark-themed UI (in your browser or as a standalone Electron app) to chat, run local tools, review diffs, branch conversations, and inspect the live ledger.
2. **Zero-Dependency CLI** — Create, query, log, recall, validate, and archive `.elys` ledgers straight from the terminal.
3. **Shared MCP Memory Server** — Plug `mcp/elys-mcp.mjs` into Claude Desktop, Claude Code, Antigravity, or any stdio MCP client to share persistent cross-session memory and hybrid local RAG across tools.

---

## Key Features

- **Append-Only Memory, Never Compressed**
  Every turn lives permanently in a human-readable `.elys` file with crash-safe recovery and an anchor index. Instead of shrinking old messages into lossy summaries, Elysee recalls relevant entities, relations, recent notes, and text hits into a fixed token budget each turn.
- **Any OpenAI-Compatible Model**
  Built-in presets for **DeepSeek**, **DeepSeek R1**, **OpenAI**, **OpenRouter**, and local **Ollama**, plus custom `baseUrl` / `model` / `apiKey` settings and a one-click connection & model-list tester. API keys stay in a separate local `config.json`, never inside your ledger.
- **Streaming Reasoning, Branching & Side Threads**
  Streams live thinking blocks (`reasoning_content` / `<think>` tags) with a timer, supports editing/retrying/auditing any turn, forks alternate branches from any `seq`, and includes a floating side-thread panel (`Ctrl+;`) for quick detours without cluttering your main thread.
- **Local Tools, Approval Gates & Sandboxes**
  Includes `list_files`, `read_file`, `write_file`, `exec`, `read_artifact`, and `read_ledger`. Pick from three approval modes (`ask_exec`, `ask_destructive`, `auto`) and fail-closed sandboxes (`workspace`, `docker`, `bwrap`, `seatbelt`, or `none`). Dangerous commands and direct shell writes to `.elys` ledgers are blocked, and API-key env vars are stripped from child processes.
- **7-Tab Inspector Workbench**
  The right drawer (`Ctrl+Shift+B`) gives you workspace file browsing, live `git diff` viewer, pinned rules, weighted user profiles, memory consolidation & orphan repair, branch management, and a raw `.elys` ledger viewer — plus one-click diagnostics, ledger backups, and `.elys` / `.jsonl` / fine-tuning export.
- **Built-In MCP Memory & Local Hybrid RAG**
  `mcp/elys-mcp.mjs` exposes `elys_memory` over stdio JSON-RPC 2.0 using Node's built-in `node:sqlite` (FTS5 BM25 + optional local Ollama/OpenAI vector embeddings with automatic BM25 fallback). Supports namespaced streaming memory (`read_state`, `append`, `commit_state`, `rollback`, `slice`), past-session search, and incremental local folder RAG (`corpus_list`, `corpus_sync`, `corpus_slice`).
- **Zero Runtime Dependencies & No Content Wall**
  The core engine, CLI, Web/SSE server, and MCP server use only the Node.js (≥ 22) standard library — `dependencies: {}`. Electron is only installed if you build the desktop app. Elysee adds no extra prompt or output censorship layer on top of your chosen model, while keeping operational safety controls (destructive-action approval and workspace sandboxing) enforced. See [PRINCIPLES.md](./PRINCIPLES.md).

---

## Quick Start

**Requirements:** Node.js ≥ 22 (tested on Windows and Linux/WSL).

```bash
git clone https://github.com/resenjoer/elysee.git
cd elysee
```

### 1. Run the Web UI (Zero `npm install`)

```bash
# Create a new ledger automatically and start at http://127.0.0.1:4317/
node web.mjs main.elys 4317 --auto-create

# Or preview with the bundled sample ledger
node web.mjs fixtures/demo.elys 4317
```

Open `http://127.0.0.1:4317/`, click the model pill in the top bar (or press `Ctrl+,`), pick a provider preset or enter your API key, and start chatting.

### 2. Run or Package the Desktop App (Electron)

Only this step needs `npm install`:

```bash
cd desktop
npm install
npm start                 # Launch the Electron desktop app

# Optional Windows builds → desktop/dist/
npm run pack:portable     # Portable .exe
npm run pack:nsis         # Windows NSIS installer
```

### 3. Use the CLI

```bash
node elys.mjs new main.elys
node elys.mjs rule add r1 "Keep answers concise" --file main.elys
node elys.mjs log "Initialized project" --file main.elys
node elys.mjs tail 20 --file main.elys
```

### 4. Connect the MCP Memory Server

Add `elysee-memory` to your MCP client config (Claude Desktop, Claude Code `.mcp.json`, Antigravity `mcp_config.json`, etc.):

```json
{
  "mcpServers": {
    "elysee-memory": {
      "command": "node",
      "args": ["/absolute/path/to/elysee/mcp/elys-mcp.mjs"],
      "env": {
        "ELYS_MCP_DIR": "/absolute/path/to/elysee/mcp/ledgers"
      }
    }
  }
}
```

Optional environment variables:
- `ELYS_CORPUS_CONFIG` — path to a JSON file listing local folders/files to index for `corpus_*` RAG.
- `ELYS_EMBED_MODE` (`ollama` | `openai` | `off`), `ELYS_EMBED_URL`, `ELYS_EMBED_MODEL` — configure vector embeddings (defaults to local Ollama `quentinz/bge-small-zh-v1.5`; falls back to pure FTS5 BM25 automatically if Ollama is not running).

### 5. Run Tests

```bash
npm test
```

---

## Project Layout

```text
elysee/
├── elys.mjs          # CLI entry point
├── web.mjs           # Zero-dependency HTTP + SSE backend & tool runner
├── store.mjs         # Append-only .elys storage, crash recovery & index
├── loop.mjs          # Turn loop, budgets, approval gates & circuit breakers
├── viewport.mjs      # Token-budgeted ledger-to-context projection
├── recall.mjs        # Entity / relation / recency / text recall
├── sandbox.mjs       # Fail-closed workspace / docker / bwrap / seatbelt isolation
├── ui/               # Dark-theme Web UI, raw ledger viewer & starlight splash
├── desktop/          # Electron wrapper, tray controls & Windows pack scripts
├── mcp/              # Standalone stdio MCP server & SQLite FTS5 + vector RAG
└── fixtures/         # Sample ledger (demo.elys)
```

Further reading (currently in Chinese): [PRINCIPLES.md](./PRINCIPLES.md) · [ROADMAP.md](./ROADMAP.md) · [NAMING.md](./NAMING.md) · [MIGRATION.md](./MIGRATION.md)

---

## License

**Non-Commercial, Mod-Friendly License** — see [LICENSE](./LICENSE).

You are free to use, study, modify, reskin, and share Elysee for personal or non-commercial purposes (keeping attribution and the license notice). Any commercial use requires prior written permission from the author.
