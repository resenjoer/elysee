# Elysee

以账本为中心的 agent harness。所有状态落在只追加的账本里，上下文是账本上的一个窗口，模型只负责判断。

- **ELYS** — 账本语言（记录格式 / 校验 / 指针）
- **Elysee** — 这个 harness（循环 / 视窗 / 召回 / 巩固 / 工具 / 提示词）
- **Elysia** — 计划中训练的模型（尚不存在）

命名细节见 `NAMING.md`。

---

## 快速开始

```bash
cd exo/elys
node elys.mjs new demo.elys          # 建账本
node elys.mjs rule add r1 "先给结论" --file demo.elys
node web.mjs demo.elys 4317          # 起界面 → http://127.0.0.1:4317/
npm test                             # 全部测试
```

零第三方依赖，Node ≥ 22。Windows 与 Linux（WSL 已验证）都能跑。

---

## 它解决什么

| 常见问题 | 这里的做法 |
|---|---|
| 上下文越用越贵 | 视窗按 token 预算裁剪，成本有界 |
| 长会话要压缩、压缩必丢信息 | **不压缩**：原记录永远在账本里，窗口滑走不等于删除 |
| 换会话就失忆 | 账本跨会话，巩固把情景压成语义节点 |
| 说不清"为什么这么答" | 每条结论可追到 `seq`，工件可回查 |
| 换模型要重写 | 适配器两层：`adapter.mjs` + 两个环境变量 |
| 被某家断供 | 无供应商锁定 |

---

## 结构

```
账本（Elysee 用 ELYS 记）
  ├─ msg / note        对话与结论
  ├─ call / ret        工具调用与结果（大结果外置为 body + 指针）
  ├─ ent / rel         实体与关系
  ├─ ev                证据（网络/鉴权/限额/人批）
  ├─ rule / prof       人写层（规则、用户画像）
  └─ art / body        工件

内核（约 1500 行）
  store   只追加 + 断流恢复 + 段索引
  loop    回合 / 步数 / 预算 / 闸门 / 熔断 / 附言
  viewport 账本 → 上下文（token 预算 + pin + 因果闭包）
  validate 引用方向 / 枚举 / 必填

外部（可换）
  recall / expand  四线召回（实体 / 关系 / 时间 / 文本）+ 联想词 RRF + 指针
  embed / vecindex / hybrid  可选向量混合召回（默认关闭，可重建派生索引）
  consolidate 情景 → 语义（规则 / 本地模型 / API 三档）
  eval / rubric / judge / stats  真实任务评测 + 成对裁判 + 可观测性
  prompt   七节提示词；reminders 事件附言
  sandbox  多后端（none / workspace / docker / bwrap / seatbelt）
  port / extensions  可关闭的扩展接缝
```

---

## 实测数字

| 指标 | 值 |
|---|---|
| 上下文 / 轮 | 439 tokens（对照：累积式 5000，9%） |
| 语义召回 | 同批任务 1/4 → **4/4** |
| 写入吞吐 | 6–11 万条/秒 |
| 二进制镜像 | 文本体积 74%，带 CRC |
| 测试 | 986 项（Windows 实测 38 组全过；另有 `mcp/` 5 组离线套件全过；Linux 需随新模块复跑） |
| 依赖 | **0**（桌面壳仅开发态含 Electron 打包工具） |
| 正式版 | **v1.0.0**（自指账本防膨胀 + `read_ledger`、流式重试与中文错诊、运维诊断/一键备份、Electron 优雅退出 + NSIS 安装包） |

---

## 原则

见 `PRINCIPLES.md`（最高优先级）。要点：内核极简、外部极繁、垫片零成本、**内容层无墙**。

## 文档

`ROADMAP.md` 路线图（唯一依据） · `PRINCIPLES.md` 原则 · `NAMING.md` 命名 · `DEBT.md` 债务账本 · `MIGRATION.md` 可迁移约定 · `COMMS.md` 沟通约定 · `CACHE.md` 缓存实测 · `FEASIBILITY.md` 查表式可行性测算 · `STATUS.md` / `PLAN.md`（历史快照）

## 许可

**禁止商业用途，允许自由学习与魔改**（详见 [LICENSE](./LICENSE)）。个人使用、二次开发、换皮与非商业分享均可自由进行（保留署名与本声明即可）；任何商业用途需事先获得作者书面授权。
