# WORK-VERIFY-DEFERRED 结果

项目可以在 `workers.verifier.deferred` 里写明哪些检查有意不在送审时跑、放在哪跑，审查者会收到这张表，不再因为验证日志里没有而要求补跑。所有者批准的提交是 `cc0f19d`，经 PR #156 以 merge commit `e27656a` 合入 `main`，随 v6.3.0 发布。codex 只读审查 1 轮。

## 定了什么

- 键放在验证命令下面，每项 `name` 和 `where` 都必填；单项工作换了验证命令，这张表一起换掉。
- 只有审查者收到（`BUILDBEAT_INPUT.deferred`）；`buildbeat check` 会打印 `left out of verify: …`。
- 没写进表里的跳过，审查者仍应指出。
- 不核对 `where` 写的地方是否真的跑了，那是项目自己的 CI。

## 剩下什么

都还没转成新的工作。括号里的编号是审查意见，全文在本文件夹的 `review-findings.jsonl`。

- 配上以后，"跳过了慢测试、缺通过证据"这类 P1 是否不再出现，还没有项目回报确认。
- 三条 P2 没改：指南没写沿用旧提示词的项目要先换新提示词，这张表才起作用（`cc19db7367ffa6e7`）；`name` 或 `where` 里带换行时，`check` 的那一行会断成几行（`2e7c0cfb30aa9510`）；某项多写了 `__proto__` 键时不报错（`06bb9ab1c9e12db6`）。

## 写进了项目哪些文档

- templates/envelope/prompts/reviewer.md @ cc0f19d — `deferred` 里的检查不在验证日志里不算问题
- delivery/envelope/prompts/reviewer.md @ cc0f19d — 本仓自己用的提示词，同上
- example/delivery/envelope/prompts/reviewer.md @ cc0f19d — 示例项目的提示词，同上
- templates/run-config.example.yaml @ cc0f19d — `deferred` 的注释示例
- docs/guide/02-workflow-guide.md @ cc0f19d — 验证可以写 `deferred`
- docs/guide/02-workflow-guide.en.md @ cc0f19d — 同上的英文版
- docs/guide/05-worker-contract.md @ cc0f19d — 审查者的输入里多了 `deferred`
- docs/guide/05-worker-contract.en.md @ cc0f19d — 同上的英文版
- CHANGELOG.md @ cc0f19d — 新配置键、输入字段和 `check` 的输出
