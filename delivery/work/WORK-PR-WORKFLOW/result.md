# WORK-PR-WORKFLOW 结果

为 BuildBeat 新增可选的 Pull Request 协作模式，同时保持纯本地 Git 模式（`approval: local`）作为零配置默认值，且运行时继续完全离线，不引入网络访问、`git push`、`git merge`、`gh` 或平台 API 调用。所有者批准的提交是 `51d8675`，经 PR #174 以 merge commit `19f5fef` 合入 `main`，尚未发版。codex 只读审查 4 轮（共 6 次 run），最后一轮仅剩 1 条阻断意见由所有者裁决放过。

## 定了什么

- **可选 PR 批准模式（`approval: local | pr`，默认 `local`）**：在 `delivery/run-config.yaml` 或单个工作的 `run-config.yaml` 配置 `approval: pr` 后，验证和只读审查无阻断问题时直接完成并压缩记录（`approvals: []`、`decisions: []`），不伪造本地审批记录，把最终批准留给托管平台的 PR Review / Merge；有阻断问题仍停在 `WAITING_HUMAN`，由人工修改再审或裁决。
- **PR 感知的就绪门禁（`buildbeat check --repo <path> --ready`）**：新增 `--reviewed`、`--base <ref>`（自动发现相对基线分支改动的工作，并按可信基线单调严格校验 `approval` 模式，防 PR 分支自行放宽本地审批）和 `--allow-no-work`。
- **纯本地 PR 摘要生成（`buildbeat status --repo <path> --work <ID> --pr-body`）**：从已提交的工作说明、运行记录和审查台账生成可直接管道交给 `gh pr create --body-file -`、`glab mr create` 等任意托管平台的 Markdown 摘要，并对本机绝对路径做脱敏。
- **跨平台 issue / PR / MR 归一化匹配（`buildbeat status --ref`）**：统一匹配完整 URL、`owner/repo#N`、`owner/repo!N`、`#N`、`!N`，并按主机名与仓库隔离，避免跨仓误匹配。
- **可选模板与双语指南**：提供可选 GitHub Actions 工作流模板 `templates/ci/github-buildbeat-ready.yml` 与中英文指南 `docs/guide/13-github-pr(.en).md`，全部按需拷贝使用，不强制依赖 GitHub。

## 剩下什么

都还没转成新的工作。括号里的编号是审查意见，全文在本文件夹的 `review-findings.jsonl`。

- 所有者裁决放过的 1 条 P1：其他机器在任意自定义容器路径（如 `/app/...`、`/builds/...`）生成 PR 正文时，基于前缀白名单的路径脱敏无法同时区分任意容器前缀与纯文本里的 REST 接口路径（`0a6cbeb4629bdbb4`）。
- 未修改的 6 条非阻断 P2：`pr-body.js` 路径规则会把正文文本中的 `/workspace/:id` 误脱敏为 `<local-path>`（`ba124e532c241774`，在自测 PR #174 正文时已复现）；`pr-body.js` 新增了未在状态列表定义的 `PENDING_REVIEW` 展示名（`56adf92b7955ce65`）；`ready.js` 在 `--base` 下强制取主线与工作配置中更严格的 `maxReviewSeverity`，会覆盖工作显式从 `P3` 放宽到 `P2` 的场景（`6fff0cd11eb018cd`）；以及 3 处多段合并/切换配置边界（`9d515755b8144b2e`、`028a2b2319d1f27d`、`1db009b793d44b1e`）。
- 本次尚未发新 npm 版本，待下一次发布流程统一发布。

## 写进了项目哪些文档

- docs/guide/13-github-pr.md @ 0d17c34 — GitHub Issue / PR 可选接入指南（中文）
- docs/guide/13-github-pr.en.md @ 0d17c34 — GitHub Issue / PR 可选接入指南（英文）
- docs/guide/01-quickstart.md @ 0d17c34 — 说明纯本地模式默认不变、按需切到 PR 模式
- docs/guide/01-quickstart.en.md @ 0d17c34 — 同上英文版
- docs/guide/02-workflow-guide.md @ b3b92db — 补充 `approval: local | pr`、`--pr-body` 与 `--base` 流程说明
- docs/guide/02-workflow-guide.en.md @ b3b92db — 同上英文版
- docs/guide/07-approval-guide.md @ 9e90a8e — 说明 PR 模式下人工批准移至 PR Review / Merge
- docs/guide/07-approval-guide.en.md @ 9e90a8e — 同上英文版
- docs/guide/README.md @ 9e90a8e — 目录加入第 13 篇 PR 协作指南
- docs/guide/README.en.md @ 9e90a8e — 同上英文版
- docs/CAPABILITY-MATRIX.md @ 0d17c34 — 能力矩阵补充 `approval: pr`、`check --ready --base/--reviewed` 与 `status --pr-body`
- SKILL.md @ 0d17c34 — 补充默认纯本地与可选 PR 模式分支以及 `--pr-body` 交接命令
- README.md @ 9e90a8e — 入口说明支持纯本地与可选 PR 协作模式
- README.en.md @ 9e90a8e — 同上英文版
- templates/run-config.example.yaml @ 9e90a8e — 示例配置补充 `approval: local` 注释
- templates/ci/github-buildbeat-ready.yml @ 9e90a8e — 可选 GitHub Actions 就绪检查工作流模板
- CHANGELOG.md @ 9e90a8e — 未发布条目记录可选 PR 协作模式与相关 CLI 能力
