# Review the current branch yourself

[中文](14-self-review.md)

Before opening a pull request, have an AI that did not write the change review it, while the project's tests run:

```bash
buildbeat review
```

No configuration and no work description needed. In order, it:

1. Compares the current branch with the mainline (the remote's default branch, or the local `main` or `master` without a remote). Uncommitted changes and new files not yet in Git count; new files whose names look like secrets or that exceed 2 MB are left out and listed until they are committed.
2. Puts that change into a temporary checkout and has another AI review it read-only, while the tests run.
3. Reports the review as soon as it is in. With something to fix, the tests stop at once; otherwise it waits for them and reports.

Exit code 0 means nothing has to be fixed and the tests are not broken; 1 means there is something to do.

**This is a self check, not an approval.** It produces no review evidence and does not justify a merge. Where a project asks for evidence, send the commit for [a full review](02-workflow-guide.en.md); first run `buildbeat review --no-test` until nothing has to be fixed, and it takes fewer rounds and one run of the tests.

## Reading the result

- **must fix**: ordinary use runs into it, or the requirement asked for it and it is not there; what destroys data for good counts even when it is rare. Each says where, how ordinary use gets there, and what to change.
- **minor**: rare cases, missing tests, style and wording, one line each. Yours to take or leave.

Fix, then run the same command. From round 2 it looks at two things: whether what had to be fixed is fixed, and whether what changed since brought anything new. An unchanged change is not reviewed again: committing, merging the mainline or rebasing does not change it, but what is still open is looked at once more after the mainline came in (with Git before 2.40 all of it is reviewed again then). Tests that passed on the same code do not run again. Once nothing has to be fixed, small changes need no other review.

What you will not fix, give a reason for. Later rounds are told, and it is not brought up again:

```bash
buildbeat review --dismiss 2 --reason "the business wants it shown this way"
```

After 3 rounds in a row with something to fix it prints a line starting with `stop:`. Do not go on fixing; have a person decide whether to make the change smaller, leave some as they are, or go on.

## Where the requirement comes from

`--issue` takes `12`, `owner/repo#12`, the URL of an issue, or a file; the first three are read with your own `gh`. Given once, it holds for the rounds after. A branch name with a number (`fix/issue-12-total`, `12-total`) is looked up by itself. Without a requirement the change is still reviewed, only not against its acceptance criteria.

Rules a project keeps in `REVIEW.md` on its mainline are handed to the reviewer too.

## Who reviews

In this order:

1. `--reviewer codex` or `--reviewer claude`, for that run only.
2. `workers.reviewer` in the project's configuration (see [connecting commands](04-adapter-guide.en.md)). Which tool may see a project's code is the project's decision.
3. Codex if it is installed, otherwise Claude Code; when it also writes the code, a session of its own. On large changes Claude Code names far fewer things that must be fixed than Codex.

Codex and Claude Code have been tested with the real tools. In a self review these two only read, whatever the project's configuration allows them. Configure any other as `workers.reviewer`: the prompt is in the file named by `BUILDBEAT_PROMPT`, the answer goes to `BUILDBEAT_OUTPUT`.

When the tool itself fails (not signed in, too old, timed out, an unreadable answer, files changed), it says `not reviewed`. That is no round and says nothing about the code.

## Where the tests come from

- `--test "<command>"` runs in your working directory, where the dependencies are installed.
- Otherwise `workers.verifier` from the project's configuration, in a temporary checkout. A project without one gets the command last given on this branch.
- With neither, no tests run, and it says so. `--no-test` skips them this once.

A repository runs one set of tests at a time; another one, in any of its worktrees, is waited for. Tests may run for 60 minutes and a review for 20; tests that print nothing and use no CPU for 5 minutes hang and are stopped; a command taken from the project's configuration goes by its own `timeoutMs` and `stallMs`, if it has them.

## Other options

| Option | What it does |
|---|---|
| `--repo <path>` | A repository other than the current directory |
| `--base <commit or branch>` | Count from somewhere else, such as the branch this one is stacked on; later rounds keep it |
| `--fresh` | Leave the earlier rounds aside and review everything |
| `--json` | Print one JSON object only |

## What it leaves on this machine

Prompts, logs and what earlier rounds concluded are in `.buildbeat/runtime/self-review/`, outside Git. Temporary checkouts are deleted afterwards; Ctrl+C also stops the review and the tests and cleans up. Your files, index, branches and commits are not touched; only a `--test` command runs in your directory, as if you had run it yourself.
