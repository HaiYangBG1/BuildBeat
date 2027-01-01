<p align="center">
  <img src="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/hero.jpg" width="100%" alt="五线谱上依次排着实现、验证、审查、修改、拍板五个音符，一条脉搏线把它们连起来，末端收进一叠写满音符的乐谱">
</p>

<h1 align="center">BuildBeat</h1>

<h3 align="center">改完代码，先请另一个 AI 审一遍</h3>
<p align="center">没参与写的 AI 只读审查，项目自己的测试同时跑，几分钟告诉你必须改哪几条</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@haiyangbg/buildbeat"><img alt="npm 版本" src="https://img.shields.io/npm/v/@haiyangbg/buildbeat?color=d97706&amp;label=npm"></a>
  <a href="https://github.com/HaiYangBG1/BuildBeat/actions/workflows/ci.yml"><img alt="CI 状态" src="https://github.com/HaiYangBG1/BuildBeat/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/@haiyangbg/buildbeat"><img alt="Node 版本要求" src="https://img.shields.io/node/v/@haiyangbg/buildbeat?color=59636e"></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-e5534b"></a>
</p>

<p align="center">中文 · <a href="README.en.md">English</a></p>

BuildBeat 面向人和 AI 会话：**请一个没参与写的 AI 审查改动，同时跑项目自己的测试**。写代码的会话说“改好了，测试都过了”不算数。

需求、决定和进度放在 Issue 和 PR 里。早先版本管项目和上下文的命令照样能用，不再加新功能。

## 审一下

在项目里改完代码，对 AI 说“审一下”，或者自己跑一条命令。不用配置，也不用先提交：

```
$ buildbeat review --issue issue.md --test "npm test"
reviewing 2 file(s) (+16 -8) since main c613a90, 2 not committed
round 1: codex
requirement: issue.md

must fix: 1 (reviewed in 28s)
1. src/export.js:26  合计始终按全部流水计算，包含了被类别或日期筛选排除的金额。
   when: 用现有测试数据只导出「交通」，明细只有 12.00 元，合计却是 2547.50 元。筛选后没有任何明细时，合计也仍是 2547.50 元。
   fix:  先保存第 24 行筛选后的流水，再用这批流水生成明细并调用 total，确保没有匹配记录时合计为 0.00。
minor: 1
- tests/export.test.js:37  类别和日期筛选测试都没有核对合计金额，且删除了无匹配记录的用例，建议补上这三种情况下的合计断言。
tests: passed in 1s (npm test)

next: fix them and run buildbeat review; it looks only at what changed. To leave one as it is: buildbeat review --dismiss <number> --reason "<why>"
```

