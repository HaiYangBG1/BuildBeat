// Verify and review of one commit at the same time: which of them may stop
// the other, what a rerun of the same commit does not repeat, and what a
// failed verify tells the session.

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { fingerprintFinding } from "../src/runtime/findings.js";
import { workMetrics } from "../src/runtime/metrics.js";
import { failureLines } from "../src/runtime/verify-log.js";
import { cli, commit, decide, fixture, git, jsonl, record, review, write, yaml } from "./support/review.js";
import { tempDir } from "./support/tmp.js";

const WORK = "WORK-A";
const P1 = { severity: "P1", summary: "the total ignores the filter", file: "src/feature.txt", line: 1 };
const RUNS = ".buildbeat/runtime/runs";

// Both commands are scripts beside the repository's files, outside Git, so a
// test can change what they do without changing the commit under review.
const CONFIG = yaml([
  "workers:",
  "  verifier:", "    command: sh", "    args:", "      - ../../../.git/verify.sh",
  "  reviewer:", "    command: sh", "    args:", "      - ../../../.git/reviewer.sh",
]);

function project({ verify, reviewer, extra = "" }) {
  const { root } = fixture({ prefix: "bb-parallel-", projectConfig: `${CONFIG}${extra}` });
  const scripts = (next) => {
    for (const [name, text] of Object.entries(next)) {
      writeFileSync(join(root, ".git", `${name}.sh`), `echo run >> ../../../.git/${name}.count\n${text}\n`);
    }
  };
  scripts({ verify, reviewer });
  const sha = commit(root, `add the feature\n\nWork: ${WORK}`, { "src/feature.txt": "hello\n" });
  const count = (name) => {
    const path = join(root, ".git", `${name}.count`);
    return existsSync(path) ? readFileSync(path, "utf8").split("\n").length - 1 : 0;
  };
  return { root, sha, scripts, count };
}

const report = (findings) => `printf '%s' '${JSON.stringify({ findings })}' > "$BUILDBEAT_OUTPUT"`;
const waitFor = (path) => `until [ -e ${path} ]; do sleep 0.05; done`;
const checkoutsLeft = (root) => git(root, ["worktree", "list", "--porcelain"]).split("\n\n").length - 1;

// Verify that would take ten minutes, with a child of its own.
const ENDLESS = "sleep 600 & echo $! > ../../child; touch ../../verifying; wait";
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

