<p align="center">
  <img src="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/hero.jpg" width="100%" alt="五线谱上依次排着实现、验证、审查、修改、拍板五个音符，一条脉搏线把它们连起来，末端收进一叠写满音符的乐谱">
</p>

<h1 align="center">BuildBeat</h1>

<h3 align="center">给 AI 写的提交跑真实验证和独立只读审查</h3>
<p align="center">在隔离检出里跑项目真实测试，请另一个没参与写的只读 AI 审查，留下 CI 或人能核验的送审凭证</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@haiyangbg/buildbeat"><img alt="npm 版本" src="https://img.shields.io/npm/v/@haiyangbg/buildbeat?color=d97706&amp;label=npm"></a>
  <a href="https://github.com/HaiYangBG1/BuildBeat/actions/workflows/ci.yml"><img alt="CI 状态" src="https://github.com/HaiYangBG1/BuildBeat/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/@haiyangbg/buildbeat"><img alt="Node 版本要求" src="https://img.shields.io/node/v/@haiyangbg/buildbeat?color=59636e"></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-e5534b"></a>
</p>

<p align="center">中文 · <a href="README.en.md">English</a></p>

> **维护模式**：BuildBeat 已收敛为专注提交验证与独立只读审查的工具，目前仅修复影响审查的实质问题与小幅提示词调整，不再新增项目管理或上下文管理特性。已有的本地审批、关窗、溯源、读者测试与上线回读命令继续保留可用。

BuildBeat 面向人和 AI 会话。在已采用 Issue 和 Pull Request 协作的项目里，Issue 管需求、决定与验收，PR 管代码变更与合并审批，BuildBeat 专注做其中最容易被跳过的一步：**对提交跑项目真实测试、让没参与写的只读 AI 独立审查，并把可核验的送审凭证提交进 Git 供 CI 或人核对**。不使用托管 PR 平台时，也可继续使用纯本地审批模式。

## 解决什么问题

<table>
<tr>
<td>

### ① 写的不审，结果看证据

写代码的会话自己说「改好了，测试都过了」不算证据。AI 提交改动后，BuildBeat 在该提交的独立临时检出里跑项目自己的测试命令并自己读结果，再调用另一个没参与写的只读 AI 审查；审查者不能改文件，阻断项必须在新提交里修好或由人显式裁决。

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/evidence-zh-dark-narrow.png">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/evidence-zh-light-narrow.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/evidence-zh-dark.png">
  <img src="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/evidence-zh-light.png" width="100%" alt="AI 说“改好了，测试都过了”不算数；BuildBeat 去核对：测试结果由 BuildBeat 自己读，跑的是项目自己的测试命令；另一个只读的 AI 审查了 2 轮，1 个问题已修并重新测过；最后你拍板，批准人和时间记进 decisions.jsonl">
</picture>

</td>
</tr>
</table>

<table>
<tr>
<td>

### ② 审查迭代、裁决留痕与 CI 核验

审查发现 P0/P1 时，会话在新提交里修复再送审，旧轮自动作废；连续 3 轮阻断会主动停下请人拍板；人驳回或接受的意见会作为锚点带给下一轮审查。启用 `approval: pr` 后，无阻断审查直接产出绑定具体提交与 `work.md` 摘要的 `run-record.json`，CI 可通过 `buildbeat check --ready` 离线核验，无需在本地重复审批、也不要求写结果文档或关窗。

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-zh-dark-narrow.png">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-zh-light-narrow.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-zh-dark.png">
  <img src="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-zh-light.png" width="100%" alt="work.md 之后会话写代码并提交，然后验证、审查；审查有问题，会话改好，用新提交再送审；最后停下等你拍板，批准绑定这个提交；work.md、决定、审查问题和每轮审查的记录留在 Git 里">
</picture>

</td>
</tr>
</table>

## 开始用

把下面这段复制给你的 AI 编程工具（Claude Code、Codex、Cursor 都行），它会按模板装好、配好：

