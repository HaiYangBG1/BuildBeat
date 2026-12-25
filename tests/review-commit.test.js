// `buildbeat review` (WORK-CLEAN-START): one existing commit is verified and
// reviewed, and the decision on it is recorded by work. Everything here goes
// through the CLI, the way a session uses it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runningFor } from "../src/runtime/overview.js";
import { lockPathFor } from "../src/workspace/workspace-manager.js";
import { CLI, PROJECT_CONFIG, ROOT, cli, commit, decide as decideWork, fixture, git, jsonl as rows, record as runRecord, review as reviewWork, statusRow, write, yaml } from "./support/review.js";
import { tempDir } from "./support/tmp.js";

const WORK = "WORK-A";
const P1 = { severity: "P1", summary: "the feature text is wrong" };

const review = (root, extra = []) => reviewWork(root, WORK, extra);
const decide = (root, args) => decideWork(root, WORK, args);
const record = (root, run) => runRecord(root, WORK, run);
const jsonl = (root, name) => rows(root, WORK, name);
const stage = (root) => statusRow(root, WORK);

test("a commit is verified, reviewed and left for the person; approval binds to that commit", () => {
  const { root, base } = fixture();
  const sha = commit(root, "add the feature", { "src/feature.txt": "hello\n" });

  const reviewed = review(root);
  assert.equal(reviewed.status, 0, reviewed.all);
  assert.match(reviewed.out, new RegExp(`reviewing ${sha.slice(0, 7)} as RUN-A-01 \\(changes since ${base.slice(0, 7)}\\)`));
  assert.match(reviewed.out, /status: WAITING_HUMAN/);
  assert.match(reviewed.out, /step verify: SUCCEEDED \(attempts 1\)/);
  assert.match(reviewed.out, /step review: SUCCEEDED \(attempts 1\)/);
  assert.match(reviewed.out, new RegExp(`decide --repo \\S+ --work ${WORK} --action approve --candidate ${sha} --by <you>`));
  // The checkout and its branch do not outlive the review.
  assert.equal(existsSync(join(root, ".buildbeat", "worktrees", "RUN-A-01")), false);
  assert.equal(git(root, ["branch", "--list", "run/*"]), "");
  assert.equal(stage(root).stage, "MERGE_DECISION");

  const approved = decide(root, ["--action", "approve", "--candidate", sha]);
  assert.equal(approved.status, 0, approved.all);
  assert.match(approved.out, /approved enter-wait-merge as D-RUN-A-01-1 by owner/);
  assert.match(approved.out, /RUN-A-01 is terminal: SUCCEEDED/);

  // The records keep the shape every run has had.
  const run = record(root, "RUN-A-01");
  assert.deepEqual(Object.keys(run), [
    "run", "work", "workflow", "pass", "deliveryChecks", "terminal", "events", "startedAt", "finishedAt",
    "attempts", "budgets", "cost", "workspaces", "evidence", "decisions", "approvals", "unverified",
  ]);
  assert.equal(run.pass, true);
  assert.equal(run.terminal.status, "SUCCEEDED");
  assert.deepEqual(run.attempts, { verify: 1, review: 1 });
  assert.equal(run.workspaces["RUN-A-01"].base, base);
  assert.equal(run.workspaces["RUN-A-01"].candidate, sha);
  assert.deepEqual(run.deliveryChecks, { artifact: "work", requireAcceptance: true, requireIntent: false, maxSeverity: "P2" });
  const decision = jsonl(root, "decisions.jsonl").at(-1);
  assert.equal(decision.run, "RUN-A-01");
  assert.equal(decision.transition, "enter-wait-merge");
  assert.equal(decision.decision, "approved");
  assert.equal(decision.subject.candidate, sha);
  assert.equal(stage(root).stage, "MERGED");

  // Nothing waits any more.
  const again = decide(root, ["--action", "approve", "--candidate", sha]);
  assert.equal(again.status, 1);
  assert.match(again.err, /no reviewed commit of WORK-A waits for a decision/);
});

// WORK-SINGLE-TOOL: a project that has not configured a reviewer yet is not
// stuck. The commit is verified, the person decides, and every place that
// shows the decision says nobody reviewed it.
test("without a reviewer a commit is verified, not reviewed, and still left for the person", () => {
  // A verifier that also hands in findings: they are not review evidence.
  const VERIFY_ONLY = yaml(["workers:", "  verifier:", "    command: bash", "    args:", "      - -lc", '      - test -f src/feature.txt && { ! test -f findings.json || cp findings.json "$BUILDBEAT_OUTPUT"; }']);
  const { root } = fixture({ projectConfig: VERIFY_ONLY });
  const checked = cli(["check", "--repo", root, "--work", WORK]);
  assert.equal(checked.status, 0, checked.all);
  assert.match(checked.out, /note: no reviewer configured; commits are verified, not reviewed/);

  const sha = commit(root, "add the feature", { "src/feature.txt": "hello\n", "findings.json": JSON.stringify({ findings: [P1] }) });
  const reviewed = review(root);
  assert.equal(reviewed.status, 0, reviewed.all);
  assert.match(reviewed.out, /note: no reviewer configured/);
  assert.match(reviewed.out, /workflow: verify-only @ sha256:/);
  assert.match(reviewed.out, /step verify: SUCCEEDED/);
  assert.doesNotMatch(reviewed.out, /step review:/);
  assert.match(reviewed.out, /reason: verified; not reviewed: no workers\.reviewer in the run config/);
  const status = cli(["status", "--repo", root, "--work", WORK]);
  assert.match(status.out, new RegExp(`latest RUN-A-01 WAITING_HUMAN candidate ${sha.slice(0, 7)} \\(not reviewed\\)`));
  // A verifier's report is not review evidence.
  assert.equal(existsSync(join(root, "delivery", "work", WORK, "review-findings.jsonl")), false);

  const approved = decide(root, ["--action", "approve", "--candidate", sha]);
  assert.equal(approved.status, 0, approved.all);
  assert.match(approved.out, new RegExp(`candidate: ${sha} \\(verified, not reviewed\\)`));
  assert.equal(jsonl(root, "decisions.jsonl").at(-1).reviewed, false);
  const run = record(root, "RUN-A-01");
  assert.equal(run.workflow, "verify-only");
  assert.deepEqual(run.attempts, { verify: 1 });
  assert.equal(stage(root).stage, "MERGED");
  const traced = cli(["history", "--repo", root, "--path", "src/feature.txt"]);
  assert.match(traced.out, /via run RUN-A-01 \(not reviewed\)/);

  // A failing verify still fails the commit.
  commit(root, "drop the feature", { "src/feature.txt": null });
  const failed = review(root);
  assert.equal(failed.status, 1);
  assert.match(failed.out, /status: FAILED/);
});

