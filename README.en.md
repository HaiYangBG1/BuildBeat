<p align="center">
  <img src="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/hero.jpg" width="100%" alt="Five notes on a musical staff, build, verify, review, revise and decide, joined by a pulse line that ends in a stack of written sheet music">
</p>

<h1 align="center">BuildBeat</h1>

<h3 align="center">Real verification and independent read-only review for AI-written commits</h3>
<p align="center">Run your project's real tests on an isolated checkout, have another read-only AI review the diff, and leave CI-verifiable evidence in Git</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@haiyangbg/buildbeat"><img alt="npm version" src="https://img.shields.io/npm/v/@haiyangbg/buildbeat?color=d97706&amp;label=npm"></a>
  <a href="https://github.com/HaiYangBG1/BuildBeat/actions/workflows/ci.yml"><img alt="CI status" src="https://github.com/HaiYangBG1/BuildBeat/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/@haiyangbg/buildbeat"><img alt="Node version required" src="https://img.shields.io/node/v/@haiyangbg/buildbeat?color=59636e"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-e5534b"></a>
</p>

<p align="center"><a href="README.md">中文</a> · English</p>

> **Maintenance mode**: BuildBeat has narrowed its focus to commit verification and independent read-only review. Maintenance covers substantive bugs affecting review and minor prompt refinements, with no new project-management or context-management features planned. All existing local-approval, close-out, tracing, reader-test, and release-readback commands remain intact and readable.

BuildBeat is for humans and AI sessions. In projects that track requirements, decisions, and acceptance in Issues and merge approvals in Pull Requests, BuildBeat focuses on the step easiest to skip: **running real project tests on a committed change, having a separate read-only AI review it, and committing verifiable review evidence for CI or a human reviewer**. Teams without a hosted PR platform can keep using the default pure-local approval mode.

## What it solves

<table>
<tr>
<td>

### ① Separate writer from reviewer, rely on evidence

An AI coding session saying "done, all tests pass" is not evidence. After the session commits its change, BuildBeat checks that commit out in isolation, runs the project's own test commands and reads the exit status itself, then invokes another read-only AI that did not write the code. The reviewer cannot modify files, and blocking findings must be fixed in a new commit or explicitly ruled on by a human.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/evidence-en-dark-narrow.png">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/evidence-en-light-narrow.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/evidence-en-dark.png">
  <img src="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/evidence-en-light.png" width="100%" alt="The AI saying &quot;done, all tests pass&quot; doesn't count; BuildBeat checks: test results are read by BuildBeat from your project's own test commands; another read-only AI reviewed it over 2 rounds, 1 finding fixed and retested; then you decide, and who approved and when goes into decisions.jsonl">
</picture>

</td>
</tr>
</table>

<table>
<tr>
<td>

### ② Structured review loops, recorded rulings, and CI verification

When review raises P0/P1 findings, the session fixes them in a new commit and runs review again, superseding the previous round; three blocking rounds in a row stop and escalate to a human; accepted or dismissed rulings stay anchored for subsequent reviewers. With `approval: pr`, a clean review immediately writes a `run-record.json` bound to that exact commit and `work.md` digest so CI can check it offline via `buildbeat check --ready` — no duplicate local merge approval, no `result.md`, and no close-out step required.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-en-dark-narrow.png">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-en-light-narrow.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-en-dark.png">
  <img src="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-en-light.png" width="100%" alt="After work.md the session writes the code and commits, then come verify and review; when the review finds something, the session fixes it and sends the new commit; then it stops for you to decide, and the approval is bound to that commit; work.md, decisions, findings and each review's record stay in Git">
</picture>

</td>
</tr>
</table>

## Get started

Copy the text below into your AI coding tool (Claude Code, Codex, or Cursor) to install and configure it from the templates:

```
Please set up BuildBeat (https://github.com/HaiYangBG1/BuildBeat) in this project for commit verification and independent read-only review:

1. Check that this machine has Node 20 or later and Git; if anything is missing, tell me how to install it.
2. Install or upgrade the BuildBeat runtime:
   npm view @haiyangbg/buildbeat@latest version
   npm install --global @haiyangbg/buildbeat@latest
   buildbeat --version
   If a version before 6 is installed and still has unfinished work, finish or cancel it with the old version before upgrading.
3. Read SKILL.md and docs/guide/01-quickstart.en.md from the npm package (under $(npm root -g)/@haiyangbg/buildbeat/). If this project uses GitHub/GitLab pull requests, also read docs/guide/13-github-pr.en.md and set approval: pr in the config.
4. Following the quickstart, put the templates into this project and update .gitignore. You write the code; the review runs in a separate read-only session of an AI command-line tool on this machine, and you yourself are fine if you are the only one (see docs/guide/04-adapter-guide.en.md). If you cannot set one up, verify without review for now and tell me.
5. When you're done, tell me in a sentence or two that we can start, and follow SKILL.md for reviews from then on.
```

