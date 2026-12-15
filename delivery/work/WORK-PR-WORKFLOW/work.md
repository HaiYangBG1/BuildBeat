# Optional pull-request workflow mode (default stays local)

## Goal

Keep BuildBeat's default pure-local Git workflow unchanged for users who do not use a hosted PR platform, while adding an opt-in pull-request workflow (`approval: pr`), PR-aware readiness checks (`check --ready --base/--reviewed/--allow-no-work`), a pure-local PR body generator (`status --work <ID> --pr-body`), normalized issue/PR `--ref` lookup, and an optional GitHub Issue/PR guide and Actions template. BuildBeat's runtime stays offline with zero network, push, merge, or platform API paths.

## Why now

Owner direction (2026-12-15): projects that use GitHub Issues and pull requests hit four frictions with BuildBeat's local-only defaults: duplicating Issue content into `work.md`, duplicating local `decide --action approve` alongside GitHub PR approvals, needing a second PR on protected branches to close out a work, and wiring `check --ready` in CI without knowing each work ID up front. Because BuildBeat is an open-source tool not limited to GitHub, local mode must remain the zero-config default, while PR/GitHub collaboration is opt-in — with the runtime emitting pure-local evidence and the AI session (guided by an optional guide) running `gh` or any host CLI after human authorization.

## Facts checked (2026-12-15, on `ca6c5d4`)

- Confirmed: `src/cli/review-config.js:19-28` defines `PROJECT_KEYS` (`workers`, `envelope`, `requires`, `redact`, `release`, `requireScreenshot`, `maxReviewSeverity`) and `WORK_KEYS` (`...PROJECT_KEYS`, `allowedPaths`, `base`); unknown keys fail closed.
- Confirmed: `src/runtime/orchestrator.js:700-761` always ends a passing `review` in `WAITING_HUMAN` (`HUMAN_REQUESTED`, `final-decision`); `src/runtime/run-record.js:16-76` writes `run-record.json` only on terminal runs and does not currently store `planDigest`.
- Confirmed: `src/runtime/ready.js:97-189` checks committed `decisions.jsonl` (`enter-wait-merge` approval) and `run-record.json`, and `src/cli/run.js:813-825` requires `--work <WORK-ID>` with `--ready`.
- Confirmed: `src/runtime/release.js:231-316` (`closeWork`) already validates `result.md` and `promotions` against the current branch once no run is `RUNNING` or `WAITING_HUMAN`, and `src/runtime/ready.js:166` allows commits after the candidate that touch only `delivery/work/<ID>/`.
- Confirmed: `src/runtime/threads.js:140-144` (`worksWithRef`) matches `- ref:` lines by exact case-insensitive string equality only.
- Confirmed: `docs/guide/09-security-boundaries.md:16` guarantees the runtime has no `merge`, `push`, `deploy`, or `publish` execution path.

## Scope

In:
- `src/cli/review-config.js`, `src/runtime/run-record.js`, `src/runtime/orchestrator.js`, `src/runtime/decisions.js`, `src/runtime/hints.js`, `src/runtime/overview.js`: optional `approval: local | pr` (default `local`). In `pr` mode, a review whose `mergeChecks` pass completes `RUN_TERMINAL` (`SUCCEEDED`) with `approvals: []` and compacts `run-record.json` (with additive `planDigest` and `deliveryChecks.approval: "pr"`); a review with blocking findings still stops at `WAITING_HUMAN`, and dismissing all remaining blocking findings settles that run cleanly for the PR without writing a fake local approval.
- `src/runtime/ready.js` & `src/cli/run.js`: support PR-mode / `--reviewed` readiness verification directly from committed `run-record.json`, `decisions.jsonl` (`accept-work`), and `review-findings.jsonl` (fail-closed, verifying `verify`, screenshots, findings, `work.md` digest, and no post-candidate code edits); support `--base <ref>` to discover works changed between `<base>` and `<head>` (reading trusted `approval` mode from `--base` when given) and `--allow-no-work` for selective-adoption repos.
- `src/runtime/pr-body.js` & `src/cli/run.js`: pure-local `buildbeat status --repo <path> --work <ID> --pr-body` rendering structured Markdown (goal, refs, verification/review evidence, finding rulings, close-out summary, human checks) pipeable to `gh pr create --body-file -` or any Git host.
- `src/runtime/threads.js`: normalize common issue/PR/MR ref forms (URL, `owner/repo#N`, `owner/repo!N`, `#N`, `!N`) in `worksWithRef` while preserving exact case-insensitive matching and preventing cross-repo false matches.
- Optional templates & bilingual docs: `docs/guide/13-github-pr.md`, `docs/guide/13-github-pr.en.md`, `templates/ci/github-buildbeat-ready.yml`, `templates/run-config.example.yaml` (commented optional `approval: pr`), and aligned updates to `SKILL.md`, `README.md`, `README.en.md`, `docs/guide/README*.md`, `01-quickstart*.md`, `02-workflow-guide*.md`, `07-approval-guide*.md`, `docs/CAPABILITY-MATRIX.md`, `CHANGELOG.md`, `tests/check_docs.py`, `tests/support/package-files.txt`, and unit/CLI tests.

