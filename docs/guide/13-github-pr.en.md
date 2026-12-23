# Using BuildBeat with GitHub Issues and Pull Requests (optional)

[简体中文](13-github-pr.md)

By default, BuildBeat is a pure-local Git workflow (`approval: local`) with no dependency on GitHub or any pull-request platform.

If your team tracks work in GitHub Issues and reviews merges in Pull Requests (or GitLab / Gitea / other merge-request hosts), you can opt into **pull-request mode**: Issues hold the requirements, Pull Requests hold the server-side merge approval, and BuildBeat focuses on **real local verification, independent read-only review, and CI-verifiable commit records**.

The BuildBeat runtime itself stays offline and has no `push` or `merge` execution paths, with one exception: a [self review](14-self-review.en.md) that is given an issue, or finds its number in the branch name, reads it with your own `gh issue view` (see [Security boundaries](09-security-boundaries.en.md)). Pushing branches and opening pull requests stay human-authorized actions run by you or your AI session through your host CLI (such as `gh` or `glab`).

## 1. Opt into pull-request approval in project config

Add `approval: pr` to `delivery/run-config.yaml` (omitted or `local` keeps the default local approval flow):

```yaml
approval: pr
```

What changes in `pr` mode:

- **Clean reviews compact their record immediately**: when `buildbeat review --repo . --work <ID>` passes verification and independent review with no undismissed blocking finding, the run finishes `SUCCEEDED` with `approvals: []` and writes `delivery/work/<ID>/runs/<RUN>/run-record.json` so CI can verify it — without recording a fake local merge approval.
- **Blocking findings still stop for a person**: any undismissed P0/P1 (or finding above `maxReviewSeverity`) leaves the run in `WAITING_HUMAN`. Fix in a new commit and run it again, or dismiss the blocking findings with `buildbeat decide --action dismiss`; once every blocking finding is dismissed, the waiting run settles cleanly for the PR if its verification had passed; if the verification was stopped, run `review` on the same commit again: only the verification runs, and passing it settles the commit.
- **No `result.md` or close-out required by default**: when Issues and PRs hold requirements, outcomes, and status, `check --ready` does not require `result.md` or `decide --action close`. Works that explicitly declare `release:` must still close only after release and a passing readback; works without `release:` that a project still chooses to close may write `result.md` and close on the PR branch (`check --ready` continues to allow post-candidate commits touching only `delivery/work/<ID>/`).

## 2. Keep `work.md` lean alongside an Issue

When the Issue already holds the requirement and acceptance checklist, do not duplicate it verbatim into `work.md`. Keep only the execution context AI sessions lose across switches:

- **Why now**: link the Issue with `- ref: <Issue URL>` or `- ref: owner/repo#N` (`buildbeat status --repo . --ref '#N'` matches full URLs, `owner/repo#N`, and `#N`; quote `#` in the shell so it is not read as a comment).
- **Facts checked**: date, commit hash, and `path:start-end` code pointers so stale facts are caught on handoff.
- **Scope & decisions before starting**: `In` / `Out`, visible names, and technical trade-offs.
- **Acceptance & stop conditions**: machine checks and items that require human confirmation.

Small routine edits (such as copy fixes) can go straight through an Issue and PR without a `delivery/work/` folder; keep BuildBeat for changes that benefit from independent review, scope bounds, or cross-session handoff.

## 3. Opening a pull request with `gh`

In PR mode, an AI session follows this sequence (asking for your authorization before pushing or opening the PR):

```bash
# 1. Verify and review the committed change on your branch (after committing and accepting work.md)
buildbeat review --repo . --work WORK-X

# 2. If blocking findings appear, fix in a new commit and review again, or record a human ruling:
# buildbeat decide --repo . --work WORK-X --action dismiss --fingerprint <fp> --as human --by <you> --note "<reason>"

# 3. After committing delivery/work/WORK-X/, check readiness before pushing (no result.md or close-out needed)
buildbeat check --repo . --work WORK-X --ready

# 4. Generate a pure-local Markdown PR summary and pipe it to gh after authorization
buildbeat status --repo . --work WORK-X --pr-body | gh pr create --title "<PR title>" --body-file -
```

`buildbeat status --repo . --work WORK-X --pr-body` reads local Git and BuildBeat records only and outputs the goal, references, verification and review evidence, finding rulings, close-out write-backs, and human confirmation items. It does not call `gh`, and works equally with GitLab (`glab mr create`) or pasting into any Git host.

## 4. Verifying review evidence in GitHub Actions (optional)

Copy [`templates/ci/github-buildbeat-ready.yml`](../../templates/ci/github-buildbeat-ready.yml) to `.github/workflows/buildbeat-ready.yml` to run `buildbeat check --ready` on pull requests:

- **Auto-discover works in the PR**: `buildbeat check --repo . --ready --base <base-sha> --head <head-sha>` inspects every `delivery/work/<ID>/work.md` changed by the PR.
- **Trusted approval mode**: when `--base` is passed, BuildBeat reads the project's `approval` setting from `--base` (mainline), so a PR branch cannot silently weaken `local` to `pr`.
- **Selective adoption**: by default, a PR that touches no work folder fails closed. Add `--allow-no-work` if your repository only uses BuildBeat on selected PRs: ordinary PRs pass while any PR carrying a work folder is still verified strictly.
- **Explicit review-only check**: pass `--reviewed` if CI explicitly checks review records without relying on the mainline config file.
