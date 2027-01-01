# Connecting the verification command and the review tool

[简体中文](04-adapter-guide.md)

The verifier and the reviewer are each one command in the config. They run at the same time, each in a temporary checkout of the commit of its own, and do not see what the other installs or writes. The model, authentication and capability come from the tool you use. The shipped `templates/envelope/worker.sh` passes the prompt to the review tool as the last argument and hands its output back; to change tools, change only the command after `--`.

What the runtime gives a command:

- `BUILDBEAT_INPUT`: JSON with the work id, the step, the path and digest of the work description (`workArtifact`), the starting commit (`base`), the commit reviewed last time and earlier rulings.
- `BUILDBEAT_PROMPT`: this round's prompt file (reviewer only).
- `BUILDBEAT_OUTPUT`: the reviewer writes its report here.
- `BUILDBEAT_SCREENSHOT_DIR`: the directory the verification command writes screenshots to (when screenshots are configured).

For the verifier only the exit code and the log count: 0 is a pass, 75 means the environment is not ready, any other nonzero code means this commit failed.

By default the environment carries only `PATH HOME LANG LC_ALL TMPDIR TERM USER SHELL`; `env` lists the extra variables to pass in, and `inheritEnv: true` inherits everything. On macOS, with the Command Line Tools installed and no `DEVELOPER_DIR` set on the host, the reviewer also gets a `DEVELOPER_DIR` that points to them, so that `git` does not look its tool up again on every call in a read-only sandbox. A reviewer that itself runs `xcodebuild` or another tool of the full Xcode, or that should use the host's value, needs `DEVELOPER_DIR` in `workers.reviewer.env`. `check` prints the environment each command actually gets. Files under HOME are outside this isolation.

Without `timeoutMs` a verifier may run for 60 minutes and a reviewer for 20; set it, in milliseconds, for longer. At the limit, on Ctrl+C and when the review process is killed, the command stops together with everything it started: SIGTERM first, and what is still there after 3 seconds is killed. The same goes for processes a finished command leaves in the background; nothing stays for the next step. A process that turned itself into a daemon is out of reach.

A verifier that hangs does not have to wait for the limit: after 5 minutes in which it printed nothing, none of its processes started or ended, and they used next to no CPU, it is stopped, and the end of the log names the processes that were left and the script each was running. For one that really waits longer in silence (for another machine, or a script that runs a very short check every few seconds and prints nothing), set `workers.verifier.stallMs` in milliseconds; 0 turns it off. The reviewer has no such check, because waiting for a model's answer looks the same. On Windows, and where the processes cannot be read, only the limit counts.

A timeout, a hang, a crash, an unreadable report and exit 75 are all recorded as tool trouble, and the round is `CANCELLED`.

Which tools really work has to be verified for each one; a scripted reviewer only proves that the flow connects, not what a real model can do.

A self review (`buildbeat review` without `--work`) uses these two commands as well, and runs without them too: it then reviews with the Codex or Claude Code on this machine. See [Review the current branch yourself](14-self-review.en.md).

## When memory is tight

Self review, commit review and `--test` share slots across projects on the same host and home directory. One verification command takes one slot regardless of its internal parallelism. There is one slot per full 16 GiB, with a minimum of one and a maximum of four. New commands wait when available memory is below the smaller of one eighth of capacity and 2 GiB, or macOS reports warning or critical pressure. Running tests continue. Reviewers take no slots. Commands launched outside BuildBeat are unaffected.

macOS supplies the pressure level and available percentage. Linux supplies MemAvailable and, where Node exposes them, process memory limits and headroom. Other hosts use Node's memory readings. A missing reading falls back to one slot. Per-host claims under `.buildbeat/runtime/locks` in the home directory are recoverable after the owner exits.

The host queue checks every two seconds for up to 30 minutes, separately from the repository lock. Command and stall timers start only when the tests start. Queue timeout or storage failure means no test result in self review and a `CANCELLED` commit review. Retry once capacity returns. If an external scheduler manages capacity, or if a verifier itself invokes BuildBeat, set `BUILDBEAT_VERIFY_SCHEDULER=external` on the inner invocation only. This leaves test execution and evidence requirements intact.

## When the tests take long

The verify command runs at every review. A review usually takes two or three minutes; when the full suite takes longer, the tests are what you wait for, and the CI before the merge then runs the same suite again. Where CI has to pass the full suite before a merge or a release, run only the tests the change touches at review and leave the full suite to CI:

```yaml
workers:
  verifier:
    command: bash
    args:
      - scripts/verify-changed.sh
    deferred:
      - name: full test suite
        where: CI before the merge (required)
```

