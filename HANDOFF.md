# ELYS 交接单

> ⚠️ **历史归档记录**（保留原貌不删除）。当前唯一依据与最新状态见 [ROADMAP.md](ROADMAP.md)。
> 最后更新：2026-11-19
> 状态：**内核完成，loop 已接视窗**（2026-11-19）

---

## 一、现在能跑什么

```bash
cd D:\ai content\ds\exo\elys

node test-all.mjs        # 159+ 项测试
node elys.mjs help       # CLI
node trace.mjs           # 看一轮循环的账本
node bench.mjs           # token 对照实验（A+B）
node bench-latency.mjs   # 延迟 vs 规模
node bench-format.mjs    # 上下文语言对照
node attenuation.mjs <file>  # ELYS→JSON 衰减
```

## 二、模块清单

| 文件 | 作用 | 状态 |
|---|---|---|
| `spec.mjs` | 分类器 / 枚举 / 校验 | ✅ |
| `line.mjs` | 行编解码（含引号、类型） | ✅ |
| `store.mjs` | 追加、断流恢复、索引 | ✅ |
| `parse.mjs` | 前缀解析（任意截断可渲染） | ✅ |
| `adapt.mjs` | JSON ⇄ 记录 | ✅ |
| `loop.mjs` | 最小主循环 | ✅ **已接视窗**（D4 完成） |
| `viewport.mjs` | 视窗投影（窗口 + pin） | ✅ 已接进 loop |
| `render.mjs` | 人类视图 | ✅ |
| `adapter.mjs` | OpenAI 兼容适配器 | ✅ 实测可用 |
| `validate.mjs` | 行级校验 | ✅ |
| `elys.mjs` | CLI（log/remember/recall…） | ✅ |
| `DEBT.md` | 技术债账本（7 条） | 待办 |

## 三、实测数字（真实 API，deepseek-chat）

| 指标 | 结果 |
|---|---|
| 视窗 vs 全历史 token | **439 vs 5000（9%）** |
| 成功率 | 8/8 vs 8/8（无损） |
| 延迟 5k 规模 | 134 vs 178 ms（差异主要为噪声） |
| 延迟 50k 规模 | 329 ms（拐点在 20k 后） |
| 写入吞吐 | 6–11 万条/秒 |
| 上下文语言 | 散文 105 tokens ／ ELYS 223 ／ JSON 235 |

## 四、下次开工第一件事（等用户发话）

> （注：下述 D4 已于 2026-11-19 当日完成，见 §二 第 31 行，此处保留交接原快照。）

**D4：把 loop 接上视窗与散文投影**

```diff
- buildMessages(turnId)   // 现在只取当前回合
+ projectViewport(records, { turnId, window, pins })
+   → renderCompact(records) → messages
```

接完预期：每轮 token 从 ~400 降到 ~150，跨回合记忆生效。

**验收**：重跑 `bench.mjs`，视窗分支的真实 prompt 应与估算接近。

## 五、技术债

见 `DEBT.md`。最重的是 **D1（数字类型 i/f）**，用户指定**谷值段**再改。

## 六、环境注意

| 项 | 状态 |
|---|---|
| E 盘 | 2026-11-19 离线，存档 `elys-v0.1-20261118.zip` 在 E:（恢复后可访问） |
| 代理 7897 | 当前**未在监听**（GEV MCP、worldmonitor 依赖它） |
| 模型 | DeepSeek 可用（key 在 `~/.dsh/.credentials.yaml`） |
| Claude / OpenRouter | 网络可达，但**账号地区风险**，不作底座 |

## 七、设计原点（别丢）

ELYS 是**账本**不是文档；上下文是**日志上的可移动窗口**；存储格式与上下文格式必须分开。

- 账本：ELYS（append-only + seq 游标）
- 喂模型：散文投影（比 ELYS 省一半 token）
- 人看：视图

三条守住，后面的选择都不会跑偏。
