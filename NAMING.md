# 命名（NAMING）

> 2026-11-27 本人明确。三个层次，**不可混用**。

---

## 一、三个名字

| 名字 | 是什么 | 范围 |
|---|---|---|
| **ELYS** | **账本语言**（the ledger language） | 记录格式、分类器、指针语法、二进制镜像、校验规则 |
| **Elysia** | **模型**（计划中训练） | 将来微调/后训练出来的模型本身 |
| **Elysee** | **harness** | 循环、视窗、召回、巩固、工具、沙箱、提示词、CLI、UI |

```
Elysee（harness）
   ├── 用 ELYS（语言）记账
   ├── 可调用任意模型（当前 DeepSeek）
   └── 将来可换成 Elysia（自训模型）
```

**一句话：ELYS 是纸笔，Elysia 是写字的人，Elysee 是工作台。**

---

## 二、各自的边界

### ELYS（语言）—— 只负责"怎么写、怎么读"

| 属于 ELYS | 文件 |
|---|---|
| 分类器/枚举/整数约束 | `spec.mjs` |
| 行编解码（类型、引号、转义） | `line.mjs` |
| 只追加存储与恢复 | `store.mjs` |
| 前缀解析 | `parse.mjs` |
| 校验（引用方向、枚举、必填） | `validate.mjs` |
| 二进制镜像 | `binary.mjs` |
| 指针语法 `seq#字段/路径` | `pointer.mjs` |
| 账本 CLI（new/log/note/recall/validate…） | `elys.mjs` |

**判据：换个 harness 也照样成立的东西，属于 ELYS。**

### Elysee（harness）—— 负责"怎么用模型干活"

| 属于 Elysee | 文件 |
|---|---|
| 主循环（步数/工具/预算/熔断） | `loop.mjs` |
| 视窗投影（token 预算） | `viewport.mjs` |
| 召回（四线 + 打分） | `recall.mjs` |
| 检索扩展 + 混合向量召回 | `expand.mjs` / `embed.mjs` / `vecindex.mjs` / `hybrid.mjs` |
| 巩固（情景→语义） | `consolidate.mjs` |
| 记忆库导入 | `import-memory.mjs` |
| 规则层 / 画像层 | `rules.mjs` / `profile.mjs` |
| 提示词七节 | `prompt.mjs` |
| 事件附言 | `reminders.mjs` |
| 评测 / 裁判 / 观测 | `eval.mjs` / `behavior.mjs` / `rubric.mjs` / `judge.mjs` / `stats.mjs` |
| 子代理 | `subagent.mjs` |
| 沙箱 / shell | `sandbox.mjs` / `shell.mjs` |
| 扩展端口 | `port.mjs` / `extensions.mjs` |
| 模型适配 | `adapter.mjs` / `adapt.mjs` |
| Web UI | `web.mjs` / `ui/` |

**判据：依赖"有个模型在跑"才成立的东西，属于 Elysee。**

### Elysia（模型）—— 现在不存在

**只出现在规划里。** 任何代码不得假设它存在；切换方式仍是 `adapter.mjs` 的两个环境变量。

---

## 三、写作规范

| 场景 | 正确 | 错误 |
|---|---|---|
| 说格式 | "存成 ELYS" | "存成 Elysee" |
| 说 harness | "Elysee 的视窗" | "ELYS 的视窗" |
| 说模型 | "Elysia 训练好后…" | "Elysee 模型" |
| 说仓库/目录 | `exo/elys/`（历史目录名，不改） | 新建 `elysee/` |

**目录名保持 `elys/` 不动**——改名会牵动所有路径、脚本、账本引用，收益为零。

---

## 四、需要后续修正的地方

| 位置 | 现状 | 应改为 / 状态 |
|---|---|---|
| `PRINCIPLES.md` 标题 | 已为 "Elysee · 核心理念" | ✅ 已修正 |
| `PLAN.md` 标题 | 已为 "Elysee 计划表" | ✅ 已修正 |
| `DEBT.md` 标题 | 已改为 "Elysee 技术债账本" | ✅ 已修正（2026-12-12） |
| `prompt.mjs` 身份 | 已写 Elysee | ✅ |
| `ui/index.html` 标题与顶栏品牌 | 仍为 `ELYS` | 待 C5 前端重做时一并改为 `Elysee` |
