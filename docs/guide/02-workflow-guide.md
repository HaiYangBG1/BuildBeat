# 一轮审查与配置

[English](02-workflow-guide.en.md)

代码由会话写、会话提交。运行时只做一件事：`buildbeat review --repo . --work <ID> [--commit <sha>]` 把这个提交送去验证和审查。

一轮的做法是固定的，不能配置：

1. 验证和审查同时跑，各用这个提交的一份临时检出：一边是项目的验证命令，一边是只读的审查者看这项工作从起点到这个提交的改动。审出没裁决的 P0、P1，验证马上停，代码反正要改；验证没过，审查照样跑完，两边的问题一次给出。要截图的项目（`requireScreenshot`）仍是先验证、后审查，审查者要看截图。
2. 没配审查者时只跑验证，这一轮记为只验证（`verify-only`），各处都标"verified, not reviewed"。
3. 删掉检出，停下等人的决定（配置了 `approval: pr` 且全部检查通过时直接压实记录结束为 `SUCCEEDED` 供 PR 携带）。

运行时不写代码、不重试、不修复。收场有三种（开启 `approval: pr` 时清洁通过直接收口）：

- `FAILED`：验证没过，提交改了 `allowedPaths` 之外的目录，或验证后检出不干净、HEAD 被挪动。这是提交的问题，修好再送。
- `CANCELLED`：超时、测试卡死、崩溃、exit 75、审查者没交报告或报告读不懂、审查者动了文件。这是工具的问题，不是对提交的判定，环境好了再送。
- 等人决定（或 PR 就绪）：验证过了、审完了（或者没配审查者、只验证了）。还有没裁决的 P0、P1 时，本地批准会被拒，PR 模式也会停在 `WAITING_HUMAN`；配置了 `approval: pr` 且全部检查通过时，运行直接结束为 `SUCCEEDED`（`approvals: []`）并写好 `run-record.json` 供 PR 携带。

验证没过时，`review` 直接打印日志里点名失败的那几行和日志末尾。同一份代码（只差这项工作自己的记录也算）两次验证结果不同，会打印一行 `verify is not steady`，说明是测试或机器不稳，不是代码的问题。

验证被停掉、没过或环境没准备好，而审查已经做完、也没有还拦着的问题时，对同一个提交再送一次审，只跑验证，审查沿用上一次的。比如把 P0、P1 都驳回了，或者那次失败和改动无关。

`review` 还会列出这一轮没拦着的意见（`not blocking`）：代码反正要改时，值得改的放进同一个提交；已经通过时只说还留着几条，写进 PR 就行，为它们再改代码要整轮重来。什么拦着合并不因此改变。

修在新提交里再送审；同一项工作还在等决定的旧一轮自动记为 `SUPERSEDED`。审查进程被杀掉的那一轮，由下一次送审记为 `CANCELLED`。一个仓库同一时间只跑一轮审查，同一仓库的几个 git worktree 也算一个仓库：另一个 worktree 里已有一轮在跑时，送审马上报 `another review is running in this repository` 并说明是哪个进程，稍后再送。

一项工作连续几轮都审出 P0、P1 时，`review` 每满 3 轮打印一行 `stop:` 并汇总当前阻断项与跨轮重复锚点，`status` 显示 `blocking streak: <n> reviews in a row found blocking problems`。没审成的轮次（工具故障、审查被停掉）不算也不清零；有一轮审完没有阻断问题就清零。看到 `stop:` 先别接着修，把情况拿给用户：连续几轮、问题集中在哪、是不是在反复改同一处，请用户在缩小范围、裁决这些问题、继续修三者里选。这只是提示，不拦送审。标为 `scope: "pre_existing"` 的既有问题单列展示，不自动阻断批准（人显式 `accept` 时才拦）。改动超过 1000 行时 `review` 会提示建议拆成多段连续收口；仓库主线有 `REVIEW.md` 时，运行时会从主线读出并作为只读规则传给审查者。