for (const mode of ["local", "pr"]) {
  test(`a blocking finding stops verify; with it dismissed, only verify runs again (approval: ${mode})`, () => {
    const { root, sha, scripts, count } = project({
      verify: ENDLESS,
      reviewer: `${waitFor("../../verifying")}\n${report([P1])}`,
      extra: `approval: ${mode}\n`,
    });
    const first = review(root);
    assert.equal(first.status, 0, first.all);
    assert.match(first.out, /status: WAITING_HUMAN/);
    assert.match(first.out, /step verify: CANCELLED \(attempts 1, stopped: the round was settled without it\)/);
    assert.match(first.out, /review found 1 blocking finding/);
    assert.match(first.out, /verify was stopped: this code is about to change/);
    // What it started is gone too, and so are both checkouts.
    assert.equal(alive(Number(readFileSync(join(root, ".buildbeat", "child"), "utf8"))), false);
    assert.equal(checkoutsLeft(root), 0);
    // A step that was stopped is no evidence and no broken tool.
    const state = JSON.parse(cli(["status", "--repo", root, "--run", "RUN-A-01", "--json"]).out).state;
    assert.deepEqual(state.evidence.map((item) => [item.kind, item.ref.split("/").at(-1)]), [["command", "review-1.log"], ["review", "review-1.json"]]);
    assert.equal(state.steps.verify.infraAttempts, 0);

    const dismissed = decide(root, WORK, ["--action", "dismiss", "--fingerprint", fingerprintFinding(P1), "--note", "wanted"]);
    assert.equal(dismissed.status, 0, dismissed.all);
    assert.match(JSON.parse(dismissed.out).next, /^buildbeat review --repo \S+ --work WORK-A --commit [0-9a-f]{40} {3}# the review stands, only verify runs$/);
    assert.equal(JSON.parse(dismissed.out).settledRun, undefined);
    const early = decide(root, WORK, ["--action", "approve", "--candidate", sha]);
    assert.equal(early.status, 1);
    assert.match(early.err, /verify was stopped when the review found something to fix/);

    scripts({ verify: "true" });
    const second = review(root);
    assert.equal(second.status, 0, second.all);
    assert.match(second.out, /the review of this commit in RUN-A-01 stands; only verify runs/);
    assert.equal(count("reviewer"), 1);
    assert.equal(count("verify"), 2);
    if (mode === "local") {
      const approved = decide(root, WORK, ["--action", "approve", "--candidate", sha]);
      assert.equal(approved.status, 0, approved.all);
    }
    // The record stands on its own: it carries the review, and whose it is.
    const run = record(root, WORK, "RUN-A-02");
    assert.equal(run.terminal.status, "SUCCEEDED");
    const reviewed = run.evidence.find((item) => item.kind === "review");
    assert.equal(reviewed.subject, sha);
    assert.equal(reviewed.reused.run, "RUN-A-01");
    commit(root, "records");
    const ready = cli(["check", "--repo", root, "--work", WORK, "--ready", "--reviewed"]);
    assert.equal(ready.status, 0, ready.all);
    // One review was made, so one round of findings; a stopped verify has no time.
    const metrics = workMetrics(root, WORK);
    assert.deepEqual(metrics.blockingPerRound, [1]);
    assert.equal(metrics.verifyMs.length, 1);
    assert.equal(metrics.verifyFailed, 0);
  });
}

test("a machine that cannot verify stops the review; a reviewer that breaks stops verify", () => {
  const slowReview = `touch ../../reviewing; sleep 600; ${report([])}`;
  const notReady = project({ verify: `${waitFor("../../reviewing")}; echo 'docker is not running'; exit 75`, reviewer: slowReview });
  const first = review(notReady.root);
  assert.equal(first.status, 1);
  assert.match(first.out, /terminal: CANCELLED \(worker infrastructure failure at verify: exit 75/);
  assert.match(first.out, /step review: CANCELLED \(attempts 1, stopped/);
  assert.match(first.out, /^ {2}\| docker is not running$/m);
  assert.equal(checkoutsLeft(notReady.root), 0);

  const broken = project({ verify: ENDLESS, reviewer: `${waitFor("../../verifying")}; exit 3` });
  const second = review(broken.root);
  assert.equal(second.status, 1);
  assert.match(second.out, /terminal: CANCELLED \(worker infrastructure failure at review: exit 3/);
  assert.match(second.out, /step verify: CANCELLED \(attempts 1, stopped/);
  // Nothing was reviewed, so the next try has both to do.
  broken.scripts({ verify: "true", reviewer: report([]) });
  assert.match(review(broken.root).out, /verified and reviewed with no blocking finding/);
  assert.equal(broken.count("reviewer"), 2);
});

test("a commit that fails verify still gets its review, and both are told at once", () => {
  const { root, sha } = project({
    verify: "echo '✖ total follows the filter (3ms)'; for i in $(seq 60); do echo \"line $i\"; done; echo 'npm error' >&2; exit 1",
    reviewer: `${waitFor("../../runtime/runs/RUN-A-01/logs/verify-1.log")}; ${report([P1])}`,
  });
  const result = review(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /terminal: FAILED \(verify failed \(exit 1\); the review found 1 blocking finding\(s\)\)/);
  assert.match(result.out, /^verify log \(\.buildbeat\/runtime\/runs\/RUN-A-01\/logs\/verify-1\.log\):$/m);
  assert.match(result.out, /^ {2}\| ✖ total follows the filter \(3ms\)$/m);
  assert.match(result.out, /^ {2}\| line 60\n {2}\| npm error$/m);
  assert.doesNotMatch(result.out, /^ {2}\| line 30$/m);
  assert.match(result.out, /^the review found something to fix as well:\n {2}\[P1 \w+\] src\/feature\.txt:1 the total ignores the filter$/m);
  assert.match(result.out, /next: fix it, commit, then buildbeat review \S+ \S+ --work WORK-A; if the log shows that the change is not the cause, run this one again: buildbeat review \S+ \S+ --work WORK-A --commit [0-9a-f]{40}$/m);
  assert.equal(jsonl(root, WORK, "review-findings.jsonl").length, 1);
  assert.equal(decide(root, WORK, ["--action", "approve", "--candidate", sha]).status, 1);
});

test("a commit that fails verify says too that its review was not done", () => {
  const { root, scripts, count } = project({
    verify: "exit 1",
    reviewer: `${waitFor("../../runtime/runs/RUN-A-01/logs/verify-1.log")}; echo '{}' > "$BUILDBEAT_OUTPUT"`,
  });
  const result = review(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /terminal: FAILED \(verify failed \(exit 1\); worker infrastructure failure at review: the reviewer's report has no "findings" list; a review that found nothing writes "findings": \[\]; not a candidate defect\)/);
  // No review was made, so none stands for the next run.
  assert.doesNotMatch(result.out, /the review stands/);
  scripts({ verify: "true", reviewer: report([]) });
  assert.match(review(root).out, /verified and reviewed with no blocking finding/);
  assert.equal(count("reviewer"), 2);
});

test("verify that failed and then passes on the same code is called not steady, and the review is not made twice", () => {
  const { root, scripts, count } = project({ verify: "exit 1", reviewer: report([]) });
  const failed = review(root);
  assert.match(failed.out, /run this one again: buildbeat review --repo \S+ --work WORK-A --commit [0-9a-f]{40} {3}# the review stands, only verify runs$/m);
  assert.doesNotMatch(failed.out, /not steady/);
  scripts({ verify: "true" });
  const passed = review(root);
  assert.equal(passed.status, 0, passed.all);
  assert.match(passed.out, /verify is not steady: it failed on the same code in RUN-A-01 \(\.buildbeat\/runtime\/runs\/RUN-A-01\/logs\/verify-1\.log\)/);
  assert.equal(count("reviewer"), 1);
  // The records committed in between change no code.
  commit(root, `records\n\nWork: ${WORK}`);
  scripts({ verify: "exit 1" });
  assert.match(review(root).out, /verify is not steady: it passed on the same code in RUN-A-02/);
  // A failure whose fix changed the code is an ordinary one.
  commit(root, `change\n\nWork: ${WORK}`, { "src/feature.txt": "hello again\n" });
  assert.match(review(root).out, /terminal: FAILED/);
  scripts({ verify: "true" });
  commit(root, `fix\n\nWork: ${WORK}`, { "src/feature.txt": "hello, fixed\n" });
  assert.doesNotMatch(review(root).out, /not steady/);
  const metrics = workMetrics(root, WORK);
  assert.equal(metrics.verifyFailed, 3);
  assert.equal(metrics.verifyUnsteady, 2);
  assert.match(cli(["status", "--repo", root, "--metrics"]).out, /verify failed, not the code +2 of 3 /);
});

test("a review stands only for the same commit, with nothing left open and its report as it was", () => {
  const { root, scripts, count } = project({ verify: "exit 1", reviewer: report([P1]) });
  review(root);
  // The finding is still open: the same commit is reviewed anew.
  review(root);
  assert.equal(count("reviewer"), 2);
  scripts({ reviewer: report([]) });
  review(root);
  assert.equal(count("reviewer"), 3);
  // Now it stands, unless somebody touched the report.
  const path = join(root, RUNS, "RUN-A-03", "outputs", "review-1.json");
  const kept = readFileSync(path, "utf8");
  writeFileSync(path, '{"findings": [], "note": "edited"}\n');
  review(root);
  assert.equal(count("reviewer"), 4);
  writeFileSync(path, kept);
  scripts({ verify: "true" });
  assert.match(review(root).out, /RUN-A-04 stands/);
  // Verified and reviewed once: asked again, both are done again.
  review(root);
  assert.equal(count("reviewer"), 5);
  // Another accepted description is another question.
  scripts({ verify: "exit 1" });
  write(root, `delivery/work/${WORK}/work.md`, "# Another feature\n");
  commit(root, `describe it anew\n\nWork: ${WORK}`);
  cli(["accept", "--repo", root, "--work", WORK, "--by", "owner", "--as", "human"]);
  review(root);
  assert.equal(count("reviewer"), 6);
});

test("a review whose P2 holds the approval does not stand while it is open (maxReviewSeverity: P3)", () => {
  const { root, sha, scripts, count } = project({ verify: "exit 1", reviewer: report([{ ...P1, severity: "P2" }]), extra: "maxReviewSeverity: P3\n" });
  const failed = review(root);
  assert.doesNotMatch(failed.out, /the review stands/);
  assert.match(failed.out, /^the review found something to fix as well:\n {2}\[P2 \w+\] src\/feature\.txt:1 /m);
  scripts({ verify: "true" });
  assert.match(review(root).out, /status: WAITING_HUMAN/);
  assert.equal(count("reviewer"), 2);
  assert.equal(decide(root, WORK, ["--action", "approve", "--candidate", sha]).status, 1);
});

test("a rerun of an earlier commit is named with it, and says whose review it uses", () => {
  const { root, sha, scripts, count } = project({ verify: "exit 1", reviewer: report([]) });
  review(root);
  review(root);
  // The session went on meanwhile; the hint still leads to the commit reviewed.
  commit(root, `more\n\nWork: ${WORK}`, { "src/feature.txt": "hello again\n" });
  scripts({ verify: "true" });
  assert.match(review(root).out, /terminal|WAITING_HUMAN/);
  assert.equal(count("reviewer"), 2);
  const again = review(root, WORK, ["--commit", sha]);
  assert.match(again.out, /of this commit in RUN-A-01 stands/, again.all);
  // Both failures were of this commit, with another one reviewed in between.
  assert.match(again.out, /not steady: it failed on the same code in RUN-A-02 /);
  assert.equal(workMetrics(root, WORK).verifyUnsteady, 2);
});

test("a verify that was corrected in the work's own config is not called unsteady", () => {
  const { root, scripts } = project({ verify: "exit 1", reviewer: report([]) });
  review(root);
  scripts({ verify: "true" });
  commit(root, `fix what verify runs\n\nWork: ${WORK}`, { [`delivery/work/${WORK}/run-config.yaml`]: "maxReviewSeverity: P2\n" });
  const passed = review(root);
  assert.equal(passed.status, 0, passed.all);
  assert.doesNotMatch(passed.out, /not steady/);
  assert.equal(workMetrics(root, WORK).verifyUnsteady, 0);
});

test("a review finished before the machine turned out not ready counts once", () => {
  const { root, scripts } = project({
    verify: `${waitFor("../../runtime/runs/RUN-A-01/outputs/review-1.json")}; sleep 1; exit 75`,
    reviewer: report([{ ...P1, severity: "P2" }]),
  });
  assert.match(review(root).out, /step review: SUCCEEDED/);
  assert.deepEqual(workMetrics(root, WORK).blockingPerRound, [0]);
  scripts({ verify: "true" });
  assert.match(review(root).out, /in RUN-A-01 stands/);
  const metrics = workMetrics(root, WORK);
  assert.deepEqual(metrics.blockingPerRound, [0]);
  assert.equal(metrics.severity.P2, 1);
});

test("what is already at the review checkout's path is not this run's to remove", () => {
  const { root } = project({ verify: "true", reviewer: report([]) });
  const path = join(root, ".buildbeat", "worktrees", "RUN-A-01-review");
  git(root, ["worktree", "add", "--detach", path, "HEAD"]);
  writeFileSync(join(path, "notes.txt"), "mine\n");
  assert.equal(review(root).status, 1);
  assert.equal(readFileSync(join(path, "notes.txt"), "utf8"), "mine\n");
  // Nor the next run's, which ends the one that could not start.
  assert.match(review(root).out, /ended RUN-A-01[\s\S]*WAITING_HUMAN/);
  assert.equal(readFileSync(join(path, "notes.txt"), "utf8"), "mine\n");
});

test("the reviewer and verify do not see what the other writes", () => {
  const { root } = project({
    verify: `mkdir -p .buildbeat && echo left > .buildbeat/left-by-verify; touch ../../verified; ${waitFor("../../reviewed")}`,
    reviewer: `${waitFor("../../verified")}; test ! -e .buildbeat/left-by-verify && ${report([])}; touch ../../reviewed`,
  });
  const result = review(root);
  assert.match(result.out, /verified and reviewed with no blocking finding/, result.all);
  assert.equal(checkoutsLeft(root), 0);
});

test("the end of a failed log is shown, after the lines further up that name the failure", () => {
  const path = join(tempDir("bb-log-"), "verify-1.log");
  const log = (out, err) => {
    writeFileSync(path, `command: x\nexitCode: 1\n--- stdout ---\n${out}\n--- stderr ---\n${err}`);
    return failureLines(path);
  };
  const filler = Array.from({ length: 50 }, (_, index) => `[INFO] ${index}`).join("\n");
  assert.deepEqual(log("", ""), []);
  assert.deepEqual(log("a\nb\n\n", "c\n"), ["a", "b", "c"]);
  const maven = log(`[ERROR] Tests run: 6, Failures: 1 <<< FAILURE! -- in StoreTest\n${filler}`, "");
  assert.deepEqual(maven.slice(0, 3), ["[ERROR] Tests run: 6, Failures: 1 <<< FAILURE! -- in StoreTest", "...", "[INFO] 20"]);
  assert.equal(maven.length, 32);
  // Named in what is shown anyway: not said twice. Colours are dropped.
  assert.deepEqual(log("\u001b[31m✖ total\u001b[39m\nmore\n✖ total", ""), ["✖ total", "more", "✖ total"]);
  assert.deepEqual(failureLines(join(path, "missing")), []);
});
