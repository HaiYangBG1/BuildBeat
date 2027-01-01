---
name: buildbeat
description: BuildBeat 请一个没参与写的 AI 只读审查改动，同时跑项目真实测试（运行时 `buildbeat`）。用户说“审一下”“自查”“提 PR 前看看”，或会话改完代码准备提 PR 时，用它自查当前分支，几分钟给出必须改的几条。项目要求送审凭证时，也用它送审（写一页 work.md 并接受、送审、裁决阻断项、就绪检查），以及本地审批模式的批准、回读与收口。
---

# BuildBeat

用途：代码由会话自己写；运行时 `buildbeat` 请另一个没参与写的 AI 只读审查，并跑项目的真实测试。两种用法：

- **自查**：提 PR 前审当前分支，几分钟出结果，项目里不留文件，不算批准。用户说“审一下”，做的就是它。
- **送审**：项目规则要求送审凭证，或者用本地审批时，对一个提交走完整流程，记录跟着进 Git。

先跑 `buildbeat --version`。低于 6.13 就升级；升级前用旧版把在跑的工作跑完或取消。旧版本留下的记录不用动。

## 自查当前分支

改完代码、准备提 PR 时，或者用户说“审一下”时：

`buildbeat review --issue <Issue 编号、链接或文件>`

1. **给它需求。** 没有 Issue，就把用户的原话和验收写进一个临时文件传进去；给过一次，后面几轮不用再写。没提交的改动也算，不用为了自查先提交。
2. **放后台跑**，要几分钟，别让宿主的短超时掐断。测试和审查同时跑：项目配了 `verifier` 就用它，没配就加一次 `--test "<项目的测试命令>"`；`--no-test` 只审不测。
3. **审完用大白话告诉用户**：必须改的有几条，每条平常怎么会碰到、会看到什么；小问题只报数量。测试没过、没跑出结果，或者审查工具出错没审成，也照实说。不要把原始输出贴过去。
4. **先核实再改。** 照每条写的步骤在代码里走一遍：确实会发生的，改；走不通的，写下理由留着不改：`buildbeat review --dismiss <编号> --reason "<理由>"`。问题属实、但牵涉业务取舍不想改的，由用户定。
5. **改完再跑一次 `buildbeat review`**，它只看上次的修好没有、这次新改的有没有带来新问题。没有必须改的就停，不为小问题再跑；之后的小改不用重审。
6. **看到 `stop:` 就停下找用户**：连续 3 轮还有必须改的。说清问题集中在哪，请用户在把改动做小、留下哪几条、继续改三者里选。
7. **写进 PR**：谁审的、几轮、改了几条、留着没改的是哪几条和理由、测试过没过。

