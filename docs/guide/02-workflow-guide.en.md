# A review round and configuration

[简体中文](02-workflow-guide.md)

The session writes the code and commits it. The runtime does one thing: `buildbeat review --repo . --work <ID> [--commit <sha>]` sends that commit for verification and review.

What a round does is fixed and cannot be configured:

1. Verification and review run at the same time, each in a temporary checkout of this commit of its own: the project's verification command, and the read-only reviewer looking at this work's changes from its starting point to this commit. An undecided P0 or P1 stops the verification at once, since the code is about to change; a failed verification does not stop the review, so both sets of problems arrive together. A project that needs screenshots (`requireScreenshot`) still verifies first and reviews after, because the reviewer looks at them.
2. Without a configured reviewer only the verification runs: the round records the verify-only flow (`verify-only`) and everything shows "verified, not reviewed".
3. Delete the checkout and stop for the human decision (under `approval: pr`, a commit that passes every check compacts its record and ends `SUCCEEDED` for the pull request).

The runtime does not write code, retry or repair. A round ends in one of three ways (with clean PR-mode runs finishing `SUCCEEDED` directly):

- `FAILED`: the verification failed, the commit changed a directory outside `allowedPaths`, or after the verification the checkout was not clean or HEAD had moved. This is a problem with the commit; fix it and send again.
- `CANCELLED`: a timeout, tests that hang, a crash, exit 75, a reviewer that handed in no report or an unreadable one, or a reviewer that changed files. This is a problem with a tool, not a verdict on the commit; send again when the environment is back.
- Waiting for the human decision (or PR-ready): verification passed and the review is done (or, with no reviewer configured, only verified). While a P0 or P1 finding is undecided, local approval is refused and `approval: pr` also stops in `WAITING_HUMAN`; under `approval: pr` with every check passing, the run finishes `SUCCEEDED` (`approvals: []`) and writes `run-record.json` for the PR.