test("dropping the reviewer does not approve past an earlier finding nobody ruled on", () => {
  const { root } = fixture();
  commit(root, "add the feature", { "src/feature.txt": "helo\n", "findings.json": JSON.stringify({ findings: [P1] }) });
  assert.equal(review(root).status, 0);
  write(root, "delivery/run-config.yaml", yaml(PROJECT_CONFIG.trim().split("\n").slice(0, 6)));
  const sha = commit(root, "verify only from now on", { "findings.json": null });
  assert.equal(review(root).status, 0);
  const refused = decide(root, ["--action", "approve", "--candidate", sha]);
  assert.equal(refused.status, 1);
  assert.match(refused.err, /1 finding\(s\) of this work more severe than P2 not dismissed, and nobody reviewed this commit/);
  const fingerprint = jsonl(root, "review-findings.jsonl").find((row) => row.kind === "finding").fingerprint;
  assert.equal(decide(root, ["--action", "dismiss", "--fingerprint", fingerprint, "--note", "fixed"]).status, 0);
  assert.equal(decide(root, ["--action", "approve", "--candidate", sha]).status, 0);
});

// The owner's choice: a verify-only commit has no review to answer earlier
// findings, so even a fixed one is dismissed by a person first.
test("a fixed finding still holds a verify-only approval until a person dismisses it", () => {
  const { root } = fixture();
  commit(root, "add the feature", { "src/feature.txt": "helo\n", "findings.json": JSON.stringify({ findings: [P1] }) });
  assert.equal(review(root).status, 0);
  commit(root, "fix the text", { "src/feature.txt": "hello\n", "findings.json": null });
  assert.equal(review(root).status, 0);
  write(root, "delivery/run-config.yaml", yaml(PROJECT_CONFIG.trim().split("\n").slice(0, 6)));
  const sha = commit(root, "verify only from now on");
  assert.equal(review(root).status, 0);
  assert.equal(decide(root, ["--action", "approve", "--candidate", sha]).status, 1);
  const fingerprint = jsonl(root, "review-findings.jsonl").find((row) => row.kind === "finding").fingerprint;
  assert.equal(decide(root, ["--action", "dismiss", "--fingerprint", fingerprint, "--note", "fixed in the next commit"]).status, 0);
  const approved = decide(root, ["--action", "approve", "--candidate", sha]);
  assert.equal(approved.status, 0, approved.all);
});

test("a newer commit's clean review does not clear an older commit sent verify-only", () => {
  const { root } = fixture();
  const verifyOnly = yaml(PROJECT_CONFIG.trim().split("\n").slice(0, 6));
  commit(root, "add the feature", { "src/feature.txt": "helo\n", "findings.json": JSON.stringify({ findings: [P1] }) });
  assert.equal(review(root).status, 0);
  const old = commit(root, "verify only from now on", { "delivery/run-config.yaml": verifyOnly });
  commit(root, "fix the text, reviewed again", { "src/feature.txt": "hello\n", "findings.json": null, "delivery/run-config.yaml": PROJECT_CONFIG });
  assert.equal(review(root).status, 0);
  // The older commit, under the config it carries.
  write(root, "delivery/run-config.yaml", verifyOnly);
  assert.equal(review(root, ["--commit", old]).status, 0);
  const refused = decide(root, ["--action", "approve", "--candidate", old]);
  assert.equal(refused.status, 1);
  assert.match(refused.err, /1 finding\(s\) of this work more severe than P2 not dismissed/);
});

