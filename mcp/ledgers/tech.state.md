<!-- cursor_seq: 3 -->
# tech · 开发环境、项目与架构红线

## 固定锚点（红线与架构原则）
- 记忆库只走 MCP Pull 模式按需调用，绝不向全局 System Prompt 硬推；按 `namespace` 物理隔离防跨窗口污染。
- 严格区分 `fact` 与 `note`，避免模型推断循环回灌引发 CoT 漂移；`commit_state` 自动备份至 `state-history/`，支持 `rollback`。
- 涉及 `D:\文本` 时：绝不清理 `_ppt-pipeline\_logs\`，绝不删除 `crashpoints.md` / `.crashpoints-seen`，绝不使用 `-Force` 强制删除目录。

## 硬件环境
- Redmi Book Pro 16 2024：Intel Core Ultra 5 125H / 32GB LPDDR5X-8533 / Intel Arc 核显（无 NVIDIA 独显）/ 1TB YMTC PC411 SSD + 2TB 外接移动硬盘 / Windows 11。
- 当前配置满足开发与学习需求，暂不换机，暂不购买 DGX Spark。

## 核心项目地图
- `D:\ai content\ds\exo\elys`（Elysee 零依赖账本 harness，613 项测试通过）
- `D:\ai content\ds\exo\elys\mcp\elys-mcp.mjs`（全局 MCP `elysee-memory`，单工具 `elys_memory`）
- `D:\文本\antigravity-observer`（v1.4.0）
- `D:\ai content\ds\program\bajie-shop`（Node 24 + Cloudflare Workers/D1）
- `D:\ai content\ds\program\amind`、`D:\ai content\lp3`、`D:\文本\_ppt-pipeline`

## 当前状态
- 2026-12-20：`elysee-memory` MCP 刚完成上线与首次初始化。
