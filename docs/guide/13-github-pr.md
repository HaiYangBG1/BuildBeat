# 配合 GitHub Issue 与 Pull Request 使用（可选）

[English](13-github-pr.en.md)

BuildBeat 默认是纯本地 Git 工作流（`approval: local`），不依赖任何代码托管平台，也不要求使用 GitHub 或 Pull Request。

如果你的团队使用 GitHub Issue 与 Pull Request（或 GitLab / Gitea / 云效等带合并请求的平台），可以按本页开启**可选的 PR 协作模式**：让 Issue 管需求与验收、让 PR 管服务端合并审批、让 BuildBeat 专注做**本地真实命令验证 + 独立只读审查 + 可供 CI 核验的提交证据**。

BuildBeat 运行时本身不联网，也没有 `push`/`merge` 调用路径，例外只有一处：[自查](14-self-review.md)给了 Issue、或者分支名里带编号时，用你本机的 `gh issue view` 去读（见[安全边界](09-security-boundaries.md)）；推送和建 PR 始终由你授权后，由你或 AI 会话调用本机工具（如 `gh`、`glab`）完成。

## 1. 在项目配置里开启 PR 审批模式

在 `delivery/run-config.yaml` 中加一行 `approval: pr`（不写时默认为 `local`）：

```yaml
approval: pr
```

开启后变化如下：

- **没有阻断问题时直接落盘审查记录**：`buildbeat review --repo . --work <ID>` 验证和审查全部通过且无未裁决阻断项时，直接压实 `delivery/work/<ID>/runs/<RUN>/run-record.json`（其中 `approvals: []`，不会伪造本地人工批准），不再要求在本地重复敲一遍 `decide --action approve`。
- **有阻断问题时照常停下来**：发现未裁决的 P0/P1（或超过 `maxReviewSeverity`）时，仍停在 `WAITING_HUMAN`。在新提交修好并重跑这条命令，或者由人执行 `decide --action dismiss` 裁决完最后一条阻断项：验证已经过了的，该轮自动收口并生成 `run-record.json`；验证被停掉的，对同一个提交再跑一次 `review`，只补验证，过了就收口。
- **默认不写 `result.md`、也不执行关窗**：在 PR 协作项目里，需求结论与进度由 Issue 和 PR 承载，`check --ready` 不要求 `result.md` 或 `decide --action close`。若某项工作显式声明了 `release:`，须按惯例在上线且最近一次回读通过后再关窗；未声明 `release:` 但项目仍要求关窗时，可在 PR 分支内写 `result.md` 并关窗（`check --ready` 仍允许审查提交之后仅改动 `delivery/work/<ID>/`）。

## 2. 配合 Issue 时精简 `work.md`

需求目标和验收标准已经在 GitHub Issue 里写清时，不要把全文抄一遍进 `work.md`（避免双真源漂移）。`work.md` 只需要保留 AI 执行期最容易丢失的上下文：

- **起因**：用 `- ref:` 写明完整 Issue 链接或 `owner/repo#编号`（`buildbeat status --repo . --ref '#编号'` 支持按 URL、`owner/repo#编号`、`#编号` 互查；在 Shell 里用引号包住 `#`，避免被当成注释）。
- **已核实的现状**：带核实日期、提交号与代码行范围（`path:start-end`），方便换会话时检测过期。
- **范围与开工前待拍板**：明确 `In` / `Out`、可见命名与技术取舍。
- **验收与停止条件**：机器验证命令和只有人能确认的条目。

普通微小改动（例如改错别字或样式微调）可以直接走 Issue + PR，不必每件事都建 `delivery/work/`；把 BuildBeat 留给需要独立审查、范围约束或跨会话接续的工作。

## 3. 会话如何配合 `gh` 创建 PR

在 PR 模式下，AI 会话按以下顺序推进（推送与建 PR 前必须先获你确认）：

```bash
# 1. 送审当前分支上的代码提交（work.md 已先提交并 accept）
buildbeat review --repo . --work WORK-X

# 2. 有阻断问题时修在新提交里再送审，或按用户决定裁决：
# buildbeat decide --repo . --work WORK-X --action dismiss --fingerprint <fp> --as human --by <you> --note "<理由>"

# 3. 提交 delivery/work/WORK-X/ 的送审记录后，推送前自查就绪状态（无需写 result.md 或关窗）
buildbeat check --repo . --work WORK-X --ready

# 4. 生成纯本地 Markdown 证据摘要，经用户授权后推送并创建 PR
buildbeat status --repo . --work WORK-X --pr-body | gh pr create --title "<PR 标题>" --body-file -
```

`buildbeat status --repo . --work WORK-X --pr-body` 只读本地 Git 和工作记录，输出目标、关联引用、验证与审查结果、问题裁决、收口写回与人工确认项，不依赖 `gh`，同样适用于 GitLab（`glab mr create`）或手工粘贴到任意平台的合并请求正文。

## 4. 在 GitHub Actions 中核验送审凭证（可选）

仓库模板附带了一份可直接复制的样板 [`templates/ci/github-buildbeat-ready.yml`](../../templates/ci/github-buildbeat-ready.yml)，复制到 `.github/workflows/buildbeat-ready.yml` 即可在每个 PR 上自动调用 `buildbeat check --ready`：

- **按 PR 改动自动发现 Work**：`buildbeat check --repo . --ready --base <base-sha> --head <head-sha>` 自动扫描该 PR 改动过的所有 `delivery/work/<ID>/work.md` 并逐项核验。
- **防分支私改模式**：提供 `--base` 时，运行时从 `--base`（主线）读取项目配置的 `approval` 模式，PR 分支私自把 `local` 改成 `pr` 不会被放行。
- **按风险选择性接入**：默认情况下，PR 没有改动任何 Work 会失败（fail-closed）；如果仓库只对部分 PR 使用 BuildBeat，在工作流里加上 `--allow-no-work`，未建 Work 的普通 PR 会直接通过，建了 Work 的 PR 仍会严格校验。
- **显式指定审查模式**：如果 CI 希望显式按 PR 审查凭证校验（不依赖主线配置），可加 `--reviewed`。
