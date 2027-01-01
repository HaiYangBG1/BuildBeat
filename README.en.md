<p align="center">
  <img src="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/hero.jpg" width="100%" alt="Five notes on a musical staff, build, verify, review, revise and decide, joined by a pulse line that ends in a stack of written sheet music">
</p>

<h1 align="center">BuildBeat</h1>

<h3 align="center">After changing code, have another AI review it first</h3>
<p align="center">An AI that did not write the change reviews it read-only while your project's own tests run; in a few minutes you know what has to be fixed</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@haiyangbg/buildbeat"><img alt="npm version" src="https://img.shields.io/npm/v/@haiyangbg/buildbeat?color=d97706&amp;label=npm"></a>
  <a href="https://github.com/HaiYangBG1/BuildBeat/actions/workflows/ci.yml"><img alt="CI status" src="https://github.com/HaiYangBG1/BuildBeat/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/@haiyangbg/buildbeat"><img alt="Node version required" src="https://img.shields.io/node/v/@haiyangbg/buildbeat?color=59636e"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-e5534b"></a>
</p>

<p align="center"><a href="README.md">中文</a> · English</p>

BuildBeat is for humans and AI sessions: **it has an AI that did not write the change review it, and runs the project's own tests at the same time**. The session that wrote the code saying "done, all tests pass" does not count.

Requirements, decisions and progress belong in Issues and pull requests. The commands earlier versions had for managing a project and its context still work; they get no new features.

## Review a change

After changing code in a project, tell your AI "review this", or run one command yourself. No configuration, and nothing has to be committed first:

```
$ buildbeat review --issue issue.md --test "npm test"
reviewing 2 file(s) (+16 -8) since main 6949d58, 2 not committed
round 1: codex
requirement: issue.md

must fix: 1 (reviewed in 28s)
1. src/export.js:26  The last row totals the entire ledger, including entries excluded by category or date filters.
   when: Exporting only transport from the sample ledger shows one entry worth 12.00 but a total of 2547.50. A date range with no matching entries also shows 2547.50 instead of 0.00.
   fix:  Save the filtered entries before formatting them as CSV rows and pass those same entries to total().
minor: 1
- tests/export.test.js:37  The filtered export tests never check the total, and the empty date range test was removed. Assert the final amount for category, date and zero-match exports.
tests: passed in 2s (npm test)

next: fix them and run buildbeat review; it looks only at what changed. To leave one as it is: buildbeat review --dismiss <number> --reason "<why>"
```

- **It reviews what the current branch changes against the mainline**, uncommitted changes included. Given an Issue, it checks the change against its acceptance criteria and what it leaves out.
- **An AI session of its own reviews, read-only.** Codex if it is installed on this machine, otherwise Claude Code.
- **Tests run alongside review.** Projects share [verification slots](docs/guide/04-adapter-guide.en.md#when-memory-is-tight) on this machine. New tests wait under memory pressure. A blocking finding stops queued or running tests.
- **After fixing, run it again.** It looks only at whether the last findings are fixed and whether what changed since brought anything new.
- **What you will not fix, give one line of reason for**, and it is not brought up again. After 3 rounds in a row with something to fix, it stops and asks you to decide.
- **It leaves no review files in the project.** This is a self check before the pull request, not a replacement for approving the merge.

How to read the result, who reviews and where the tests come from: [Review the current branch yourself](docs/guide/14-self-review.en.md).

## Get started

Copy the text below into your AI coding tool (Claude Code, Codex, or Cursor):

```
Please install BuildBeat (https://github.com/HaiYangBG1/BuildBeat) and use it to review the change I have now:

1. Check that this machine has Node 20 or later and Git; if anything is missing, tell me how to install it.
2. Install or upgrade:
   npm view @haiyangbg/buildbeat@latest version
   npm install --global @haiyangbg/buildbeat@latest
   buildbeat --version
   If a version before 6 is installed and still has unfinished work, finish or cancel it with the old version before upgrading.
3. Read SKILL.md from the npm package (under $(npm root -g)/@haiyangbg/buildbeat/) and review the current branch as its self-review section says. The review uses the Codex or Claude Code on this machine; if there is neither, tell me.
4. Tell me in plain words what has to be fixed, and how ordinary use would run into it.
```

<details>
<summary>Using Claude Code? You can also install the plugin</summary>

```text
/plugin marketplace add HaiYangBG1/BuildBeat
/plugin install buildbeat@buildbeat-plugins
/buildbeat:buildbeat
```

</details>

To install and configure it by hand, see [Quickstart](docs/guide/01-quickstart.en.md).

## When review evidence is needed

Some projects ask every pull request to carry a review record that can be verified, or use no pull requests and approve locally. Then a commit goes through the full flow, its records go into Git with the code, and CI can check them offline.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-en-dark-narrow.png">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-en-light-narrow.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-en-dark.png">
  <img src="https://raw.githubusercontent.com/HaiYangBG1/BuildBeat/main/docs/assets/readme/loop-en-light.png" width="100%" alt="After work.md the session writes the code and commits, then come verify and review; when the review finds something, the session fixes it and sends the new commit; then it stops for you to decide, and the approval is bound to that commit; work.md, decisions, findings and each review's record stay in Git">
</picture>

Projects that merge through GitHub or GitLab pull requests set `approval: pr` and take four steps (each project decides which changes need this):

| Step | Action |
| --- | --- |
| **1. Write a one-page `work.md` & accept** | Put the Issue reference (`- ref:`), goal, scope, technical decisions, brief plan, acceptance (machine commands and human checks), and stop conditions in `delivery/work/<ID>/work.md`; commit it and run `buildbeat accept`. |
| **2. Code & run review** | Commit your code with a `Work: <ID>` trailer, then run `buildbeat review --repo . --work <ID>` to execute project verification and read-only AI review. |
| **3. Fix or rule on blockers** | Fix P0/P1 findings in a new commit and review again, or record human rulings with `buildbeat decide --action accept\|dismiss`. Clean reviews compact `run-record.json` automatically. |
| **4. Check readiness & open PR** | Commit `delivery/work/<ID>/`, run `buildbeat check --repo . --work <ID> --ready` before pushing, optionally pipe `status --pr-body` into your PR, and push after authorization. **No `result.md` or close-out step required.** |

<details>
<summary>Inspecting PR-mode readiness (example <code>buildbeat status</code> output)</summary>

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

Projects without pull requests use the default `approval: local`, where a review stops for a person to approve locally. The other existing commands:

- Working with Issues and pull requests, and the optional Actions check: [GitHub Issues & Pull Requests](docs/guide/13-github-pr.en.md).
- Local merge approval/rejection, close-out (`result.md` + `decide --action close`), release readback (`buildbeat release`), and reader tests (`buildbeat reader`): [Decisions & Evidence](docs/guide/07-approval-guide.en.md).
- Session handoffs and code-to-work tracing (`buildbeat history --path`): [Session Handoffs](docs/guide/11-session-handoff.en.md).
- Without Node or the runtime, only the Skill and project files: [Skill and project files only](docs/guide/12-without-runtime.en.md).
- Offline guarantee and zero push/merge paths: [Security Boundaries](docs/guide/09-security-boundaries.en.md).

## Files in your project

A self review needs none of these; it only keeps its notes in this machine's `.buildbeat/`. A project that needs review evidence copies these from the templates on first setup:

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