- **审的是当前分支和主线的差别**，没提交的改动也算。给了 Issue，就对照它的验收和“不做什么”。
- **审查由另开的 AI 会话做**，只读。本机装了 Codex 就用它，没有再用 Claude Code。
- **审查时也跑测试。** 同一用户的多个项目共享[本机验证名额](docs/guide/04-adapter-guide.md#本机内存紧张时)。内存紧张时新测试排队，有必须改的就停止等待或运行。
- **改完再跑一次**，只看上次的修好没有、这次新改的有没有带来新问题。
- **不打算改的，写一句理由**，后面不再提。连续 3 轮还有必须改的，会停下来请你决定。
- **项目里不留审查文件。** 这是提 PR 前的自查，不代替合并审批。

怎么看结果、谁来审、测试从哪来，见[自查当前分支](docs/guide/14-self-review.md)。

## 开始用

把下面这段复制给你的 AI 编程工具（Claude Code、Codex、Cursor 都行）：

```
请帮我装好 BuildBeat（https://github.com/HaiYangBG1/BuildBeat），再用它审一遍我现在的改动：

1. 检查本机有没有 Node 20 以上和 Git，缺了就告诉我怎么装。
2. 安装或升级：
   npm view @haiyangbg/buildbeat@latest version
   npm install --global @haiyangbg/buildbeat@latest
   buildbeat --version
   如果本机装的是 6 以前的版本，并且还有没跑完的工作，先用旧版跑完或取消，再升级。
3. 读一遍 npm 包里的 SKILL.md（在 $(npm root -g)/@haiyangbg/buildbeat/ 下），照“自查当前分支”那一节审当前分支。审查用本机装的 Codex 或 Claude Code，都没有就告诉我。
4. 用大白话告诉我：必须改的有哪几条，平常怎么会碰到。
```

<details>
<summary>用 Claude Code？也可以装插件</summary>

```text
/plugin marketplace add HaiYangBG1/BuildBeat
/plugin install buildbeat@buildbeat-plugins
/buildbeat:buildbeat
```

</details>

手动安装和配置见[快速开始](docs/guide/01-quickstart.md)。

## 要留送审凭证时

有的项目要求每个 PR 带着能核验的审查记录，或者不用 PR、要在本地批准。这时对一个提交走完整流程，记录跟着代码进 Git，CI 能离线核对。

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-zh-dark-narrow.png">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-zh-light-narrow.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-zh-dark.png">
  <img src="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-zh-light.png" width="100%" alt="work.md 之后会话写代码并提交，然后验证、审查；审查有问题，会话改好，用新提交再送审；最后停下等你拍板，批准绑定这个提交；work.md、决定、审查问题和每轮审查的记录留在 Git 里">
</picture>

用 GitHub 或 GitLab 的 PR 合并的项目，配置 `approval: pr` 后分四步（哪些改动要送审，由项目自己的规则决定）：

| 步骤 | 动作 |
| --- | --- |
| **1. 写一页 `work.md` 并接受** | 在 `delivery/work/<ID>/work.md` 写清 Issue 链接（`- ref:`）、目标、改动范围、技术决定、简明计划、验收（含机器命令与人工确认项）和停止条件；提交后 `buildbeat accept`。 |
| **2. 写代码并送审** | 会话写代码提交（末尾附 `Work: <ID>`），运行 `buildbeat review --repo . --work <ID>` 跑项目验证与只读 AI 审查。 |
| **3. 修复或裁决阻断项** | 审出 P0/P1 时在新提交修复再送审，或用 `buildbeat decide --action accept\|dismiss` 记录人的裁决。无阻断时自动压实 `run-record.json`。 |
| **4. 就绪检查与开 PR** | 提交 `delivery/work/<ID>/` 记录，推前跑 `buildbeat check --repo . --work <ID> --ready`；按需用 `status --pr-body` 生成摘要，经授权后推分支开 PR。**无需写 `result.md` 或关窗。** |

<details>
<summary>查看 PR 模式就绪状态（<code>buildbeat status</code> 示例输出）</summary>

```text
$ buildbeat status --repo . --work WORK-CSV-EXPORT
WORK-CSV-EXPORT  MERGE_READY
  [P1 0b5e258117cb5602] (not raised again) csv: quote fields that contain commas
  work.md ✓ · runs 2
  cost: review rounds 2 · findings 1
  latest RUN-CSV-EXPORT-02 SUCCEEDED candidate f3db37d (approval on PR) @ 2026-12-21T08:00:00.000Z — verified and reviewed with no blocking finding (approval deferred to PR)
  next: reviewed f3db37d (approval on PR) is not on main; open or merge the pull request
```

</details>

不用 PR 的项目用默认的 `approval: local`，审完停在本地等人批准。其他已有的命令：

- 配合 Issue 和 PR、可选的 Actions 校验：见[配合 GitHub Issue 与 Pull Request](docs/guide/13-github-pr.md)。
- 本地批准/拒绝、关窗（`result.md` + `decide --action close`）、上线回读（`buildbeat release`）与读者测试（`buildbeat reader`）：见[决定与证据](docs/guide/07-approval-guide.md)。
- 跨会话接续与代码行查工作（`buildbeat history --path`）：见[接续](docs/guide/11-session-handoff.md)。
- 不装 Node 或运行时、仅用 Skill 和项目文件：见[只用 Skill 和项目文件](docs/guide/12-without-runtime.md)。
- 离线边界、无推送/无合并路径说明：见[安全边界](docs/guide/09-security-boundaries.md)。

## 项目里的文件

自查不需要这些，它只在本机的 `.buildbeat/` 里记东西。要留送审凭证的项目，第一次接入时按模板放入：

```
你的项目/
├── AGENTS.md、CLAUDE.md            告诉 AI 工具：这个项目用 BuildBeat
├── .gitignore                      忽略下面两个 .buildbeat/ 本地目录
├── delivery/                       跟着 Git 走
│   ├── run-config.yaml             这个项目里一个提交怎么测、让谁审、approval 模式
│   ├── envelope/
│   │   ├── worker.sh               把审查用的 AI 工具包成 BuildBeat 能调用的一步
│   │   └── prompts/                审查提示词
│   └── work/
│       └── WORK-X/                 一次送审工作一个文件夹
│           ├── work.md             精简范围、技术决定、验收命令与停止条件
│           ├── run-config.yaml     可选：覆盖项目配置或限定 allowedPaths
│           ├── decisions.jsonl     接受、批准等决定记录
│           ├── review-findings.jsonl  审查挑出的问题和人的裁决
│           ├── runs/RUN-X-01/
│           │   └── run-record.json 这一轮审查的结果、证据与成本（供 CI 核验）
│           └── (可选/仅本地模式) result.md、releases.jsonl、reader-tests.jsonl
└── .buildbeat/
    ├── runtime/                    只在本机：每轮审查的台账、日志、截图
    └── worktrees/                  只在本机：送审时的临时检出，审完就删
```

- `delivery/` 进 Git（截图、压缩包与日志通过 `.gitignore` 留在本机）；工作文件夹只放记录和确需附带的少量文件。
- `.buildbeat/runtime/`、`.buildbeat/worktrees/` 只在本机，不进 Git；未结束的审查轮次换机器后重新送审即可。

参与维护看[贡献指南](CONTRIBUTING.md)，代码以 [MIT 许可证](LICENSE)开源。

> **名字的由来**：每一步是一个音符，Agent 按节拍把它们演奏出来；验过、审过的乐谱留在 Git 里，随时可核验。