test("check names a worker's tool this machine does not have", () => {
  const { root } = fixture({
    projectConfig: PROJECT_CONFIG.replace("    command: sh\n    args:\n      - tools/reviewer.sh", "    command: bash\n    args:\n      - delivery/envelope/worker.sh\n      - reviewer\n      - --\n      - no-such-ai-tool\n      - -p"),
  });
  const missing = cli(["check", "--repo", root]);
  assert.equal(missing.status, 1, missing.all);
  assert.match(missing.out, /PROBLEM reviewer: no-such-ai-tool is not on PATH; put the AI command-line tool you have after "--", or remove workers\.reviewer to verify only/);
  // A path to an executable file and a tool on PATH both count as present.
  write(root, "delivery/run-config.yaml", PROJECT_CONFIG.replace("    command: sh", `    command: ${process.execPath}`));
  const present = cli(["check", "--repo", root]);
  assert.equal(present.status, 0, present.all);
  assert.doesNotMatch(present.out, /PROBLEM/);
  write(root, "delivery/run-config.yaml", PROJECT_CONFIG.replace("    command: sh", "    command: ./no/such/tool"));
  const path = cli(["check", "--repo", root]);
  assert.equal(path.status, 1);
  assert.match(path.out, /PROBLEM reviewer: \.\/no\/such\/tool is not an executable file/);
  // worker.sh as the command, a wrapper with nothing after "--", the
  // worker's own PATH (with "." in it); a reader is not checked.
  const reviewer = (lines) => PROJECT_CONFIG.replace("    command: sh\n    args:\n      - tools/reviewer.sh", lines.join("\n"));
  write(root, "delivery/run-config.yaml", reviewer(["    command: delivery/envelope/worker.sh", "    args:", "      - reviewer", "      - --", "      - no-such-ai-tool"]));
  assert.match(cli(["check", "--repo", root]).out, /PROBLEM reviewer: no-such-ai-tool is not on PATH/);
  write(root, "delivery/run-config.yaml", reviewer(["    command: bash", "    args:", "      - delivery/envelope/worker.sh", "      - reviewer", "      - --"]));
  assert.match(cli(["check", "--repo", root]).out, /PROBLEM reviewer: names no tool after "--"/);
  for (const options of [["-o", "pipefail"], ["-euo", "pipefail"]]) {
    write(root, "delivery/run-config.yaml", reviewer(["    command: bash", "    args:", ...options.map((arg) => `      - ${arg}`), "      - delivery/envelope/worker.sh", "      - reviewer", "      - --", "      - no-such-ai-tool"]));
    assert.match(cli(["check", "--repo", root]).out, /PROBLEM reviewer: no-such-ai-tool is not on PATH/);
  }
  // Only a command that is worker.sh, or a shell running it, wraps a tool;
  // the runtime fills vars into args, never into the command.
  write(root, "delivery/run-config.yaml", reviewer(["    command: no-such-runner", "    args:", "      - x", "      - delivery/envelope/worker.sh", "      - --", "      - node"]));
  assert.match(cli(["check", "--repo", root]).out, /PROBLEM reviewer: no-such-runner is not on PATH/);
  // A shell running another script that only takes worker.sh as an argument
  // is not the wrapper; neither is a -c command string.
  write(root, "delivery/run-config.yaml", reviewer(["    command: bash", "    args:", "      - tools/reviewer.sh", "      - delivery/envelope/worker.sh", "      - --", "      - src/main.js"]));
  assert.doesNotMatch(cli(["check", "--repo", root]).out, /PROBLEM/);
  write(root, "delivery/run-config.yaml", reviewer(["    command: bash", "    args:", "      - -lc", "      - echo", "      - delivery/envelope/worker.sh", "      - --", "      - src/main.js"]));
  assert.doesNotMatch(cli(["check", "--repo", root]).out, /PROBLEM/);
  write(root, "tools/reviewer.md", "review\n");
  write(root, "delivery/run-config.yaml", `envelope:\n  prompts: ../tools\n  vars:\n    tool: node\n${reviewer(["    command: \"{vars.tool}\""])}`);
  assert.match(cli(["check", "--repo", root]).out, /PROBLEM reviewer: \{vars\.tool\} is not on PATH/);
  write(root, "tools/my-ai", "#!/bin/sh\n");
  execFileSync("chmod", ["+x", join(root, "tools/my-ai")]);
  write(root, "delivery/run-config.yaml", `${reviewer(["    command: my-ai", "    env:", "      PATH: .:tools"])}  reader:\n    command: no-such-reader\n`);
  const own = cli(["check", "--repo", root]);
  assert.equal(own.status, 0, own.all);
  assert.doesNotMatch(own.out, /(PROBLEM|warning) reader/);
});

