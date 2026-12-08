# WORK-WORKTREE-LOCK 结果

同一个仓库开了几个 git worktree，现在也只跑一轮审查：一个在送审时，另一个再送会马上被拒，报 `another review is running in this repository; held by …`。所有者批准的提交是 `d806572`，经 PR #154 以 merge commit `86d57c9` 合入 `main`，随 v6.3.0 发布。codex 只读审查 3 轮。

## 定了什么

- 仓库级的两把锁（送审、改共享 Git 状态）放在各 worktree 共用的 `<git-common-dir>/buildbeat/locks/`；每轮自己的锁仍在检出里。
- 仓库忙时马上报错，不排队等；不加整机名额。
- 给新一轮编号时会跳过已有的 `run/` 分支，别的 worktree 被杀掉的那一轮留下的分支不会撞号。
- 新旧版本的锁位置不同，互相看不见，同一仓库的会话要一起升到 6.3。

## 剩下什么

都还没转成新的工作。括号里的编号是审查意见，全文在本文件夹的 `review-findings.jsonl`。

- 真实项目几个 worktree 并行送审不再撞车，还没有项目回报确认。
- 三条 P2 没改，真碰到再修：Git 公用目录名以空格结尾时会退回各用各的锁（`1d70a5e8a59d53fe`）；编号在拿锁之前取，两边同时送审、其中一个又被杀掉时可能撞号（`1dd6f3c04974aba5`）；`run/` 分支多到超过命令输出上限时，编号会忽略这些分支（`532d3466de87846e`）。
- `docs/guide/02-workflow-guide.en.md` 和 `docs/guide/09-security-boundaries.en.md` 还没写"几个 worktree 共用一把锁"，中文版已写。

## 写进了项目哪些文档

- docs/guide/02-workflow-guide.md @ b1a197c — 一个仓库同一时间只跑一轮，同一仓库的几个 worktree 也算
- docs/guide/09-security-boundaries.md @ b1a197c — 锁一行写明几个 worktree 共用一把锁
- CHANGELOG.md @ e17456f — 锁的新位置、编号规则和一起升级的提醒
