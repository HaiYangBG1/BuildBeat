# WORK-REVIEW-BASE 结果

一项工作的改动从它的 work.md 第一次提交算起，会话不能再靠改 work.md 或 `base` 让写好的代码逃过范围检查和审查；`run-config.yaml` 没提交就不能送审；主线上已有的改动不算这项工作的。所有者批准的提交是 `317bcee`，经 PR #166 合入 `main`，进 v6.5.0。codex 只读审查 6 轮，最后一轮的 2 条阻断意见由所有者裁决放过。

## 定了什么

- 起点是第一次提交 work.md 的那个提交，里面夹带的代码也算。`base` 只能写那之前的提交，或主线上已有的提交。
- 主线是远端的默认分支（本机记录的），没有远端就用本机的 `main` 或 `master`；不加配置键，免得多一处会话能改的地方。
- 叠放的分支：开工前下面几层的改动不算；合并主线后，和主线一样的文件不算；开工后再合进来、还没进主线的分支算，用变基同步下层就不算。
- 送审用的两份 `run-config.yaml` 和被审的提交比，不和 HEAD 比，否则可以先提交一份放宽的配置、审完再丢掉。
- 不防存心造假（改写提交历史、伪造远端分支），范围检查本来就不替代沙箱和服务端保护。

## 剩下什么

都还没转成新的工作。括号里的编号是审查意见，全文在本文件夹的 `review-findings.jsonl`。

- 所有者裁决放过的 2 条少见情形：第一次提交 work.md 时顺手改了别的工作的记录、之后又合并主线，这处改动查不到（`0b38f67df85373cf`）；分两段做、中间重新核实过现状、第一段又是压缩合并的，`status` 会漏提醒主线后来的改动（`cdcda8b1ffb46ddd`）。
- 没改的 P2：现状重新核实过、其实没比对时，`status` 仍写"和起点比过"（`2e4368ba17d7c6d4`）；仓库的第一个提交就带着 work.md 和代码时，那些代码不算（`3df831b4605b2607`）。
- 各项目升级后能不能照常送审，升级时由所有者看。服务器上换过默认分支的，本机要先跑一次 `git remote set-head origin --auto`；配置没进 Git 的，要先提交。

## 写进了项目哪些文档

- docs/guide/02-workflow-guide.md @ f0d9134 — 起点怎么算、主线是哪个、配置要先提交
- docs/guide/02-workflow-guide.en.md @ f0d9134 — 同上的英文版
- docs/guide/01-quickstart.md @ d53a0a0 — `base` 只能往前写
- docs/guide/01-quickstart.en.md @ d53a0a0 — 同上的英文版
- docs/guide/09-security-boundaries.md @ d53a0a0 — 范围检查防不了改写历史和伪造远端分支
- docs/guide/09-security-boundaries.en.md @ d53a0a0 — 同上的英文版
- docs/guide/11-session-handoff.md @ 317bcee — 送审后现状和哪个提交比
- docs/guide/11-session-handoff.en.md @ 317bcee — 同上的英文版
- SKILL.md @ d53a0a0 — 写代码、送审两行和 `base` 的说法
- templates/run-config.example.yaml @ d53a0a0 — `base` 那行注释
- CHANGELOG.md @ 317bcee — 新规则和升级时要做的事
