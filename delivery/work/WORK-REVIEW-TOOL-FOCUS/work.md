# 收敛 Skill 与 README 为独立审查工具，PR 模式下不再要求结果文档和关窗

## Goal

将 BuildBeat 的 `SKILL.md`、中英文 `README`、`package.json`、Claude Code 插件简介与 PR 指南收敛为「面向人和 AI 会话的提交验证与独立只读审查工具（维护模式）」，在 `approval: pr` 模式下把默认流程精简为四步且不再要求写 `result.md` 或执行关窗，同时保持全部现有命令、配置键、记录格式与 `approval: local` 流程兼容不变。

## Why now

- ref: https://github.com/HaiYangBG1/BuildBeat/issues/181
- related: WORK-PR-WORKFLOW

2026-12-21 所有者确认本仓进入维护模式，聚焦独立审查稳定性与实质 Bug（原话：「开干」）。当前 [PR 指南](../../../docs/guide/13-github-pr.md) 已明确 Issue 管需求、PR 管审批、BuildBeat 专注验证与独立审查，但 `SKILL.md`、`README.md`、`README.en.md`、`package.json` 及插件清单仍以「需求级上下文管理」为首要口径，且 `SKILL.md` 与 `13-github-pr*.md` 在 `approval: pr` 下仍引导写 `result.md` 并关窗，导致 PR 协作项目重复维护双份记录。

## Facts checked (2026-12-21, on `181c7db`)

- Confirmed: `SKILL.md:1-80` 的 frontmatter 描述与正文仍以「记录需求上下文」为首，操作表将查进度、代码溯源、读者测试、上线回读、关窗与送审并列，第 63 行在 `approval: pr` 下仍只写「可在开 PR 前写好 `result.md` 并关窗」，未写明可不写、不关窗。
- Confirmed: `src/runtime/ready.js:240-394` 与 `tests/pr-workflow.test.js` 中，`check --ready` 在 `approval: pr` 模式下不要求 `result.md` 或关窗决定即可返回 `ready:`。
- Confirmed: `README.md:1-245`、`README.en.md:1-245`、`package.json:4`、`.claude-plugin/marketplace.json:6-13`、`plugins/buildbeat/.claude-plugin/plugin.json:6`、`plugins/buildbeat/README.md:1-15` 仍以项目上下文管理为主口径，未注明维护模式。
- Confirmed: `tests/check_docs.py:287-371, 611-623, 770-780, 871-898` 强制校验中英文 README 一级章节数与 `bash`/`text` 代码块一致、包含 `面向人和 AI 会话`/`for humans and AI sessions`、`/plugin install buildbeat@buildbeat-plugins`、`.buildbeat/runtime/`、`.buildbeat/worktrees/`、`01-quickstart`、`CONTRIBUTING.md`、`LICENSE`、`SKILL.md` 含 `docs/guide/12-without-runtime.md` 链接与 `` `buildbeat` `` 描述、`package.json` 描述以 `BuildBeat` 开头且 40–300 字符含 `human`。
- Confirmed: `docs/guide/13-github-pr.md:23, 44-45` 与 `docs/guide/13-github-pr.en.md:23, 44-45` 在 PR 模式步骤中仍列出 `decide --action close`。

## Scope

In:
- `SKILL.md`：默认流程收敛为 `approval: pr` 四步（写一页 `work.md` 并接受 → 送审 → 裁决阻断项 → `check --ready` / 可选 `--pr-body`），明确 `approval: pr` 不写 `result.md`、不关窗；保留全部审查收场判定与执行硬规则；将 `approval: local` 批准/关窗/上线回读、代码溯源、读者测试、无运行时用法收进按需指南入口。
- `README.md`、`README.en.md`：中英文同步改口径为提交验证与独立只读审查工具并标明维护模式；移除不再适用的上下文/接续/归属/溯源配图（保留 `hero.jpg`、`evidence-*`、`loop-*`），不新做配图。
- `docs/guide/13-github-pr.md`、`docs/guide/13-github-pr.en.md`：与 `SKILL.md` 对齐，明确 `approval: pr` 默认不写 `result.md`、不关窗，仅声明 `release:` 或按需时再关窗。
- `package.json`、`.claude-plugin/marketplace.json`、`plugins/buildbeat/.claude-plugin/plugin.json`、`plugins/buildbeat/README.md`：同步简介与关键词口径。
- `CHANGELOG.md`：新增 `## Unreleased` 记录本次维护模式与文档口径收敛。

Out:
- 不删除任何 CLI 命令，不修改 `src/` 运行时代码、配置键、台账或记录格式。
- 不实施路径分流引擎（`#179`）与离线评测框架（`#180`），不修改 `delivery/envelope/prompts/`（留待 `#178`）。
- 公开仓不写入任何私有项目、内部单号或本地路径；GitHub About 修改与私有介绍页 `buildbeat-site` 同步发布需合并后另行授权，不在本提交内执行远端修改。

## Decisions before starting

- 保留既有配图文件在 `docs/assets/readme/` 暂不物理删除，仅从 `README.md` 与 `README.en.md` 移除不再适用的配图引用，避免破坏外部引用或旧标签链接。
- `package.json` 与 `plugins/buildbeat/.claude-plugin/plugin.json` 版本号保持当前 `6.7.0` / `0.14.0` 不在本 PR 跳号（按 `docs/RELEASING.md` 留待独立发版 PR 统一升版）。

## Acceptance

Checked by machine:
- `npm test && npm run check:docs && npm run test:envelope && npm run test:plugin && npm run test:pack-firstrun && npm run pack:check` 全部通过，`git diff --check` 无输出。
- `approval: local` 示例流程通过现有 `tests/example-firstrun.test.js` 与 `npm run test:pack-firstrun` 验证。
- 在隔离临时 git 仓库中，让全新无上下文只读/受控会话（仅读新版 `SKILL.md`）或完整实跑验证 `approval: pr` 下「审出 P1 → 修复再送审 → `check --ready` 通过」全流程，确认过程中未生成 `result.md` 与 `close` 决定且 `check --ready` 返回 `ready:`。

Confirmed by a person:
- 审阅独立 `buildbeat review` 结论、验收实跑记录与已安装 Skill 副本更新步骤，决定是否批准、推送、开 PR，以及是否同步更新 GitHub About 与介绍页。

## Implementation plan

1. 提交并接受本 `work.md`。
2. 重写 `SKILL.md`，对齐 `docs/guide/13-github-pr.md` 与 `docs/guide/13-github-pr.en.md`。
3. 同步改写 `README.md`、`README.en.md`、`package.json`、`.claude-plugin/marketplace.json`、`plugins/buildbeat/.claude-plugin/plugin.json`、`plugins/buildbeat/README.md` 与 `CHANGELOG.md`。
4. 跑完仓库全量测试与文档检查，并执行一次隔离 `approval: pr` 新会话按新版 `SKILL.md` 实测。
5. 提交后执行 `buildbeat review --repo . --work WORK-REVIEW-TOOL-FOCUS` 过独立只读审查。

## Stop conditions

- 若发现任何测试或文档检查要求改动 `src/` 运行时行为或破坏 `approval: local` 兼容性，立刻停下请所有者确认。
- 独立审查连续 3 轮触发 `stop:` 时停下交人裁决。
