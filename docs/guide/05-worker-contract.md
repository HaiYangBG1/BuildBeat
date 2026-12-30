# 审查者和验证者的合同

[English](05-worker-contract.en.md)

验证者跑项目真实的验收命令。它的输入里有改动的起点（`base`）和被审的提交（`commit`），可以用来只跑和改动有关的测试，见[测试要跑很久](04-adapter-guide.md#测试要跑很久)。它不改文件、不挪动 HEAD；验证后检出不干净或 HEAD 变了，这一轮记为 `FAILED`。

审查者独立、只读，看的是固定的一个提交。它动了检出里的文件，这一轮记为 `CANCELLED`，报告作废。

审查报告写进 `$BUILDBEAT_OUTPUT`：`{"status":"succeeded","findings":[{"severity": "P1", "summary": "具体问题", "file": "src/a.js", "line": 42, "category": "logic", "scope": "new"}]}`。`severity`（P0–P3）和 `summary`（字符串）必填；`file`（相对路径）、`line`（正整数）、`category`（短类别标签）、`scope`（`"new"` 或 `"pre_existing"`，默认 `"new"`）为可选结构化字段。`P0` / `P1` 阻断批准，但 `scope: "pre_existing"` 的既有问题单列展示且不自动阻断（除非人显式 `accept`）。同时提供 `file` 与 `category` 时，运行时计算跨轮稳定锚点指纹 `anchorFingerprint` 用于计量与重复热点识别。没有问题也要交 `{"findings": []}`。报告外面包一层 json 代码块可以接受。

读不懂的报告、缺 severity 的问题、退出 0 却没写报告（只打印在 stdout 不算），都记为 `invalid-output`，属于工具故障，不能据此要求改代码。

审查者的输入里有工作说明（`workArtifact`：仓内路径和已接受的摘要）、起点提交、上次审查过的提交、历史裁决、主线审查规则文件（`reviewRules`，主线存在 `REVIEW.md` 时提供），以及项目有意不在验证里跑的检查（`deferred`，配置了才有）。提示词可以用它们；审查者不能自行批准。

环境缺工具、后端不可用、沙箱禁止必要操作，用 exit 75；不要通过改代码掩盖环境问题。日志不要输出凭据。提交、退出码和证据都由运行时自己回读，自述不能替代事实。