<details>
<summary>Using Claude Code? You can also install the plugin</summary>

```text
/plugin marketplace add HaiYangBG1/BuildBeat
/plugin install buildbeat@buildbeat-plugins
/buildbeat:buildbeat
```

</details>

- Manual setup steps: [Quickstart](docs/guide/01-quickstart.en.md).
- Using BuildBeat with GitHub/GitLab Issues and PRs (`approval: pr`, pure-local PR summaries, optional Actions check): [GitHub Issues & Pull Requests](docs/guide/13-github-pr.en.md).
- No Node or runtime? See [Skill and project files only](docs/guide/12-without-runtime.en.md).

## How it works in PR mode

With `approval: pr` configured, the default workflow is four steps (each project decides which changes require review; exempt edits go straight through Issues and PRs):

| Step | Action |
| --- | --- |
| **1. Write a one-page `work.md` & accept** | Put only the Issue reference (`- ref:`), scope, technical decisions, verify commands, and stop conditions in `delivery/work/<ID>/work.md`; commit it and run `buildbeat accept`. |
| **2. Code & run review** | Commit your code with a `Work: <ID>` trailer, then run `buildbeat review --repo . --work <ID>` to execute project verification and read-only AI review. |
| **3. Fix or rule on blockers** | Fix P0/P1 findings in a new commit and review again, or record human rulings with `buildbeat decide --action accept\|dismiss`. Clean reviews compact `run-record.json` automatically. |
| **4. Check readiness & open PR** | Commit `delivery/work/<ID>/`, run `buildbeat check --repo . --work <ID> --ready` before pushing, optionally pipe `status --pr-body` into your PR, and push after authorization. **No `result.md` or close-out step required.** |

<details>
<summary>Inspecting review status (example <code>buildbeat status</code> output)</summary>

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

## Local approval mode and other existing commands

Projects not using hosted pull requests can continue using the default `approval: local` workflow as well as close-out, release readback, code tracing, and reader tests (all existing commands and record formats remain supported):

- Local merge approval/rejection, close-out (`result.md` + `decide --action close`), and release readback (`buildbeat release`): [Decisions & Evidence](docs/guide/07-approval-guide.en.md).
- Session handoffs, code-to-work tracing (`buildbeat history --path`), and reader tests (`buildbeat reader`): [Session Handoffs](docs/guide/11-session-handoff.en.md).
- Offline guarantee and zero push/merge paths: [Security Boundaries](docs/guide/09-security-boundaries.en.md).

## Files in your project

On first setup, copy these files from the templates:

```
your-project/
├── AGENTS.md, CLAUDE.md            tell AI tools this project uses BuildBeat
├── .gitignore                      ignore the two local .buildbeat/ folders below
├── delivery/                       travels with Git
│   ├── run-config.yaml             how a commit is tested, who reviews it, and approval mode
│   ├── envelope/
│   │   ├── worker.sh               wraps the reviewing AI tool as a step BuildBeat can call
│   │   └── prompts/                review prompt
│   └── work/
│       └── WORK-X/                 one folder per reviewed work
│           ├── work.md             concise scope, decisions, verification commands, stop conditions
│           ├── run-config.yaml     optional: per-work overrides or allowedPaths
│           ├── decisions.jsonl     accept, approve, and other recorded decisions
│           ├── review-findings.jsonl  findings raised by review and human rulings
│           ├── runs/RUN-X-01/
│           │   └── run-record.json this review's outcome, evidence, and cost (CI-verifiable)
│           └── (optional / local mode) result.md, releases.jsonl, reader-tests.jsonl
└── .buildbeat/
    ├── runtime/                    this machine only: each review's ledger, logs, screenshots
    └── worktrees/                  this machine only: the temporary checkout of a review, removed afterwards
```

- `delivery/` goes into Git (screenshots, archives, and logs stay local via `.gitignore`); keep the work folder to records and the few files the work actually needs.
- `.buildbeat/runtime/` and `.buildbeat/worktrees/` stay on this machine and out of Git; an unfinished review round can be re-run on another machine.

To contribute or maintain, see [Contributing](CONTRIBUTING.md); the code is open source under the [MIT license](LICENSE).

> **Why the name**: every step is a note, and the agent plays them beat by beat; the verified, reviewed score stays in Git, ready to check at any time.
