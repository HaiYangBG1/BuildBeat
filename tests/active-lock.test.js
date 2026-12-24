// One review runs in a repository at a time. A review that finds the
// repository busy says who holds it and records nothing.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { OrchestratorError } from "../src/runtime/orchestrator.js";
import { acquireLock, lockPathFor, releaseLock } from "../src/workspace/workspace-manager.js";
import { acceptWork } from "../src/runtime/decisions.js";
import { addWork, commit, fixture, git, reviewWith } from "./support/review.js";
import { tempDir } from "./support/tmp.js";

test("a review blocked by the repository lock names the process that holds it", async () => {
  // Real incident: a session waited 3h23m behind another work's run with
  // only "another run is active" to go on.
  const { root, work } = fixture({ prefix: "bb-lock-" });
  commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  acquireLock(root, "active-run", { repository: true });
  try {
    await assert.rejects(
      () => reviewWith(root, work),
      (error) =>
        error instanceof OrchestratorError &&
        /^another review is running in this repository; held by pid \d+ on \S+, acquired \S+.*; that process is still running: wait for it, or end it once you are sure it is stuck$/.test(error.message) &&
        error.message.includes(`pid ${process.pid} `) &&
        !error.message.includes(root),
    );
    // Nothing was recorded and no checkout was made.
    assert.equal(existsSync(join(root, ".buildbeat", "runtime", "runs")), false);
    assert.equal(existsSync(join(root, ".buildbeat", "worktrees")), false);
    assert.equal(git(root, ["branch", "--list", "run/*"]), "");
  } finally {
    releaseLock(root, "active-run", { repository: true });
  }
  // Once the holder is done the same review goes through.
  assert.equal((await reviewWith(root, work)).state.run.status, "WAITING_HUMAN");
});

// WORK-WORKTREE-LOCK: the git worktrees of one repository are one
// repository. Real incident: several sessions, each in its own worktree,
// reviewed at once; browser tests timed out under the load and a work
// failed verification three rounds in a row.
function secondWorktree(root) {
  const other = join(tempDir("bb-lock-wt-"), "b");
  git(root, ["worktree", "add", "-q", "-b", "other", other]);
  addWork(other, "WORK-B");
  commit(other, "add the other feature", { "src/feature.txt": "other\n" });
  return other;
}

test("a review in one worktree waits for no review in another worktree of the same repository", async () => {
  const { root } = fixture({ prefix: "bb-lock-" });
  const other = secondWorktree(root);
  acquireLock(root, "active-run", { repository: true });
  try {
    await assert.rejects(
      () => reviewWith(other, "WORK-B"),
      (error) =>
        error instanceof OrchestratorError &&
        /^another review is running in this repository; held by pid \d+ /.test(error.message),
    );
    assert.equal(existsSync(join(other, ".buildbeat", "runtime", "runs")), false);
    assert.equal(existsSync(join(other, ".buildbeat", "worktrees")), false);
    assert.equal(git(root, ["branch", "--list", "run/*"]), "");
  } finally {
    releaseLock(root, "active-run", { repository: true });
  }
  assert.equal((await reviewWith(other, "WORK-B")).state.run.status, "WAITING_HUMAN");
});

test("the repository locks are shared by its worktrees; a run's own lock stays in its checkout", () => {
  const { root } = fixture({ prefix: "bb-lock-" });
  const other = secondWorktree(root);
  for (const id of ["active-run", "@repo-git"]) {
    assert.equal(lockPathFor(other, id, { repository: true }), lockPathFor(root, id, { repository: true }));
  }
  assert.notEqual(lockPathFor(other, "RUN-B-01"), lockPathFor(root, "RUN-B-01"));
  assert.equal(lockPathFor(other, "RUN-B-01"), join(other, ".buildbeat", "runtime", "locks", "RUN-B-01.lock"));
  // Nothing of the repository's locks lands in a checkout.
  assert.ok(!lockPathFor(root, "active-run", { repository: true }).startsWith(join(root, ".buildbeat")));
});

test("a review from another worktree does not reuse a run number whose branch is still there", async () => {
  // A killed review leaves its run branch, shared by every worktree, while
  // its ledger stays in its own checkout: another worktree numbered its run
  // onto that branch and could not start.
  const { root, work } = fixture({ prefix: "bb-lock-" });
  const other = join(tempDir("bb-lock-wt-"), "b");
  git(root, ["worktree", "add", "-q", "-b", "other", other]);
  // A review in the first worktree was killed: its run branch is left,
  // and its ledger is in that worktree only.
  git(root, ["branch", "run/RUN-A-01"]);

  acceptWork(other, work, { by: "owner", as: "human" });
  commit(other, "add the feature here", { "src/feature.txt": "hello\n" });
  const second = await reviewWith(other, work);
  assert.equal(second.runId, "RUN-A-02");
  assert.equal(second.state.run.status, "WAITING_HUMAN");
});

test("a review killed in one worktree leaves the repository lock, and another worktree takes it over", async () => {
  const { root } = fixture({ prefix: "bb-lock-" });
  const other = secondWorktree(root);
  // What the killed review in the first worktree left: the shared lock,
  // owned by a process that is gone, and its run branch.
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const lock = lockPathFor(root, "active-run", { repository: true });
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: gone, host: hostname(), acquiredAt: "2026-01-01T00:00:00.000Z", command: "review" }));
  git(root, ["branch", "run/RUN-B-01"]);

  const result = await reviewWith(other, "WORK-B");
  assert.equal(result.runId, "RUN-B-02");
  assert.equal(result.state.run.status, "WAITING_HUMAN");
  assert.equal(existsSync(lock), false);
});