想知道时间花在哪，`buildbeat status --repo . --metrics [--work <ID>] [--since <日期>] [--json]` 从已有的记录按段给出中位数和 75 分位：接受到第一次送审；第一次送审到最后一轮审完，含轮数、每轮验证和审查各多久、失败或中断几轮，验证没过的里面有几次后来同一份代码又过了；等人决定；批准到第一次通过的上线回读；每轮阻断意见数、严重度分布，以及第二轮及以后的阻断意见占比（这些轮次通常只审上一轮之后的改动，也就是修补）。合并时间是项目侧的事，不算。早于这个版本的记录没有分步耗时，那两项只统计有的。

## 配置

项目一份 `delivery/run-config.yaml`，样板是 `templates/run-config.example.yaml`：

- `workers.verifier`、`workers.reviewer`：两条命令（`command`、`args`，可写 `timeoutMs`、`env`、`inheritEnv`，验证还可写 `stallMs`）。验证必填；审查可以先不配，也可以用你手上那个工具，见[只有一个 AI 工具，或者先不配审查](04-adapter-guide.md#只有一个-ai-工具或者先不配审查)。可选的 `workers.reader` 是[读者测试](07-approval-guide.md)用的，不写就用审查者的命令。验证可以写 `deferred`，列出项目有意不在送审里跑、放在别处跑的检查（每项 `name` 和 `where`），审查者会收到这张表，不因为验证日志里没跑而要求补跑。
- `envelope`：审查提示词所在目录和变量。
- `requires`：开跑前要有的命令和最低版本，缺了直接报清楚。
- `redact`：证据日志落盘前脱敏用的正则。
- `requireScreenshot: true`：有界面的项目，见[证据](06-evidence-guide.md)。
- `maxReviewSeverity`：默认 `P2`，即 P0、P1 拦批准；写 `P3` 则 P2 也拦。哪些问题算 P1 由提示词定：随包的提示词要求 P1 写得出真实使用中怎么触发，只在构造条件下出现的记 P2（后果够得上 P0 的除外）；写明由人确认、合并后或上线后才能核对的验收，送审时不追；第 2 轮起只有没修好的和平常就会碰到的记 P0、P1，其余记 P2。
- `approval`：默认 `local`（审完停在本地等 `decide --action approve`）。使用 GitHub/GitLab Pull Request 审批合入时可设为 `pr`：没有阻断问题时直接压实 `run-record.json`（`approvals: []`，不伪造本地批准），有阻断问题时仍停在 `WAITING_HUMAN`，全部 `dismiss` 后自动收口供 PR 携带，详见[配合 GitHub Issue 与 Pull Request](13-github-pr.md)。
- `release`：上线回读命令，见[决定与证据](07-approval-guide.md)。

单项工作要和项目不一样时，在 `delivery/work/<ID>/run-config.yaml` 里只写要覆盖的键。那里还能写：

- `allowedPaths`：这项工作能改哪些目录。工作自己的文件夹总是允许。
- `base`：这项工作从更早的哪个提交算起。不写就从第一次提交它 work.md 算起：之后的改动都算，那个提交里夹带的代码也算，后来再改 work.md 不会重新算起。只能写那之前的提交，或主线上已有的提交；写后面的会漏掉这项工作的改动，`review` 会拒绝。

主线上已有的改动不算这项工作的：分支里合并过主线，别人的改动不会算越界；前一半已经合并的工作，接着做时只看新改的。叠在别的分支上做的，开工前下面几层的改动也不算；开工后再合进来的没合并的分支算，下层有新提交时用变基同步。主线是远端的默认分支（有 `origin` 用 `origin`），没有远端时是本机的 `main` 或 `master`。服务器上换过默认分支的，本机跑一次 `git remote set-head origin --auto`。

送审用的两份配置必须和被审的提交里的一样：改了没提交、没进 Git、删了没提交，`review` 都会拒绝，并指出是哪份；`check` 会先提醒。

写了不认识的键、类型不对、拼错，`buildbeat check --repo . [--work <ID>]` 和 `review` 都会一次报清，并指出是哪份文件。

运行编号是 `RUN-<工作编号去掉 WORK->-<两位序号>`，每送审一次加一。

测试框架要排除 `.buildbeat/**`，免得收集到临时检出里的测试。