Out:
- No `gh` / GitHub API / `git push` / `git merge` calls inside the BuildBeat runtime.
- No changes to the frozen `docs/SPEC-0001-events-v1.md` envelope or existing `approval: local` behavior.
- Existing open bug issues `#171`, `#172`, `#173` stay on their own separate issues/PRs.

## Decisions before starting

Accepting this `work.md` takes every recommendation (confirmed by owner on 2026-12-15).

| # | Question | Recommended | Alternative and its cost |
|---|---|---|---|
| 1 | Where does `gh pr create` live? | Optional Skill guide + pure-local `status --work <ID> --pr-body`; runtime stays offline with zero push/PR calls | Put `gh pr create` in runtime CLI: breaks security boundary (`09-security-boundaries.md`), forces platform auth/wrappers into core |
| 2 | Config key for opting into PR approval | `approval: local \| pr` (default `local`) in `delivery/run-config.yaml` (and per-work override) | Separate top-level mode object: more YAML surface for one binary choice |
| 3 | PR-body CLI surface | `buildbeat status --repo <path> --work <ID> --pr-body` | New top-level command `summary` or `pr`: grows top-level command surface unnecessarily |
| 4 | CI work discovery when no work changed under `--base` | Fail closed (exit 1) by default; opt-in `--allow-no-work` exits 0 for selective-adoption repos | Exit 0 by default: silently skips checks when a mandatory-BuildBeat PR omits its work folder |

Visible names: `approval` (`local` | `pr`), `--reviewed`, `--base`, `--allow-no-work`, `--pr-body`, `docs/guide/13-github-pr.md`, `docs/guide/13-github-pr.en.md`, `templates/ci/github-buildbeat-ready.yml`.

## Acceptance

Checked by machine:
- Full repository gate passes: `npm test && npm run check:docs && npm run test:envelope && npm run test:plugin && npm run test:pack-firstrun && npm run pack:check` and `git diff --check`.
- New tests cover:
  - `approval: local` default stays unchanged; invalid `approval` values fail closed in config loading.
  - `approval: pr` review with no blocking findings settles `SUCCEEDED` with `approvals: []`, writes `run-record.json` carrying `planDigest` and `deliveryChecks.approval: "pr"`, allows pre-merge `result.md` + `decide --action close`, and passes `check --ready`.
  - `approval: pr` review with blocking findings stops at `WAITING_HUMAN`, fails `check --ready`, and settles automatically once the human dismisses the blocking findings (refusing to settle if `work.md` changed or another blocking finding remains).
  - `check --ready` with `--reviewed` / `approval: pr` re-verifies accepted `work.md`, verify `L2+`, screenshots (when required), review evidence & committed `review-findings.jsonl`, and zero post-candidate edits outside `delivery/work/<ID>/`; rejects a PR branch that sneaks `approval: pr` when `--base` is `local`.
  - `check --ready --base <ref>` auto-discovers touched works, fails closed on zero works by default, passes with `--allow-no-work`, and fails if any touched work is not ready.
  - `status --work <ID> --pr-body` renders clean Markdown with goal, refs, verification/review evidence, finding rulings, close-out, and human checks, with no local absolute paths.
  - `status --ref` matches URLs, `owner/repo#N`, `owner/repo!N`, `#N`, `!N` accurately without cross-repo collisions.

Confirmed by a person:
- Review the independent `buildbeat review` output and decide whether to approve, push, and open a PR on `HaiYangBG1/BuildBeat`.

## Implementation plan

1. Add `approval: local | pr` config validation, `planDigest` in `run-record.js`, PR-mode completion in `orchestrator.js`, dismissal-triggered settling in `decisions.js`, and PR-mode wording in `hints.js` & `overview.js`.
2. Extend `src/runtime/ready.js` and `src/cli/run.js` for PR-mode / `--reviewed` verification, `--base` auto-discovery, and `--allow-no-work`.
3. Add `src/runtime/pr-body.js` (`status --work <ID> --pr-body`) and normalized issue/PR ref matching in `src/runtime/threads.js`.
4. Add unit/CLI tests, `docs/guide/13-github-pr*.md`, `templates/ci/github-buildbeat-ready.yml`, and sync `SKILL.md`, `README*.md`, guides, `CAPABILITY-MATRIX.md`, `CHANGELOG.md`, `tests/check_docs.py`, and `tests/support/package-files.txt`.
5. Run the full verification gate and `buildbeat review --repo . --work WORK-PR-WORKFLOW`.

## Stop conditions

- Stop and ask if any frozen `SPEC-0001-events-v1.md` invariant or existing eval (`evals/`) would need a breaking change.
- Stop if independent review hits the 3-round blocking streak stop-loss.
