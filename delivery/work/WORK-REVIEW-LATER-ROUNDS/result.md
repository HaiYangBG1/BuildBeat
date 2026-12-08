# WORK-REVIEW-LATER-ROUNDS 结果

从第 2 轮起，审查只拦没修好的和平常用就会碰到的，其余照样列出来但不拦；Skill 让会话修 P0、P1 时把平常会碰到的 P2、P3 一起修掉。所有者批准的提交是 `3a782ae`，经 PR #163 以 merge commit `aa9e234` 合入 `main`，进 v6.4.0。codex 只读审查 1 轮，没有阻断意见。

## 定了什么

- 按"平常会不会碰到"分，不按"是不是改坏了原来好的"分：后一种会放过修复时新写的、本来就错的代码。也不按"要不要碰巧"分：重审时有一次把丢数据降成了 P2。
- 审查者靠输入里有没有 `lastReviewed` 分第几轮。没有时（第 1 轮、变基过、换了机器）按第 1 轮的标准审。
- 第 1 轮的标准、`maxReviewSeverity`、5 轮 `stop:` 和运行时都没改。
- 代价所有者已接受：不太常见的真问题（比如只在月初出现的）多半只列出来、不拦，靠会话顺手修。

## 剩下什么

都还没转成新的工作。括号里的编号是审查意见，全文在本文件夹的 `review-findings.jsonl`。

- 审查轮数有没有下降，要等用上新提示词的项目攒四周数据，用 `buildbeat status --metrics` 看。
- 早先复制过提示词的项目不会自动更新，要自己把新的复制到 `delivery/envelope/prompts/`。
- 两条 P2 没改，所有者批准时已看过：更新说明和 Skill 没写"项目设了 `maxReviewSeverity: P3` 时 P2 照样拦"（`c2a086ffe6e48969`）；指南写"第 2 轮起"，没写变基后按第 1 轮的标准审（`3a21b783154e6da4`）。

## 写进了项目哪些文档

- templates/envelope/prompts/reviewer.md @ 3a782ae — 第 2 轮起只拦没修好的和平常就会碰到的
- delivery/envelope/prompts/reviewer.md @ 3a782ae — 本仓自己用的提示词，同上
- example/delivery/envelope/prompts/reviewer.md @ 3a782ae — 示例项目的提示词，同上
- SKILL.md @ 3a782ae — 审查记成 P2、P3 的怎么处理
- docs/guide/02-workflow-guide.md @ 3a782ae — `maxReviewSeverity` 一条补第 2 轮起的标准和 P0 例外
- docs/guide/02-workflow-guide.en.md @ 3a782ae — 同上的英文版
- CHANGELOG.md @ 3a782ae — 新规则，以及已复制过提示词的项目要自己再复制一次