```
请帮我在这个项目里配置 BuildBeat（https://github.com/HaiYangBG1/BuildBeat）用于提交验证与独立只读审查：

1. 检查本机有没有 Node 20 以上和 Git，缺了就告诉我怎么装。
2. 安装或升级 BuildBeat 运行时：
   npm view @haiyangbg/buildbeat@latest version
   npm install --global @haiyangbg/buildbeat@latest
   buildbeat --version
   如果本机装的是 6 以前的版本，并且还有没跑完的工作，先用旧版跑完或取消，再升级。
3. 读一遍 npm 包里的 SKILL.md 和 docs/guide/01-quickstart.md（在 $(npm root -g)/@haiyangbg/buildbeat/ 下），如果本项目用 GitHub/GitLab PR 协作，再读 docs/guide/13-github-pr.md 并在配置里加上 approval: pr。
4. 按快速开始把模板放进这个项目、补好 .gitignore。代码由你来写；审查用本机已有的 AI 命令行工具另开一个只读会话，只有你自己这一个也行（写法见 docs/guide/04-adapter-guide.md）。配不出来就先不配审查、只跑验证，并告诉我。
5. 弄好后用一两句话告诉我可以开始了。之后按 SKILL.md 的流程送审。
```

<details>
<summary>用 Claude Code？也可以装插件</summary>

```text
/plugin marketplace add HaiYangBG1/BuildBeat
/plugin install buildbeat@buildbeat-plugins
/buildbeat:buildbeat
```

</details>

- 手动配置步骤见[快速开始](docs/guide/01-quickstart.md)。
- 配合 GitHub/GitLab Issue 与 PR（`approval: pr`、纯本地 PR 摘要与可选 Actions 校验）见[配合 GitHub Issue 与 Pull Request](docs/guide/13-github-pr.md)。
- 不装 Node 或运行时、仅用 Skill 和项目文件见[只用 Skill 和项目文件](docs/guide/12-without-runtime.md)。

## PR 模式下怎么用

配置 `approval: pr` 后，默认只需四步（哪些改动需要送审由项目自己的规则决定，免审改动直接走 Issue 和 PR）：

| 步骤 | 动作 |
| --- | --- |
| **1. 写一页 `work.md` 并接受** | 在 `delivery/work/<ID>/work.md` 只写 Issue 链接（`- ref:`）、改动范围、技术决定、验收命令和停止条件；提交后 `buildbeat accept`。 |
| **2. 写代码并送审** | 会话写代码提交（末尾附 `Work: <ID>`），运行 `buildbeat review --repo . --work <ID>` 跑项目验证与只读 AI 审查。 |
| **3. 修复或裁决阻断项** | 审出 P0/P1 时在新提交修复再送审，或用 `buildbeat decide --action accept\|dismiss` 记录人的裁决。无阻断时自动压实 `run-record.json`。 |
| **4. 就绪检查与开 PR** | 提交 `delivery/work/<ID>/` 记录，推前跑 `buildbeat check --repo . --work <ID> --ready`；按需用 `status --pr-body` 生成摘要，经授权后推分支开 PR。**无需写 `result.md` 或关窗。** |

<details>
<summary>查看单次送审状态（<code>buildbeat status</code> 示例输出）</summary>

```text
$ buildbeat status --repo . --work WORK-CSV-EXPORT
WORK-CSV-EXPORT  MERGE_DECISION
  [P1 0b5e258117cb5602] (open) csv: quote fields that contain commas
  work.md ✓ · runs 2 · unadjudicated P0/P1 findings 1
  cost: review rounds 2 · findings 1
  latest RUN-CSV-EXPORT-02 WAITING_HUMAN candidate f3db37d waiting enter-wait-merge
work WORK-CSV-EXPORT:
  RUN-CSV-EXPORT-02 [final-decision] enter-wait-merge — waiting 33s
    candidate: f3db37deac08fd6f00a4891af8067c92436bd9ea
    reason: verified and reviewed with no blocking finding; the decision on this commit is the person's
    next: buildbeat decide --repo . --work WORK-CSV-EXPORT --action approve --candidate f3db37d… --by <you>
    next: buildbeat decide --repo . --work WORK-CSV-EXPORT --action reject --reason <why> --by <you>
```

</details>

## 本地审批模式与其他已有命令

不依赖托管 PR 平台的项目仍可使用默认 `approval: local` 模式，以及已有的关窗收口、上线回读、代码溯源和读者测试能力（命令与记录格式均保持兼容）：

- 本地批准/拒绝、关窗（`result.md` + `decide --action close`）与上线回读（`buildbeat release`）：见[决定与证据](docs/guide/07-approval-guide.md)。
- 跨会话接续、代码行查工作（`buildbeat history --path`）与读者测试（`buildbeat reader`）：见[接续](docs/guide/11-session-handoff.md)。
- 离线边界、无推送/无合并路径说明：见[安全边界](docs/guide/09-security-boundaries.md)。

## 项目里的文件

第一次接入时，按模板放入以下文件：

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
