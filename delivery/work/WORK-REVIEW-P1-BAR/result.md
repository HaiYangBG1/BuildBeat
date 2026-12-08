# WORK-REVIEW-P1-BAR 结果

随包的审查提示词写清了什么算 P1：要写得出真实使用里怎么触发，只在构造条件下出现的记 P2，后果够得上 P0 的除外；由人确认、合并后或上线后才能核对的验收，送审时不追。所有者批准的提交是 `eb81639`，经 PR #155 以 merge commit `61ee15b` 合入 `main`，随 v6.3.0 发布。codex 只读审查 1 轮。

## 定了什么

- 这条标准只写在提示词里，由审查者判断；`maxReviewSeverity` 和阻断规则没改。
- 审查一轮列全，不换角度重提已裁决的取舍。
- 本仓和示例项目的提示词与模板保持一致。

## 剩下什么

都还没转成新的工作。括号里的编号是审查意见，全文在本文件夹的 `review-findings.jsonl`。

- 早先复制过提示词的项目不会自动更新，要自己把新的复制到 `delivery/envelope/prompts/`。
- 送审轮数和构造条件类 P1 有没有变少，要等用上新提示词的项目积累数据。
- 一条 P2 没改：中英文工作流指南没写"后果够得上 P0 的除外"（`df89715defd5175e`），提示词本身写了。

## 写进了项目哪些文档

- templates/envelope/prompts/reviewer.md @ eb81639 — P1 的标准、不追送审时拿不到的验收、一轮列全
- delivery/envelope/prompts/reviewer.md @ eb81639 — 本仓自己用的提示词，同上
- example/delivery/envelope/prompts/reviewer.md @ eb81639 — 示例项目的提示词，同上
- docs/guide/02-workflow-guide.md @ eb81639 — `maxReviewSeverity` 一条说明 P1 由提示词定
- docs/guide/02-workflow-guide.en.md @ eb81639 — 同上的英文版
- CHANGELOG.md @ eb81639 — 新标准，以及已复制过提示词的项目要自己再复制一次