When the verification fails, `review` prints the lines of the log that name what failed and the end of the log. When two verifications of the same code (nothing but the work's own records in between) disagree, it prints `verify is not steady`: the tests or the machine changed the outcome, not the code.

When the verification was stopped, failed, or found the environment not ready, and the review was finished with nothing left that blocks, sending the same commit again runs only the verification; the review stands. That is the way on after every P0 and P1 was dismissed, or when the failure had nothing to do with the change.

`review` also names the findings that hold nothing (`not blocking`): while the code has to change anyway, fix the ones worth it in the same commit; once the commit passed, it only says how many stay open, for the pull request, because changing the code for them takes a whole round again. What holds a merge stays the same.

When the previous round had passed with only such findings left, and the code was changed, sent and passed again, twice in a row and still with findings left, `review` prints a `stop:` line too and lists them. Do not change it again yet; have the user decide whether to go on or leave them for the pull request. A round with a P0 or P1, a failed verification or a commit a person rejected starts the count again. Merging the mainline, committing only review records, sending the same commit again and rounds where a tool broke do not count. This is a prompt as well, not a gate.

Fix in a new commit and send it for review; an earlier round of the same work that is still waiting for a decision is recorded as `SUPERSEDED` automatically. A round whose review process was killed is recorded as `CANCELLED` by the next review. One repository runs one review round at a time.

When review after review of a work finds a P0 or P1, `review` prints a `stop:` line every third one in a row together with the remaining blocking findings and any repeated structured anchors, and `status` shows `blocking streak: <n> reviews in a row found blocking problems`. A round that reviewed nothing (a tool broke, or the review was stopped) neither counts nor resets it; a review with no blocking finding resets it. On `stop:`, do not fix again yet: show the user how many rounds in a row, where the findings keep coming from and whether the same place is being changed back and forth, and ask whether to narrow the work, rule on the findings, or keep fixing. It is a prompt, not a gate: the next review still runs. Findings marked `scope: "pre_existing"` are listed separately and do not block approval automatically unless a person explicitly accepts them. When a work changes more than 1,000 lines outside its work folder, `review` prints a non-blocking advisory suggesting splitting it into sequential smaller works; if the repository mainline has a `REVIEW.md`, the runtime materializes it from mainline and passes it read-only to the reviewer.

To see where the time goes, `buildbeat status --repo . --metrics [--work <ID>] [--since <date>] [--json]` gives the median and 75th percentile of each segment from the existing records: accepted to first review; first review to the last review done, with the rounds, how long verify and review took per round, how many rounds failed or were cancelled, and how many of the failed verifications passed on the same code in another round; waiting for a person's decision; approved to the first passing release readback; blocking findings per round, findings by severity, and the share of blocking findings raised from the second round on (rounds that usually review only the changes since the previous one, that is the fixes). Merge time is the project's and is not counted. Records older than this version carry no time per step, so those two segments count only the records that do.

## Configuration

A project has one `delivery/run-config.yaml`; the sample is `templates/run-config.example.yaml`:

- `workers.verifier`, `workers.reviewer`: the two commands (`command`, `args`, and optionally `timeoutMs`, `env`, `inheritEnv`, and `stallMs` for the verifier). The verifier is required; the reviewer can wait, or be the tool you already use, see [Only one AI tool, or no review yet](04-adapter-guide.en.md#only-one-ai-tool-or-no-review-yet). The optional `workers.reader` is for the [reader test](07-approval-guide.en.md); without it the reviewer's command is used. The verifier may list under `deferred` the checks the project deliberately runs elsewhere instead of at review (each with `name` and `where`); the reviewer is given the list and does not ask for them because the verify log lacks them.
- `envelope`: the directory of the review prompts, and variables.
- `requires`: commands and minimum versions that must be there before a round starts; a missing one is reported plainly at once.
- `redact`: regular expressions for masking evidence logs before they are written to disk.
- `requireScreenshot: true`: for projects with a UI, see [Evidence](06-evidence-guide.en.md).
- `maxReviewSeverity`: defaults to `P2`, meaning P0 and P1 block an approval; with `P3`, P2 blocks too. The prompt decides what counts as P1: the bundled prompt asks that a P1 say how it happens in real use, and puts problems that only appear under contrived conditions at P2, unless their consequence is P0; acceptance items marked as confirmed by a person, after the merge or after the release are not asked for at review; from the second round on, only what is still not fixed and what people run into in ordinary use is P0 or P1, and the rest is P2.
- `approval`: defaults to `local` (stops locally for `decide --action approve`). Set `pr` when merge approvals happen on GitHub/GitLab pull requests: a clean review compacts `run-record.json` directly with `approvals: []` (never recording a fake local approval), while blocking findings still stop in `WAITING_HUMAN` until fixed or dismissed. See [Using BuildBeat with GitHub Issues and Pull Requests](13-github-pr.en.md).
- `release`: the release readback command, see [Decisions and evidence](07-approval-guide.en.md).

When one work must differ from the project, write only the keys to override in `delivery/work/<ID>/run-config.yaml`. That file also takes:

- `allowedPaths`: the directories this work may change. The work's own folder is always allowed.
- `base`: an earlier commit to count this work's changes from. Without it, changes count from the commit that first added its work.md: everything after it, and any code committed along with it; editing work.md later does not move the start. It can only name a commit before that, or one already on the mainline; a later one would leave out changes of this work, and `review` refuses it.

What is already on the mainline is not this work's change: after merging the mainline into the branch, other people's changes are not out of scope, and a work whose first half is merged goes on with what is new. On a stacked branch, what the branches underneath changed before the work started does not count either; an unmerged branch merged in afterwards does, so follow a lower branch by rebasing. The mainline is the remote's default branch (`origin` when there is one), or, without a remote, the local `main` or `master`. Where the default branch was changed on the server, run `git remote set-head origin --auto` once.

The two config files a review uses must be the ones in the commit under review: `review` refuses one that was edited or removed and not committed, or is not in Git, and names it; `check` warns first.

An unknown key, a wrong type or a misspelling is reported all at once by both `buildbeat check --repo . [--work <ID>]` and `review`, naming the file.

A run id is `RUN-<work id without WORK->-<two-digit sequence number>`, one higher with each review.

Test frameworks must exclude `.buildbeat/**`, so they do not collect the tests in a temporary checkout.
