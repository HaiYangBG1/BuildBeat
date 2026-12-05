# check --ready：一条命令回答一项工作能不能开 PR

## 目标

`buildbeat check --repo . --work <ID> --ready [--head <提交>]` 只看这个提交里带着的记录，回答"这项工作现在能不能开 PR、进合并"：能就退出 0，不能就退出 1，并用一行写清差哪一步、下一步做什么。会话推送前能自己查，项目的 CI 能直接调用，不用各写一遍核对逻辑。

## 起因

Issue #153（2026-12-04，一个真实项目的反馈）：一个 AI 会话送审过了、停在等人决定，它没等批准、也没提交送审记录，3 分钟后就推送开了 PR；项目自写的 CI 证据检查当场失败，PR 卡了 5 个多小时没人发现，因为会话已经结束。所有者 2026-12-05：「一个一个来，都解决」。

- follows: WORK-VERIFY-DEFERRED
- ref: #153

## 已核实的现状（2026-12-05，`feb5ec1`）

**已确认**

- `check` 现在只查配置、环境和 work.md 是否被接受，不看批准（`src/cli/run.js:678-756`）。
- 批准时运行时已核对：等待决定的就是这个提交、work.md 摘要没变、验证证据在、没有未裁决的严重问题，否则拒绝批准（`src/runtime/decisions.js:114-200`）。批准写进 `delivery/work/<ID>/decisions.jsonl` 一行，带 `run`、`decision: "approved"`、`subject.candidate`、`subject.planDigest`，只验证未审查的另带 `reviewed: false`（`src/runtime/decisions.js:212-222`）。
- 每轮收场写 `delivery/work/<ID>/runs/<RUN>/run-record.json`（`src/runtime/run-record.js:16-76`）。
- 开关类参数由 `SWITCHES` 决定（`src/cli/run.js:71`）。

## 范围

做：

- `check --ready`，必须同时给 `--work`；可选 `--head <提交>`，默认 HEAD。全部从那个提交的树里读，不依赖本机的 `.buildbeat/runtime/`，所以 CI 的干净检出也能跑。下面几条都满足才算就绪：
  1. 这项工作在审查上的最后一个决定是批准（之后没有拒绝或新的决定）。
  2. 被批准的提交就是要查的提交；或者要查的提交包含它，之后的改动全在 `delivery/work/<ID>/` 下。
  3. 那个提交里的 work.md 就是被批准时的那份。
  4. 那个提交带着这一轮的 `run-record.json`；要查的就是当前检出的 HEAD 时，这项工作的文件夹里没有没提交的记录。
- 就绪时打印 `ready: <ID> approved <短号> (<RUN>, reviewed|verified, not reviewed) by <谁>; records committed at <短号>`；不就绪打印 `not ready: <原因>; <下一步>`，退出 1。
- 文档：`07-approval-guide`（中英）批准一节、SKILL.md（和插件里的副本）加一行、CHANGELOG。

不做：

- pre-push 钩子，见待拍板 2。
- 不另算"未裁决的 P0／P1"：批准时有未裁决的会被拒绝；批准之后再送审是在新提交上，第 2 条已经拦住。
- 就绪不等于可以合并或上线的授权，文档写明。

## 开工前待拍板

接受即按推荐做；要改哪项直接说。

| # | 问题 | 推荐 | 另一种做法与后果 |
|---|---|---|---|
| 1 | 命令形状 | `check --ready`（Issue 原样） | 新命令 `ready`：多一个顶层命令，`check` 已经是"能不能往下走"的入口 |
| 2 | 要不要顺带装 pre-push 钩子 | 这次不装。项目 CI 调 `check --ready` 就能拦住那个事故；Skill 让会话推送前先跑一次。钩子要从推送的提交里认出是哪项工作，还要和项目已有的 pre-push 共存，另开一项 | 一起装：范围翻倍，钩子只提示不拦时会话照样可以忽略 |
| 3 | 批准后又提交了别的代码 | 不就绪，要求再送审 | 只提示：批准就不再绑在提交上了，这正是 BuildBeat 的核心承诺 |

对外可见的名字：`--ready`、`--head`，输出前缀 `ready:`、`not ready:`。

## 验收

机器检查，过全套门禁（`delivery/run-config.yaml` 的验证命令）。新测试覆盖：

- 没送审、等决定、被拒绝：不就绪，各自写明原因，退出 1。
- 批准了、记录已提交：就绪，退出 0；`--head` 指向被批准的提交本身也就绪。
- 批准后只多了这项工作文件夹里的提交：就绪；多了别的文件：不就绪，点名一个文件。
- 批准后 work.md 改了：不就绪。
- 记录没提交（决定只在工作区里）：不就绪。
- 只验证未审查的批准：就绪，输出写 `verified, not reviewed`。
- 不给 `--work`：报错。

只有人或线上能确认：项目的 CI 换成调用 `check --ready` 后，类似的 PR 当场失败且原因一眼能看懂。

## 实施计划

1. `src/runtime/ready.js` 判断就绪；`check` 接上 `--ready`、`--head`。
2. 测试。
3. 文档、Skill、CHANGELOG，跑门禁，送审。

## 停止条件

- 发现批准记录不足以判断就绪（比如需要本机运行台账）：停下问。
