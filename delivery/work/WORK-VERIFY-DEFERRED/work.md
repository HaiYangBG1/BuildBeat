# 让审查知道项目有意不在送审里跑的检查

## 目标

项目可以在配置里写明"哪些检查有意不在送审的验证里跑、放在哪跑"，审查者会收到这张表。验证日志里没跑这些检查，不再被记成 P1、逼会话每轮补跑慢测试。

## 起因

Issue #151（2026-12-04，一个真实项目的反馈）：项目有意让送审跳过一套很慢的真浏览器测试，放到 CI 里跑；审查看不到这个约定，记 P1"缺少全量测试通过的证据"。会话为了过审在 15 项工作里有 12 项把慢测试加回去，单轮验证中位从 3～4 分钟涨到 8～12 分钟，几个会话并行时互相拖到超时。所有者 2026-12-05：「一个一个来，都解决」。

- follows: WORK-REVIEW-P1-BAR
- related: WORK-WORKTREE-LOCK
- ref: #151

## 已核实的现状（2026-12-05，`feb5ec1`）

**已确认**

- worker 的配置键只有 `command`、`args`、`timeoutMs`、`inheritEnv`、`env`，多写的键报 unknown key（`src/cli/review-config.js:93-129`）。
- 单项工作的 `workers` 按 worker 整个替换项目的（`src/cli/review-config.js:268-276`）。
- 审查者的输入 `BUILDBEAT_INPUT` 由运行时组装：工作说明、起点、历史裁决、上次审查的提交、截图（`src/runtime/orchestrator.js:216-274`）；没有关于验证范围的字段。
- YAML 子集支持列表里放映射（`src/engine/yaml-subset.js:17-20`）。
- 随包提示词第 3 条讲"对照验收"（`templates/envelope/prompts/reviewer.md:5`）；WORK-REVIEW-P1-BAR 把它改成只追合并前拿得到的验收，本工作接在那之后，在同一条末尾加一句。

## 范围

做：

- 配置新键 `workers.verifier.deferred`：列表，每项 `name`、`where` 两个非空字符串；格式不对报具体哪一项哪一个键。
- 运行时把它放进审查者的 `BUILDBEAT_INPUT.deferred`（配置了才有）；验证者拿不到。
- 随包提示词（三份）加一句：`deferred` 里的检查验证日志里没有不是问题，不要求补跑。
- `buildbeat check` 打印 `left out of verify: <name> (<where>); …`。
- 配置样板加注释示例；`02-workflow-guide`、`05-worker-contract`（中英）和 CHANGELOG。

不做：不替项目判断哪些检查可以延后；不核对 `where` 写的地方是否真的跑了（那是项目的 CI）。

## 开工前待拍板

接受即按推荐做；要改哪项直接说。

| # | 问题 | 推荐 | 另一种做法与后果 |
|---|---|---|---|
| 1 | 键放哪 | `workers.verifier.deferred`：它说的是这条验证命令没跑什么，工作换了验证命令就一起换 | Issue 写的顶层 `verify.deferred`：配置里没有 `verify` 这一层，要新开一个顶层键，且工作换了验证命令后旧表还挂着 |
| 2 | 每项写什么 | `name` 和 `where`，都必填 | 只写一个字符串：省一层，但审查者不知道在哪跑，人也不好核对 |
| 3 | 没配 `deferred` 时提示词要不要泛泛说"日志里有意跳过的不记" | 不说：没写进配置的跳过，审查者仍应指出 | 说：验证脚本随便跳过什么都不会被指出 |

对外可见的名字：配置键 `deferred`（项下 `name`、`where`），输入字段 `BUILDBEAT_INPUT.deferred`，`check` 输出 `left out of verify: <name> (<where>); …`。

## 验收

机器检查，过全套门禁（`delivery/run-config.yaml` 的验证命令）。新测试覆盖：

- 合法的 `deferred` 能载入；没写时是空表。
- 不是列表、项不是映射、缺 `where`、多了不认识的键、写在审查者下面：各报一条具体问题。
- 送审时审查者的输入里有 `deferred`，验证者的输入里没有；`check` 打印那一行。

只有人或线上能确认：真实项目配上 `deferred` 后，不再出现"跳过了慢测试、缺通过证据"这类 P1，各工作不再在自己的配置里加跑慢测试。

## 实施计划

1. 配置校验与载入、运行时输入、`check` 输出。
2. 提示词、样板、文档、CHANGELOG。
3. 测试，跑门禁，送审。

## 停止条件

- 要把 `deferred` 钉进运行记录才能保证审查可复现：改动台账格式，停下问。
