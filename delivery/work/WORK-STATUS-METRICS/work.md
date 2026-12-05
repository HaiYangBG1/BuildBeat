# status --metrics：按段汇总交付耗时

## 目标

`buildbeat status --repo . --metrics [--work <ID>] [--since <日期>] [--json]` 用 BuildBeat 自己已有的记录，按段给出交付耗时的中位数和 75 分位：接受到第一次送审、送审阶段（轮数、每轮验证和审查各多久、失败或中断几轮）、等人决定、批准到第一次上线回读，以及阻断意见的分布。所有者问"为什么慢了"时，一条命令就能看出时间花在哪一段。

## 起因

Issue #152（2026-12-04，一个真实项目的反馈）：所有者问"为什么最近从开发到上线这么慢"，项目只能自己写脚本，把 run-record、decisions、findings、各 worktree 的运行台账和 CI 记录拼起来；拼完才看出最大的一段是合并后等放行生产，第二段是送审轮数。所有者 2026-12-05：「一个一个来，都解决」。

- follows: WORK-CHECK-READY
- related: WORK-REVIEW-P1-BAR
- ref: #152

## 已核实的现状（2026-12-05，`feb5ec1`）

**已确认**

- 每轮的耗时由 `ledgerCost` 从运行台账算出：轮数、等人次数和各种结局的等待时长、工具故障数、worker 总耗时 `workerMs`；没有按步骤（验证、审查）分开（`src/runtime/work-cost.js:39-90`）。
- 收场时这份 `cost` 写进 `delivery/work/<ID>/runs/<RUN>/run-record.json`，另有 `startedAt`、`finishedAt`、`attempts`、`terminal`（`src/runtime/run-record.js:41-62`）。
- 一项工作的总耗费已有先读运行台账、台账没了再读 run-record 的做法（`src/runtime/work-cost.js:97-135`）。
- 决定在 `decisions.jsonl`（接受、批准、拒绝、关窗），审查意见在 `review-findings.jsonl`（带 `run`、`severity`），上线回读在 `releases.jsonl`（带 `run`、`status`、`ts`）（`src/runtime/release.js:197-221`）。
- `status` 的开关参数由 `SWITCHES` 决定（`src/cli/run.js:71`）。

## 范围

做：

- `ledgerCost` 多记一项 `stepMs`（每个步骤的耗时），从此写进 run-record；旧记录没有这一项，验证、审查分段耗时只统计有的那部分。
- 新模块按工作算各段，按仓库汇总中位数和 75 分位（最近秩），文字和 `--json` 两种输出；`--work` 只看一项，`--since` 只看第一次送审在那之后的工作。
- 段的定义：接受 = 第一条接受记录；第一次送审 = 最早一轮开始；送审阶段结束 = 被批准那一轮开始等人的时刻；等人决定 = 被批准那一轮等到决定的时长；批准到上线 = 批准到被批准那一轮第一次通过的回读。
- "阻断意见落在上一轮修补的代码里"按第二轮及以后的阻断意见占比算：那些轮只审上一轮之后的增量，也就是上一轮的修补。
- 文档：`02-workflow-guide`（中英）在讲连续阻断那段后面加一段；CHANGELOG。

不做：合并时间（项目侧事件，Issue 也说可先不算）；跨仓库汇总（`--all-repos`，见待拍板 3）；不写任何文件。

## 开工前待拍板

接受即按推荐做；要改哪项直接说。

| # | 问题 | 推荐 | 另一种做法与后果 |
|---|---|---|---|
| 1 | "落在上一轮修补的代码里"怎么算 | 第二轮及以后的阻断意见占全部阻断意见的比例：那几轮只审增量，增量就是修补 | 按意见里的文件和行号去对上一轮的改动：意见的写法不固定，多数对不上，结果不可信 |
| 2 | 旧记录没有分步耗时 | 只统计有的，输出 `n=` 写清样本数，没有就显示 `-` | 用 `workerMs` 粗估拆分：编出来的数，不如不给 |
| 3 | 要不要支持 `--all-repos` | 这次不支持，报错说清 | 一起做：要处理多仓库同名工作、汇总口径，另开一项 |

对外可见的名字：`--metrics`、`--since`，`--json` 的顶层键 `metrics`，run-record 的 `cost.stepMs`。

## 验收

机器检查，过全套门禁（`delivery/run-config.yaml` 的验证命令）。新测试覆盖：

- 两轮送审（第一轮一条 P1、第二轮没有）后批准：轮数 2、每轮阻断数 [1, 0]、严重度分布、第二轮后的占比、各段有值、run-record 带 `stepMs.verify` 和 `stepMs.review`。
- 批准后先一次失败的回读、再一次通过的：批准到上线算到通过的那次。
- 文字输出、`--json`、`--since` 过滤、`--work` 过滤。
- `--since` 写错、`--metrics` 和 `--releases`／`--all-repos` 同用、`--since` 不带 `--metrics`：各报错。
- 百分位：空、单个、偶数个。

只有人或线上能确认：在真实项目上跑，各段的数和他们手拼的结果对得上。

## 实施计划

1. `ledgerCost` 加 `stepMs`；新模块 `src/runtime/metrics.js`；`status` 接上参数。
2. 测试。
3. 文档、CHANGELOG，跑门禁，送审。

## 停止条件

- 要改运行台账的事件格式才能拿到某一段：停下问。