`BUILDBEAT_INPUT` is JSON: `base` is where the change starts and `commit` the commit under review, in `review --work` and in the self review. The script picks the tests with them; earlier versions give no `base` in `review --work`, and without one it runs the full suite:

```bash
set -euo pipefail
base="$(node -p 'JSON.parse(process.env.BUILDBEAT_INPUT).base ?? ""')"
[ -n "$base" ] || exec npm test
changed="$(git -c core.quotePath=false diff --name-only --no-renames "$base" HEAD)"
```

- Run the test files that changed and the tests of the code that changed. When dependencies, shared configuration or test helpers changed, or the script cannot tell which tests belong to a file, run the full suite; do not take it for nothing to test.
- Knock-on effects are missed: a test that breaks elsewhere shows up only in CI, and takes a fix and another review then.
- Without a required full suite in CI, do not configure it this way and keep the full suite at review; otherwise nothing ever tests the whole.

First see whether the suite itself can be faster: a database rebuilt for every test, or tests limited to one or two at a time, cost both places.

## Only one AI tool, or no review yet

A review needs a separate read-only session that did not write the code, not a product from another vendor. The tool you already use, run once headless, is a new session and can be the reviewer.

**No review yet is fine.** Leave `workers.reviewer` out of the config and `buildbeat review --repo . --work <ID>` runs only the verification, then stops for the person's decision as usual; approving works as usual. The round records the verify-only flow (`verify-only`); the review output, `status`, the approval and `history --path` all say "verified, not reviewed", so it is never shown as reviewed. Every P0 or P1 an earlier review of the work raised holds the approval of a verify-only commit until a person dismisses it, fixed ones included: nobody reviewed this commit, so a person checks each and dismisses it; removing the reviewer does not get past it. Add `workers.reviewer` when you want reviews.

After verification passes without a reviewer, `status --work <ID>` marks each outstanding fingerprint with `dismissal required`. In `--json`, these entries carry `requiresDismissal: true` and `openFindings` counts them. The label `not raised again` describes the last review only. The PR body lists the same findings under `Open blocking`.

**Setting up any tool as the reviewer:**

1. Find its command-line program. Some tools ship it inside the desktop app, off PATH (WorkBuddy has it at `/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`); write the full path in the config. If the command line needs its own sign-in, sign in once in a terminal.
2. Read its `--help` for two things: running headless (often `-p`, `--print` or `exec`) and a read-only switch, or a way to allow only commands that look. `worker.sh` passes the prompt as the last argument, so the tool must read its prompt from there.
3. Put it in `workers.reviewer`, changing only what follows `--`, then run `buildbeat check --repo .`: a tool it cannot find is reported.
4. Send one review and see that a report comes back. No report, an unreadable one, or a changed file makes the round `CANCELLED`; it never counts as reviewed.

Some common forms; each tool's current `--help` is what counts:

| Tool | After `--` | Tested |
|---|---|---|
| Codex | `codex exec -s read-only` | used by this repository |
| Claude Code | `claude -p --tools Read,Grep,Glob,Bash --allowedTools Read Grep Glob "Bash(git diff:*)" "Bash(git log:*)" "Bash(git show:*)" "Bash(printenv:*)" --permission-mode dontAsk` | self review tested, full review not |
| WorkBuddy | its bundled `codebuddy` (full path above), with the Claude Code arguments | not tested |
| Cursor | `cursor-agent -p --mode ask` | not tested |
| Gemini CLI | `gemini --approval-mode plan -p` | not tested |

In YAML each argument goes on its own line; the Claude Code row becomes:

```yaml
  reviewer:
    command: bash
    args:
      - delivery/envelope/worker.sh
      - reviewer
      - --
      - claude
      - -p
      - --tools
      - Read,Grep,Glob,Bash
      - --allowedTools
      - Read
      - Grep
      - Glob
      - Bash(git diff:*)
      - Bash(git log:*)
      - Bash(git show:*)
      - Bash(printenv:*)
      - --permission-mode
      - dontAsk
```

**What reviewing with the same tool gives up:** it is still a new context, read-only, after real verification commands; but the same model wrote and reviewed the change, so its blind spots are more likely to overlap. With two tools, have the other one review. When a tool has no read-only switch, the runtime only catches a changed file (the round is void); it cannot stop the tool reading other files on the machine.

**A tool with no headless command line** (only a chat panel in an editor): verify without review, or use [Skill and project files only](12-without-runtime.en.md). Neither may be described as an independent review.