test("a blocking finding does not end the run: approval is refused until it is dismissed", () => {
  const { root } = fixture();
  const sha = commit(root, "add the feature", {
    "src/feature.txt": "helo\n",
    "findings.json": JSON.stringify({ findings: [P1] }),
  });

  const reviewed = review(root);
  assert.equal(reviewed.status, 0, reviewed.all);
  assert.match(reviewed.out, /status: WAITING_HUMAN/);
  assert.match(reviewed.out, /review found 1 blocking finding\(s\); approval is refused until each is dismissed, or a fixed commit is reviewed/);
  // What to do about the finding comes before the approval it blocks.
  const hints = reviewed.out.slice(reviewed.out.indexOf("next (copy one):"));
  assert.ok(hints.indexOf("buildbeat review --repo") < hints.indexOf("--action approve"), hints);
  assert.match(hints, /--action approve --candidate \S+ --by <you> {3}# refused while a blocking finding stands/);

  const refused = decide(root, ["--action", "approve", "--candidate", sha]);
  assert.equal(refused.status, 1);
  assert.match(refused.err, /approval refused by policy: merge-evidence-floor \(1 finding\(s\) more severe than P2\)/);

  const fingerprint = jsonl(root, "review-findings.jsonl").find((row) => row.kind === "finding").fingerprint;
  const dismissed = decide(root, ["--action", "dismiss", "--fingerprint", fingerprint, "--note", "wording is intended"]);
  assert.equal(dismissed.status, 0, dismissed.all);

  // The same commit, without another review.
  const approved = decide(root, ["--action", "approve", "--candidate", sha]);
  assert.equal(approved.status, 0, approved.all);
  assert.equal(record(root, "RUN-A-01").terminal.status, "SUCCEEDED");
});

test("a fixed commit is a new run that supersedes the waiting one; the old commit cannot be approved", () => {
  const { root } = fixture();
  const first = commit(root, "add the feature", {
    "src/feature.txt": "helo\n",
    "findings.json": JSON.stringify({ findings: [P1] }),
  });
  assert.equal(review(root).status, 0);
  const second = commit(root, "fix the text", { "src/feature.txt": "hello\n", "findings.json": null });

  const reviewed = review(root);
  assert.equal(reviewed.status, 0, reviewed.all);
  assert.match(reviewed.out, /reviewing \w{7} as RUN-A-02/);
  assert.match(reviewed.out, /superseded RUN-A-01 /);
  assert.match(reviewed.out, /verified and reviewed with no blocking finding/);
  assert.equal(record(root, "RUN-A-01").terminal.status, "SUPERSEDED");
  assert.equal(record(root, "RUN-A-01").workspaces["RUN-A-01"].candidate, first);

  const stale = decide(root, ["--action", "approve", "--candidate", first]);
  assert.equal(stale.status, 1);
  assert.match(stale.err, new RegExp(`approval stale: the commit waiting for a decision is ${second}, not ${first}`));

  const approved = decide(root, ["--action", "approve", "--candidate", second]);
  assert.equal(approved.status, 0, approved.all);
  assert.match(approved.out, /RUN-A-02 is terminal: SUCCEEDED/);
});

test("an approval names the full commit; a rejection says why and ends the run", () => {
  const { root } = fixture();
  const sha = commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  assert.equal(review(root).status, 0);

  const short = decide(root, ["--action", "approve", "--candidate", sha.slice(0, 7)]);
  assert.equal(short.status, 1);
  assert.match(short.err, new RegExp(`an approval names the full commit it approves: --candidate ${sha}`));
  const unnamed = decide(root, ["--action", "approve"]);
  assert.equal(unnamed.status, 1);
  assert.match(unnamed.err, /an approval names the full commit it approves/);

  const silent = decide(root, ["--action", "reject"]);
  assert.equal(silent.status, 1);
  assert.match(silent.err, /reject requires --reason <text>/);
  const rejected = decide(root, ["--action", "reject", "--reason", "not this way"]);
  assert.equal(rejected.status, 0, rejected.all);
  assert.match(rejected.out, new RegExp(`rejected ${sha.slice(0, 7)} as D-RUN-A-01-1 by owner .*; RUN-A-01 cancelled and compacted`));
  const run = record(root, "RUN-A-01");
  assert.equal(run.terminal.status, "CANCELLED");
  assert.match(run.terminal.reason, /rejected by owner: not this way/);
  assert.equal(jsonl(root, "decisions.jsonl").at(-1).reason, "not this way");
});

test("a failed verify ends the run FAILED: nothing waits, a clean review does not make up for it", () => {
  const { root } = fixture();
  const sha = commit(root, "add something else", { "src/other.txt": "hello\n" });

  const reviewed = review(root);
  assert.equal(reviewed.status, 1);
  assert.match(reviewed.out, /terminal: FAILED \(verify failed \(exit 1\)\)/);
  assert.match(reviewed.out, /next: fix it, commit, then buildbeat review --repo \S+ --work WORK-A/);
  const run = record(root, "RUN-A-01");
  assert.equal(run.terminal.status, "FAILED");
  assert.deepEqual(run.attempts, { verify: 1, review: 1 });
  assert.equal(run.workspaces["RUN-A-01"].candidate, sha);
  assert.equal(existsSync(join(root, ".buildbeat", "worktrees", "RUN-A-01")), false);

  const approve = decide(root, ["--action", "approve", "--candidate", sha]);
  assert.equal(approve.status, 1);
  assert.match(approve.err, /no reviewed commit of WORK-A waits for a decision/);
  // The commit is on the branch, but nobody approved it.
  const row = stage(root);
  assert.equal(row.stage, "STOPPED_FAILED");
  assert.equal(row.merged, false);
  assert.match(row.next, /commit a fix and buildbeat review --repo \S+ --work WORK-A/);
});

test("a tooling failure ends the run CANCELLED, which is no verdict on the commit", async (t) => {
  const cases = {
    "the verifier reports its environment unavailable (exit 75)": {
      config: ["workers:", "  verifier:", "    command: bash", "    args:", "      - -lc", "      - exit 75"],
      reason: /worker infrastructure failure at verify: exit 75/,
    },
    "the verifier hangs": {
      config: ["workers:", "  verifier:", "    command: bash", "    args:", "      - -c", "      - sleep 600", "    timeoutMs: 1500"],
      reason: /worker infrastructure failure at verify: timeout after 1\.5s \(workers\.verifier\.timeoutMs sets the limit\); not a candidate defect/,
      next: /next: find out what the tests wait for, then run them again: buildbeat review .*--commit/,
    },
    "the reviewer writes into the checkout": {
      config: ["workers:", "  reviewer:", "    command: sh", "    args:", "      - -c", "      - echo scribble > note.txt"],
      reason: /read-only step review modified the workspace/,
    },
    "the reviewer leaves no report": {
      config: ["workers:", "  reviewer:", "    command: sh", "    args:", "      - -c", "      - echo looks fine"],
      reason: /worker infrastructure failure at review: the reviewer exited 0 without writing a report/,
    },
    "the reviewer's report does not say what it found": {
      config: ["workers:", "  reviewer:", "    command: sh", "    args:", "      - -c", "      - echo {} > $BUILDBEAT_OUTPUT"],
      reason: /worker infrastructure failure at review: the reviewer's report has no "findings" list/,
    },
    "the reviewer exits non-zero": {
      config: ["workers:", "  reviewer:", "    command: sh", "    args:", "      - -c", "      - exit 3"],
      reason: /worker infrastructure failure at review: exit 3 without a verdict; not a candidate defect/,
    },
  };
  for (const [name, { config, reason, next = /next: once the tooling works again, buildbeat review/ }] of Object.entries(cases)) {
    await t.test(name, () => {
      const { root } = fixture({ workConfig: yaml(config) });
      commit(root, "add the feature", { "src/feature.txt": "hello\n" });
      const reviewed = review(root);
      assert.equal(reviewed.status, 1, reviewed.all);
      assert.match(reviewed.out, /terminal: CANCELLED/);
      assert.match(reviewed.out, next);
      const run = record(root, "RUN-A-01");
      assert.equal(run.terminal.status, "CANCELLED");
      assert.match(run.terminal.reason, reason);
      assert.equal(existsSync(join(root, ".buildbeat", "worktrees", "RUN-A-01")), false);
      assert.equal(git(root, ["status", "--porcelain", "--", "note.txt"]), "");
      assert.equal(existsSync(lockPathFor(root, "active-run", { repository: true })), false);
    });
  }
});

test("a verifier that moves the checkout off the commit under review fails the run", () => {
  // Commits in the checkout: HEAD is no longer the commit that was sent.
  const { root } = fixture({
    workConfig: yaml([
      "workers:", "  verifier:", "    command: bash", "    args:", "      - -c",
      "      - 'echo extra > src/extra.txt && git add src/extra.txt && git commit -q -m sneaked-in'",
    ]),
  });
  const sha = commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  const reviewed = review(root);
  assert.equal(reviewed.status, 1, reviewed.all);
  assert.match(reviewed.out, new RegExp(`terminal: FAILED \\(step verify moved the checkout from ${sha.slice(0, 7)} to \\w{7}; a review judges the commit it was given\\)`));
  // The candidate is still the commit that was sent, and the commit the
  // verifier made went away with the checkout.
  const run = record(root, "RUN-A-01");
  assert.equal(run.terminal.status, "FAILED");
  assert.equal(run.workspaces["RUN-A-01"].candidate, sha);
  assert.equal(git(root, ["rev-parse", "HEAD"]), sha);
  assert.equal(git(root, ["branch", "--list", "run/*"]), "");
  const approve = decide(root, ["--action", "approve", "--candidate", sha]);
  assert.equal(approve.status, 1);
  assert.match(approve.err, /no reviewed commit of WORK-A waits for a decision/);
});

test("status says how long the step and the round of a running review have taken", () => {
  // Asked from inside the two commands, which run in the review's checkout.
  const { root } = fixture({
    workConfig: yaml([
      "workers:",
      "  verifier:", "    command: sh", "    args:", "      - -c", "      - until [ -f ../../reviewing ]; do sleep 0.05; done; sh ask.sh both; touch ../../asked",
      "  reviewer:", "    command: sh", "    args:", "      - -c", "      - touch ../../reviewing; until [ -f ../../asked ]; do sleep 0.05; done; until [ -f ../../runtime/runs/RUN-A-01/logs/verify-1.log ]; do sleep 0.05; done; sleep 0.3; sh ask.sh review; sh tools/reviewer.sh",
    ]),
  });
  const ask = `node "${CLI}" status --repo ../../..`;
  const sha = commit(root, "add the feature", {
    "src/feature.txt": "hello\n",
    "ask.sh": `(${ask} --work ${WORK}; ${ask} --run RUN-A-01) > "../../$1.txt"\n`,
  });
  const reviewed = review(root);
  assert.equal(reviewed.status, 0, reviewed.all);
  const said = (name) => readFileSync(join(root, ".buildbeat", `${name}.txt`), "utf8");
  const latest = `latest RUN-A-01 RUNNING candidate ${sha.slice(0, 7)} @ \\S+ —`;
  assert.match(said("both"), new RegExp(`${latest} verify and review for \\d+[sm]`));
  assert.match(said("review"), new RegExp(`${latest} review for \\d+[sm]`));
  assert.match(said("both"), /^in flight: verify and review since \S+ \(\d+[sm]/m);
  assert.match(said("review"), /^in flight: review since \S+ \(\d+[sm]/m);
  // A step that began after another one says how long the round has taken too.
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  assert.equal(runningFor({ since: ago(2_000), started: ago(9_000) }), "2s, 9s in all");
});

test("a review whose process died is ended by the next review of the work", () => {
  // The verifier kills the CLI that runs it (its parent's parent) while the
  // commit carries kill-me.
  const { root } = fixture({
    workConfig: yaml([
      "workers:", "  verifier:", "    command: bash", "    args:", "      - -c",
      "      - 'if [ -f kill-me ]; then kill -9 $(ps -o ppid= -p $PPID); sleep 600; fi; test -f src/feature.txt'",
    ]),
  });
  const first = commit(root, "add the feature", { "src/feature.txt": "hello\n", "kill-me": "x\n" });
  const killed = review(root);
  assert.notEqual(killed.status, 0);
  // Left as it fell: recorded as running, with its checkout.
  assert.equal(stage(root).stage, "RUNNING");
  assert.equal(existsSync(join(root, ".buildbeat", "worktrees", "RUN-A-01")), true);
  assert.equal(existsSync(join(root, ".buildbeat", "worktrees", "RUN-A-01-review")), true);
  const lost = "the process that ran it is gone; the next review of this work ends it";
  assert.match(cli(["status", "--repo", root, "--work", WORK]).out, new RegExp(`latest RUN-A-01 RUNNING candidate ${first.slice(0, 7)} @ \\S+ — ${lost}`));
  assert.match(cli(["status", "--repo", root, "--run", "RUN-A-01"]).out, new RegExp(`in flight: verify and review since \\S+ \\(${lost}\\)`));

  commit(root, "drop the trap", { "kill-me": null });
  const reviewed = review(root);
  assert.equal(reviewed.status, 0, reviewed.all);
  assert.match(reviewed.out, /ended RUN-A-01 \(its review was interrupted: the process is gone; now CANCELLED\)/);
  assert.match(reviewed.out, /reviewing \w{7} as RUN-A-02/);
  assert.match(reviewed.out, /status: WAITING_HUMAN/);
  const run = record(root, "RUN-A-01");
  assert.equal(run.terminal.status, "CANCELLED");
  assert.match(run.terminal.reason, /interrupted: the process that ran this review is gone; superseded by RUN-A-02/);
  assert.equal(run.workspaces["RUN-A-01"].candidate, first);
  assert.equal(existsSync(join(root, ".buildbeat", "worktrees", "RUN-A-01")), false);
  assert.equal(existsSync(join(root, ".buildbeat", "worktrees", "RUN-A-01-review")), false);
  assert.equal(git(root, ["branch", "--list", "run/*"]), "");
  assert.equal(stage(root).stage, "MERGE_DECISION");
});

test("a commit that changes paths outside the work's allowedPaths fails; the work's own records are always in scope", () => {
  const { root } = fixture({ workConfig: yaml(["allowedPaths:", "  - src"]) });
  // The commit also carries the acceptance row in the work's decisions.jsonl.
  commit(root, "add the feature and more", { "src/feature.txt": "hello\n", "docs/extra.md": "extra\n" });
  assert.match(git(root, ["show", "--name-only", "--format=", "HEAD"]), /delivery\/work\/WORK-A\/decisions\.jsonl/);
  const reviewed = review(root);
  assert.equal(reviewed.status, 1);
  assert.match(reviewed.out, /terminal: FAILED \(the commit changes paths outside the allowed scope: docs\/extra\.md\)/);

  commit(root, "drop the extra", { "docs/extra.md": null });
  const again = review(root);
  assert.equal(again.status, 0, again.all);
  assert.match(again.out, /status: WAITING_HUMAN/);
});

test("review refuses, before recording anything, what it could not stand behind", async (t) => {
  const nothingRecorded = (root) => {
    assert.equal(existsSync(join(root, ".buildbeat", "worktrees")) && git(root, ["worktree", "list"]).split("\n").length > 1, false);
    assert.equal(existsSync(join(root, "delivery", "work", WORK, "runs")), false);
    assert.equal(git(root, ["branch", "--list", "run/*"]), "");
  };
  await t.test("a work.md nobody accepted", () => {
    const { root } = fixture({ accept: false });
    commit(root, "add the feature", { "src/feature.txt": "hello\n" });
    const refused = review(root);
    assert.equal(refused.status, 1);
    assert.match(refused.err, /delivery\/work\/WORK-A\/work\.md is not accepted \(artifact work has never been accepted\); buildbeat accept --repo \S+ --work WORK-A --by <you>/);
    nothingRecorded(root);
  });
  await t.test("a work.md edited after its acceptance", () => {
    const { root } = fixture();
    commit(root, "widen the scope and add the feature", {
      "src/feature.txt": "hello\n",
      [`delivery/work/${WORK}/work.md`]: "# Add two features\n",
    });
    const refused = review(root);
    assert.equal(refused.status, 1);
    assert.match(refused.err, /is not accepted \(artifact work changed after its acceptance \(stale acceptance\)\)/);
    nothingRecorded(root);
  });
  await t.test("a commit that carries another work.md than the accepted one", () => {
    const { root } = fixture();
    const accepted = readFileSync(join(root, "delivery", "work", WORK, "work.md"), "utf8");
    commit(root, "widen the scope", { [`delivery/work/${WORK}/work.md`]: "# Add two features\n" });
    commit(root, "add the feature", { "src/feature.txt": "hello\n" });
    // The main checkout holds the accepted bytes again; the commit does not.
    write(root, `delivery/work/${WORK}/work.md`, accepted);
    const refused = review(root, ["--commit", "HEAD"]);
    assert.equal(refused.status, 1);
    assert.match(refused.err, /commit \w{7} carries a different delivery\/work\/WORK-A\/work\.md than the accepted one/);
    nothingRecorded(root);
  });
  await t.test("the commit the work starts from", () => {
    const { root, base } = fixture();
    const refused = review(root);
    assert.equal(refused.status, 1);
    assert.match(refused.err, new RegExp(`nothing to review: ${base.slice(0, 7)} is the commit the work starts from; commit the change after it, or name an earlier start as base: in delivery/work/WORK-A/run-config.yaml`));
    nothingRecorded(root);
  });
  await t.test("a repository without a project config", () => {
    const { root } = fixture({ projectConfig: null });
    commit(root, "add the feature", { "src/feature.txt": "hello\n" });
    const refused = review(root);
    assert.equal(refused.status, 1);
    assert.match(refused.err, /no delivery\/run-config\.yaml in this repository: write one that names workers\.verifier \(and workers\.reviewer to have commits reviewed\)/);
    nothingRecorded(root);
  });
  await t.test("a name that is not a commit", () => {
    const { root } = fixture();
    const refused = review(root, ["--commit", "no-such-ref"]);
    assert.equal(refused.status, 1);
    assert.match(refused.err, /no-such-ref does not name a commit/);
    nothingRecorded(root);
  });
});

test("the project config has only what a review needs; a work overrides what it names", async (t) => {
  await t.test("keys that drove an agent are unknown", () => {
    const { root } = fixture({
      projectConfig: yaml([
        "budgets:", "  reviewRoundsPerWork: 6", "reviewTriage: off",
        "workers:", "  builder:", "    command: codex",
        "  verifier:", "    command: bash", "  reviewer:", "    command: sh",
      ]),
    });
    commit(root, "add the feature", { "src/feature.txt": "hello\n" });
    const refused = review(root);
    assert.equal(refused.status, 1);
    assert.match(refused.err, /run config delivery\/run-config\.yaml has 3 problem\(s\)/);
    assert.match(refused.err, /- budgets: unknown key/);
    assert.match(refused.err, /- reviewTriage: unknown key/);
    assert.match(refused.err, /- workers\.builder: unknown key/);
  });
  await t.test("a work's file is named when it is the one at fault", () => {
    const { root } = fixture({ workConfig: yaml(["repo: ../../..", "run: RUN-A", "allowedPaths: src"]) });
    commit(root, "add the feature", { "src/feature.txt": "hello\n" });
    const refused = review(root);
    assert.equal(refused.status, 1);
    assert.match(refused.err, /run config delivery\/work\/WORK-A\/run-config\.yaml has 3 problem\(s\)/);
    assert.match(refused.err, /- repo: unknown key/);
    assert.match(refused.err, /- run: unknown key/);
    assert.match(refused.err, /- allowedPaths: must be a list/);
  });
  await t.test("a verifier is required", () => {
    const { root } = fixture({ projectConfig: yaml(["workers:", "  reviewer:", "    command: sh"]) });
    commit(root, "add the feature", { "src/feature.txt": "hello\n" });
    const refused = review(root);
    assert.equal(refused.status, 1);
    assert.match(refused.err, /- workers\.verifier: required and missing/);
  });
  await t.test("a work swaps its verifier and keeps the project's reviewer", () => {
    const { root } = fixture({
      workConfig: yaml(["workers:", "  verifier:", "    command: bash", "    args:", "      - -lc", "      - test -f src/other.txt"]),
    });
    commit(root, "add the other file", { "src/other.txt": "hello\n", "findings.json": JSON.stringify({ findings: [P1] }) });
    const reviewed = review(root);
    assert.equal(reviewed.status, 0, reviewed.all);
    assert.match(reviewed.out, /step verify: SUCCEEDED/);
    assert.match(reviewed.out, /review found 1 blocking finding/);
  });
  await t.test("base: in the work's file names an earlier start", () => {
    const { root, base } = fixture();
    const before = git(root, ["rev-parse", `${base}~1`]);
    commit(root, "add the feature", { "src/feature.txt": "hello\n", [`delivery/work/${WORK}/run-config.yaml`]: yaml([`base: ${before}`]) });
    const reviewed = review(root);
    assert.equal(reviewed.status, 0, reviewed.all);
    assert.match(reviewed.out, new RegExp(`\\(changes since ${before.slice(0, 7)}\\)`));
  });
});

test("the reviewer is told where the change starts and which commit it saw last", () => {
  const { root, base } = fixture({
    workConfig: yaml([
      "workers:", "  reviewer:", "    command: node", "    args:", "      - tools/echo-input.mjs",
    ]),
  });
  // Reports its own input as a P3 finding, which blocks nothing.
  commit(root, "add a reviewer that reports its input", {
    "tools/echo-input.mjs": [
      'import { writeFileSync } from "node:fs";',
      "const input = JSON.parse(process.env.BUILDBEAT_INPUT);",
      'const summary = `base=${input.base} last=${input.lastReviewed?.candidate ?? "none"} work=${input.workArtifact.ref}`;',
      'writeFileSync(process.env.BUILDBEAT_OUTPUT, JSON.stringify({ findings: [{ severity: "P3", summary }] }));',
      "",
    ].join("\n"),
  });
  const first = commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  assert.equal(review(root).status, 0);
  commit(root, "polish", { "src/feature.txt": "hello!\n" });
  assert.equal(review(root).status, 0);
  const summaries = jsonl(root, "review-findings.jsonl").filter((row) => row.kind === "finding").map((row) => row.summary);
  assert.deepEqual(summaries, [
    `base=${base} last=none work=delivery/work/${WORK}/work.md`,
    `base=${base} last=${first} work=delivery/work/${WORK}/work.md`,
  ]);
});

test("the reviewer, not the verifier, is told which checks the project runs elsewhere", () => {
  const deferred = ["    deferred:", "      - name: browser tests", "        where: CI before the merge"];
  const { root } = fixture({
    projectConfig: yaml([
      "workers:", "  verifier:", "    command: node", "    args:", "      - tools/echo-input.mjs", ...deferred,
      "  reviewer:", "    command: node", "    args:", "      - tools/echo-input.mjs",
    ]),
  });
  // Each worker leaves what it was told about deferred checks beside the
  // run; the reviewer reports it as a P3 finding, which blocks nothing.
  commit(root, "add a worker that reports its input", {
    "tools/echo-input.mjs": [
      'import { writeFileSync } from "node:fs";',
      "const input = JSON.parse(process.env.BUILDBEAT_INPUT);",
      'const summary = `${input.step} deferred=${JSON.stringify(input.deferred ?? null)}`;',
      'if (input.step === "review") writeFileSync(process.env.BUILDBEAT_OUTPUT, JSON.stringify({ findings: [{ severity: "P3", summary }] }));',
      'else if (input.deferred !== undefined) process.exit(1);',
      "",
    ].join("\n"),
  });
  commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  const checked = cli(["check", "--repo", root, "--work", WORK]);
  assert.match(checked.out, /^ {2}left out of verify: browser tests \(CI before the merge\)$/m);
  const reviewed = review(root);
  assert.equal(reviewed.status, 0, reviewed.all);
  const summaries = jsonl(root, "review-findings.jsonl").filter((row) => row.kind === "finding").map((row) => row.summary);
  assert.deepEqual(summaries, ['review deferred=[{"name":"browser tests","where":"CI before the merge"}]']);
});

test("the commands of earlier versions are unknown commands", () => {
  const { root } = fixture();
  for (const old of ["run", "stop", "gc", "watch", "start", "resume", "overview", "inbox", "metrics", "approve", "reject", "findings", "doctor", "preflight", "events", "replay", "observe"]) {
    const result = cli([old, "--repo", root]);
    assert.equal(result.status, 2, old);
    assert.match(result.err, new RegExp(`^error: unknown command ${old}\\n\\nBuildBeat runtime`), old);
    assert.equal(result.out, "", old);
  }
  // Nothing was touched.
  assert.equal(existsSync(join(root, ".buildbeat")), false);
  assert.equal(cli([]).status, 0);
});

test("status sends a work of a reviewed repository to buildbeat review", () => {
  const { root } = fixture();
  const ready = stage(root);
  assert.equal(ready.stage, "READY_TO_RUN");
  assert.match(ready.next, /^commit the change, then buildbeat review --repo \S+ --work WORK-A$/);

  commit(root, "add the feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n" });
  const committed = stage(root);
  assert.equal(committed.stage, "COMMITTED");
  assert.match(committed.next, /^buildbeat review --repo \S+ --work WORK-A; or, if it is done, close it out: /);
});

// The released 5.5.0 runtime, taken from its tag: what a session that has
// not upgraded yet reads these records with. A shallow clone has no tag, and
// the test says so instead of passing.
function released() {
  try {
    git(ROOT, ["rev-parse", "--verify", "--quiet", "v5.5.0^{commit}"]);
  } catch {
    return null;
  }
  const dir = tempDir("bb-released-");
  // Through a file: tar may stop reading at the end-of-archive marker, and a
  // pipe still being written to then fails with EPIPE.
  const archive = join(tempDir("bb-released-tar-"), "runtime.tar");
  execFileSync("git", ["-C", ROOT, "archive", "-o", archive, "v5.5.0", "bin", "src", "package.json"]);
  execFileSync("tar", ["-x", "-f", archive, "-C", dir]);
  assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version, "5.5.0");
  return (args) => execFileSync("node", [join(dir, "bin", "buildbeat.js"), ...args], { encoding: "utf8" });
}

test("the released 5.5.0 reads what a review records: status, decisions and history", (t) => {
  const old = released();
  if (!old) {
    t.skip("tag v5.5.0 is not in this clone (a shallow checkout); run with full history");
    return;
  }
  const { root, base } = fixture();
  const first = commit(root, "add the feature\n\nWork: WORK-A", {
    "src/feature.txt": "helo\n",
    "findings.json": JSON.stringify({ findings: [P1] }),
  });
  assert.equal(review(root).status, 0);
  const row = (args = []) => JSON.parse(old(["status", "--repo", root, "--json", ...args])).works.find((item) => item.work === WORK);

  // A review still waiting, read from its ledger.
  const waiting = row();
  assert.equal(waiting.stage, "MERGE_DECISION");
  assert.equal(waiting.latest.id, "RUN-A-01");
  assert.equal(waiting.latest.candidate, first);
  assert.equal(waiting.openFindings, 1);

  // Superseded, then approved: run records and decision rows in Git.
  const second = commit(root, "fix the text\n\nWork: WORK-A", { "src/feature.txt": "hello\n", "findings.json": null });
  assert.equal(review(root).status, 0);
  assert.equal(decide(root, ["--action", "approve", "--candidate", second]).status, 0);
  // Only the records in Git from here on, as on another machine.
  execFileSync("rm", ["-rf", join(root, ".buildbeat")]);

  const approved = row(["--work", WORK]);
  assert.equal(approved.stage, "MERGED");
  assert.equal(approved.runs, 2);
  assert.equal(approved.latest.id, "RUN-A-02");
  assert.equal(approved.latest.status, "SUCCEEDED");
  assert.equal(approved.latest.candidate, second);
  assert.equal(approved.mergedCandidate, second);
  assert.equal(approved.cost.reviewRounds, 2);
  const merge = approved.decisions.find((item) => item.transition === "enter-wait-merge");
  assert.equal(merge.run, "RUN-A-02");
  assert.equal(merge.decision, "approved");
  assert.match(merge.who, /^owner \(person/);
  const text = old(["status", "--repo", root, "--work", WORK]);
  assert.match(text, /RUN-A-02 SUCCEEDED candidate \w{7} \(merged\)/);
  assert.match(text, /D-RUN-A-02-1 enter-wait-merge approved by owner/);

  // A line of the change traces back to the work through both runs' ranges.
  const trace = JSON.parse(old(["history", "--repo", root, "--path", "src/feature.txt", "--json"]));
  assert.equal(trace.untraced.lines, 0);
  assert.equal(trace.works.length, 1);
  assert.equal(trace.works[0].work, WORK);
  assert.equal(trace.works[0].lines, 1);
  assert.equal(trace.works[0].approved.run, "RUN-A-02");
  assert.equal(trace.works[0].approved.decisionRef, "D-RUN-A-02-1");
  const runs = JSON.parse(readFileSync(join(root, "delivery", "work", WORK, "runs", "RUN-A-02", "run-record.json"), "utf8"));
  assert.equal(runs.workspaces["RUN-A-02"].base, base);
});