自查和送审的测试共用[本机验证名额](docs/guide/04-adapter-guide.md#本机内存紧张时)。看到 `tests: waiting` 时等它自己继续，别另起一份。本机名额最多等 30 分钟，自查原有的单仓锁另算，最多也等 30 分钟。超时报未验证。

写代码时只跑和改动有关的测试，不反复跑全套；CI 会必过全套的项目，送审也可以配成只跑有关的，见[测试要跑很久](docs/guide/04-adapter-guide.md#测试要跑很久)。

自查不是批准，不能拿来当合并依据。项目还要送审凭证的，先自查到没有必须改的（加 `--no-test`，测试留给送审跑），再走下面的送审，能省几轮。细节见[自查当前分支](docs/guide/14-self-review.md)。

## 送审：PR 模式（`approval: pr`，四步）

适用于已用 GitHub/GitLab Issue 管需求与验收、用 PR/MR 管合并审批，并在项目 `delivery/run-config.yaml` 配置了 `approval: pr` 的项目。**哪些改动需要送审，由项目自己的规则决定**；其余改动自查完直接走 Issue 和 PR，无需建 Work。

1. **写一页 `work.md` 并接受**：只在 `delivery/work/<ID>/work.md` 记录审查与执行所需的精简上下文——Issue 链接（`- ref: <Issue URL 或 owner/repo#N>`）、目标、改动范围（做/不做）、关键技术决定、简明实施计划、验收（机器验证命令与人工确认项）和停止条件（不要抄整张 Issue）。先于代码提交 `work.md`，再执行：
   `buildbeat accept --repo . --work <ID> --as human --by <owner> [--note <原话>]`（用户已明确授权就直接记，不重复问）。
2. **写代码并送审**：会话自己写代码、自己提交，提交信息末尾空一行写 `Work: <ID>`（从 `work.md` 第一次提交起的改动都算这项工作的，之后改 `work.md` 不会重算起点）。配置改动要先提交，然后执行：
   `buildbeat review --repo . --work <ID> [--commit <sha>]`（不写就是 `HEAD`；可能跑很久，脱离宿主短超时启动。测试卡死会自己停下并写明卡在哪，别中途杀掉重跑）。
3. **修复或裁决阻断项**：验证没过，先看打印出来的失败行：是改动造成的就修，不是（`verify is not steady`、环境问题）就对同一个提交重跑，别为它改代码。审出 P0/P1（或超过 `maxReviewSeverity`）时停在 `WAITING_HUMAN`。修在新提交里再送审，旧轮自动作废；`not blocking` 下面列的小问题，值得改的放进同一个提交。若不同意某条意见，把用户的裁决记入账本：
   `buildbeat decide --repo . --work <ID> --action accept|dismiss --fingerprint <fp> --as human --by <owner> --note <理由>`（审出阻断项时验证会被停掉：全部 `dismiss` 后，对同一个提交再跑一次 `review`，只补验证，不重审。PR 模式下验证已经过了的，全部 `dismiss` 后会自动压实 `run-record.json` 收口；`accept` 表示确认要修，仍会阻断直到修复并重新送审）。
4. **就绪检查与 PR 摘要**：通过后不为小问题再改代码，一改就要整轮重测重审；留着的写进 PR，用户要改再改。提交 `delivery/work/<ID>/` 下的送审记录，推送和开 PR 前执行：
   `buildbeat check --repo . --work <ID> --ready`（CI 里可用 `--base <ref>` 自动发现改动的 Work；`not ready` 就按提示处理，不要先推）。需要生成纯本地 PR 证据摘要时跑 `buildbeat status --repo . --work <ID> --pr-body`，经用户授权后再由会话调用 `gh pr create --body-file -` 等宿主工具。

**PR 模式下不写 `result.md`，也不执行关窗（`decide --action close`）**：需求、决定、进度和收尾结论归 Issue 与 PR，`check --ready` 不要求结果文档或关窗决定（仅当某项工作显式声明了 `release:` 上线回读时，再按指南做回读与收口）。详见[配合 GitHub Issue 与 Pull Request](docs/guide/13-github-pr.md)。

### 常用辅助命令

| 意图 | 命令 |
|---|---|
| 查看当前送审状态、未裁决阻断项与下一步 | `buildbeat status --repo . --work <ID>`（可加 `--json`） |
| 排查配置或环境问题 | `buildbeat check --repo . [--work <ID>]` |
| 自动补 `Work:` 提交标记（可选） | `buildbeat hooks install --repo .`（不覆盖已有钩子） |

### 本地审批模式与其他已有能力（按需）

未使用托管 PR 或配置为默认 `approval: local` 的项目照旧：审查通过后停在本地等人工批准/拒绝，合并后按需写 `result.md`、执行上线回读（`buildbeat release`）和关窗（`decide --action close`）。这些用法以及代码溯源（`buildbeat history`）、读者测试（`buildbeat reader`）和无运行时用法见下方按需指南。

## 送审的一轮怎么收场

- `FAILED`：验证没过，或提交改了 `allowedPaths` 之外的目录，或验证后检出不干净。修好再送。
- `CANCELLED`：工具出了问题（超时、崩溃、exit 75、审查者没交报告或动了文件）。这不是对提交的判定，环境好了再送。
- 通过或等决定：验证过了、审完了——`approval: pr` 且无阻断问题时直接压实 `run-record.json` 结束为 `SUCCEEDED` 供 PR 携带，不再要求本地再批一次；默认 `approval: local` 停在 `WAITING_HUMAN` 等本地批准。存在未裁决的 P0/P1 时两种模式都会停在 `WAITING_HUMAN`，先修或先裁决。
- 默认配置（`maxReviewSeverity: P2`）下 P2、P3 不拦通过（若项目配置为 `P3`，P2 同样阻断）；即便不阻断，里面也可能有真问题：修 P0/P1 时把平常会碰到的 P2 一起修掉，本轮没有阻断项时把平常会碰到的列给用户，用户要修再修。
- 输出里有 `stop:`：已经连续 3 轮（或 6、9……轮）审出阻断问题，下方会汇总当前未裁决的阻断项与跨轮重复锚点。先别接着修，停下找用户：说清连续几轮、问题集中在哪、是不是在反复改同一处，请用户在缩小范围、一次性裁决这些问题、继续修三者里选。用户说继续，就修到下一个 `stop:` 再问。
- 已经通过也会出 `stop:`：上一轮通过了，只为没拦着的小问题改代码又送审，连续满 2 次（或 4、6……次）。先别再改，把下面列的几条用大白话告诉用户，问是继续改还是写进 PR；用户没说继续就写进 PR。
- 标为 `scope: "pre_existing"` 的既有问题单列展示，不自动阻断（除非用户显式 `accept` 要求本次一并修）。改动超过 1000 行时 `review` 会提示建议拆成两段连续收口。

找用户只在这几处：工作说明要确认、审查问题要裁决、本地模式下审完等拍板、环境坏了、审查连续几轮不收，或者通过后还在为小问题反复送审（都是 `stop:`）。

## 执行规则

- 用户只需理解范围、审查结论和决定；命令和编号由会话处理。
- 一项工作对一个可验收的结果负责。范围内继续推进，不因单个文件或步骤完成就结束。
- 新会话先读项目入口（`AGENTS.md`）、`work.md`、Git 和 `status`。
- 写的不审。审查者是另一个上下文里的只读 AI，可以就是用户正在用的工具另开一个无头会话；会话自己说“检查过了”不算证据，只有 Git 和真实命令的结果算。没配审查者的项目只验证不审查，对用户如实说“验证过、没审查”。
- 决定身份如实记。用户在对话里明确说出的决定，用 `--as human --by <owner>` 转达，记录会注明经 AI 会话录入；会话不得替人批准或擅自裁决阻断项。
- `delivery/` 跟代码一起进 Git，不要用 `.gitignore` 或 `.git/info/exclude` 排除它。其中的截图、压缩包和日志不进 Git，`templates/gitignore.template` 已写好规则。工作文件夹只放这项工作的记录和它确实要用的少量文件，命令输出和一次性脚本不放进去。
- 项目已有的规范归项目，不覆盖；部署和线上监控用项目自己的工具。有界面的项目在配置里写 `requireScreenshot: true`，验证命令把真渲染 PNG 写进 `BUILDBEAT_SCREENSHOT_DIR`。
- merge、push、发布、部署各要各的授权；送审通过只表示提交满足检查条件。不要用 `git add -A`，只提交本次具体的文件。
- 范围检查、环境变量白名单、批准绑提交、台账校验，都不替代宿主沙箱和服务端保护。

## 配置

项目一份 `delivery/run-config.yaml`，说明这个项目里一个提交怎么验、让谁审（PR 协作项目加上 `approval: pr`）。样板是 `templates/run-config.example.yaml`，照抄后把验证命令和审查命令换成真实的；`templates/envelope/` 复制成 `delivery/envelope/`。审查命令用本机已有的 AI 命令行工具，只有一个就用它；按[只有一个 AI 工具，或者先不配审查](docs/guide/04-adapter-guide.md#只有一个-ai-工具或者先不配审查)配置，配完跑 `buildbeat check`。暂时不想配审查，就删掉 `reviewer` 那段。

单项工作要和项目不一样时，在 `delivery/work/<ID>/run-config.yaml` 里只写要覆盖的键，还可写 `allowedPaths`（允许改动的目录）、`base`（改动起点提交）与 `release`（仅声明上线回读时需要）。

## 按需阅读

- [自查当前分支](docs/guide/14-self-review.md)
- [配合 GitHub Issue 与 Pull Request](docs/guide/13-github-pr.md)
- [快速开始](docs/guide/01-quickstart.md)
- [一轮审查与配置](docs/guide/02-workflow-guide.md)
- [决定与证据（本地审批、关窗、上线回读与读者测试）](docs/guide/07-approval-guide.md)
- [接续（跨会话接手与代码溯源）](docs/guide/11-session-handoff.md)
- [安全边界](docs/guide/09-security-boundaries.md)
- [只用 Skill 和项目文件（无运行时）](docs/guide/12-without-runtime.md)
