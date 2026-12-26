# BuildBeat capability matrix / 能力矩阵

Two ways to use it. Skill → project records keeps each work's context in Git
with no runtime: [Skill and project files only](guide/12-without-runtime.en.md)
states what is written by hand and what must not be claimed. Skill → local
runtime → project records adds verification and an independent read-only review
of a commit, approval bound to that commit, and the runtime's checks of the
records. The session writes the code; the runtime never does. The Claude Code
plugin distributes the Skill, templates and guides; install the runtime
separately.

| Capability | Current implementation | Boundary |
|---|---|---|
| Work context | work.md (why now, facts checked with sources, decisions before starting), accepted digest, decisions with the person's own words; result.md at closing; lines of code traced back to their works (`history --path`: reviewed ranges, `Work:` trailers, work folders); related works strung into one thread across repositories (`follows` / `split from` / `related` / `ref` lines; `status --work`, `status --ref`); code the facts point at (`path:<start>-<end>` under a heading naming the commit checked on) compared with where the work starts, in `status --work` and as `accept` / `check` warnings | Chat discussions must be saved explicitly; records kept out of Git cannot be found elsewhere |
| Self review of a branch | `review` without `--work`: a read-only AI and the project's tests at the same time on the current branch, uncommitted changes included; findings that ordinary use runs into, with where, when and fix; later rounds look only at the fixes; reasons for what is left as is are kept ([guide](guide/14-self-review.en.md)) | A check by the author, not an approval and not evidence; kept on this machine only |
| Review of a commit | `review --work`: the project's verification and a read-only reviewer at the same time, each in a temporary checkout of that commit (one after the other with `requireScreenshot`); a blocking finding stops the verification; the same commit sent again after its tests were stopped or failed keeps its finished review; a failed verification prints what failed and says when the same code got the opposite result before; ends `FAILED`, `CANCELLED`, waiting for the decision, or (under opt-in `approval: pr` with no blocking finding) `SUCCEEDED` with `approvals: []` and a compacted `run-record.json` for the PR; every third review in a row that finds blocking problems prints `stop:` with the remaining findings and repeated anchors so the session asks the person, and so does every second time in a row that a commit that had passed was changed and passed again with only non-blocking findings left; findings marked `pre_existing` are listed separately and do not block automatically; changes over 1,000 lines print a split advisory; mainline `REVIEW.md` (when present) is passed read-only to the reviewer. The reviewer may be the tool the session uses, run headless; without one configured the commit is verified only (`verify-only`) and shown as not reviewed | The configured tools do the actual work; nothing is written, retried or repaired |
| Trusted result | Real command evidence on the reviewed commit, scope check (`allowedPaths`), reviewer that may not touch files | Script tests do not prove what a real model can do |
| Decisions | Acceptance of work.md by digest, approval that names the full commit (default `approval: local`), or opt-in pull-request approval (`approval: pr`) where clean reviews compact `run-record.json` with `approvals: []` and `check --ready` verifies the committed evidence directly (with optional `--base` discovery, `--reviewed`, and `--allow-no-work`); findings ruled on by fingerprint, who decided and in what capacity | No merge, push, PR creation or deployment in the runtime |
| Status | One `status` for stages, pending decisions, findings, cost and how many reviews in a row found blocking problems, also across a main repository and its code repositories (`--all-repos`); normalized issue/PR lookup via `--ref`; pure-local Markdown PR summary via `status --work <ID> --pr-body` | Reads local records; no server or platform API calls |
| UI evidence | `requireScreenshot`: decodable PNG screenshots from verify, bound to the commit and required at approval | The project's verify renders and captures |
| Closeout | Every work closes with result.md bound by digest; "path @ commit" lines for conclusions written into project documents are checked against Git; a work that declares a release also needs a passing `release` readback | No deployment; observation stays with project monitoring; the runtime checks the page, it does not write it |

The runtime has no account service, telemetry, remote project database, hosted
agents or built-in model. Self reviews have been run
with the real Codex and Claude Code, reviews of a commit with codex exec; other
tools need their own validation.

Records left by earlier versions are not changed. Closed works still show as
closed; an unclosed work in the earlier format shows as `LEGACY`.
[Guides](guide/README.md) describe current usage.
