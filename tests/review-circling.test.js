// Reviews that keep finding blocking problems: every third one in a row,
// `review` tells the session to stop and ask the user (WORK-REVIEW-CIRCLING).

import assert from "node:assert/strict";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { renderOverview } from "../src/runtime/overview.js";
import { computeWorkCost, reviewerReports } from "../src/runtime/work-cost.js";
import { cli, commit, decide, fixture, review, reviewWith, statusRow, worker, write } from "./support/review.js";

const STOP = /^stop: (\d+) reviews in a row found blocking problems; before fixing again, show the user where they keep coming from and ask whether to narrow the work, rule on the findings, or keep fixing$/m;

let round = 0;
// One more commit of the work that the fixture's reviewer finds a P1 in.
function blockingCommit(root, work) {
  round += 1;
  commit(root, `try ${round}\n\nWork: ${work}`, {
    "src/feature.txt": `try ${round}\n`,
    "findings.json": JSON.stringify({ findings: [{ severity: "P1", summary: `still wrong ${round}` }] }),
  });
}

const streakLine = (root, work) =>
  cli(["status", "--repo", root, "--work", work]).out.match(/^ {2}blocking streak: .*$/m)?.[0] ?? null;

test("every third blocking review in a row tells the session to stop and ask, with an escalation summary", () => {
  const { root, work } = fixture({ prefix: "bb-circling-" });
  assert.equal(statusRow(root, work).blockingStreak, 0);
  assert.equal(streakLine(root, work), null);

  for (let n = 1; n <= 6; n += 1) {
    blockingCommit(root, work);
    const out = review(root, work).all;
    if (n % 3 === 0) {
      assert.equal(out.match(STOP)?.[1], String(n), out);
      assert.match(out, /rule on a finding: buildbeat decide/, out);
    } else {
      assert.doesNotMatch(out, /^stop:/m, `round ${n}`);
    }
    assert.equal(statusRow(root, work).blockingStreak, n);
    assert.equal(streakLine(root, work), `  blocking streak: ${n} review${n === 1 ? "" : "s"} in a row found blocking problems`);
  }

  // Superseded runs are counted from their run records once their runtime
  // is gone; the latest one, still waiting, has only its ledger.
  const latest = statusRow(root, work).latest.id;
  const runsDir = join(root, ".buildbeat", "runtime", "runs");
  for (const entry of readdirSync(runsDir)) {
    if (entry !== latest) rmSync(join(runsDir, entry), { recursive: true, force: true });
  }
  assert.equal(computeWorkCost(root, work).blockingStreak, 6);
});

test("stop escalation highlights repeated structured anchors across rounds", () => {
  const { root, work } = fixture({ prefix: "bb-circling-anchor-" });
  for (let n = 1; n <= 3; n += 1) {
    commit(root, `anchor try ${n}\n\nWork: ${work}`, {
      "src/feature.txt": `line ${n}\n`,
      "findings.json": JSON.stringify({
        findings: [
          {
            severity: "P1",
            file: "src/feature.txt",
            line: 10 + n,
            category: "input-validation",
            scope: "new",
            summary: `still unvalidated in round ${n}`,
          },
        ],
      }),
    });
    const out = review(root, work).all;
    if (n === 3) {
      assert.equal(out.match(STOP)?.[1], "3", out);
      assert.match(out, /src\/feature\.txt:13 \(input-validation\) still unvalidated in round 3/, out);
      assert.match(out, /repeated anchor: src\/feature\.txt \(input-validation\) — 3 rounds/, out);
    }
  }
});

test("changes over 1000 lines outside the work folder print a non-blocking split advisory", () => {
  const { root, work } = fixture({ prefix: "bb-large-diff-" });
  // Work-folder records over 1000 lines do not trigger the code-diff advisory.
  commit(root, `notes\n\nWork: ${work}`, {
    [`delivery/work/${work}/notes.md`]: Array.from({ length: 1100 }, (_, i) => `note ${i}`).join("\n") + "\n",
    "src/feature.txt": "ok\n",
  });
  const smallOut = review(root, work);
  assert.equal(smallOut.status, 0, smallOut.all);
  assert.doesNotMatch(smallOut.out, /consider splitting it into sequential smaller works/);

  // Over 1000 lines of code triggers the advisory without blocking the review.
  commit(root, `large change\n\nWork: ${work}`, {
    "src/big.txt": Array.from({ length: 1050 }, (_, i) => `line ${i}`).join("\n") + "\n",
  });
  const bigOut = review(root, work);
  assert.equal(bigOut.status, 0, bigOut.all);
  assert.match(bigOut.out, /note: this work changes 1051 lines \(over 1000\); consider splitting it into sequential smaller works/);
  assert.match(bigOut.out, /status: WAITING_HUMAN/);
});

test("a round that reviewed nothing is skipped; a clean review ends the streak", async () => {
  const { root, work } = fixture({ prefix: "bb-circling-" });
  const p1 = [{ severity: "P1", summary: "wrong" }];
  for (let n = 0; n < 2; n += 1) {
    commit(root, `try\n\nWork: ${work}`, { "src/feature.txt": `try ${n}\n` });
    await reviewWith(root, work, { findings: p1 });
  }
  assert.equal(computeWorkCost(root, work).blockingStreak, 2);

  // Verification fails and the reviewer broke: nothing was reviewed, the
  // streak stands.
  commit(root, `broken\n\nWork: ${work}`, { "src/feature.txt": "broken\n" });
  const failed = await reviewWith(root, work, { verifier: worker({ exitCode: 1 }), reviewer: worker({ exitCode: 3 }) });
  assert.equal(failed.state.terminal.status, "FAILED");
  assert.equal(computeWorkCost(root, work).blockingStreak, 2);

  // The third blocking review after it still counts as the third.
  blockingCommit(root, work);
  assert.equal(review(root, work).all.match(STOP)?.[1], "3");

  // A review with no blocking finding ends it; the next one starts at 1.
  commit(root, `fixed\n\nWork: ${work}`, { "src/feature.txt": "fixed\n", "findings.json": null });
  assert.doesNotMatch(review(root, work).all, /^stop:/m);
  assert.equal(statusRow(root, work).blockingStreak, 0);
  assert.equal(streakLine(root, work), null);
  blockingCommit(root, work);
  review(root, work);
  assert.equal(statusRow(root, work).blockingStreak, 1);
});

test("only reviews the reviewer finished count: not a verifier's report, not a reviewer that timed out", async () => {
  const { root, work } = fixture({ prefix: "bb-circling-" });
  const p1 = [{ severity: "P1", summary: "wrong" }];
  for (let n = 0; n < 3; n += 1) {
    commit(root, `try\n\nWork: ${work}`, { "src/feature.txt": `try ${n}\n` });
    await reviewWith(root, work, { findings: p1 });
  }
  // The reviewer wrote a report, then timed out: the tooling broke.
  commit(root, `slow\n\nWork: ${work}`, { "src/feature.txt": "slow\n" });
  const slow = await reviewWith(root, work, { reviewer: worker({ timedOut: true, exitCode: null, envelope: { findings: p1 } }) });
  assert.equal(slow.state.terminal.status, "CANCELLED");
  assert.equal(computeWorkCost(root, work).blockingStreak, 3);

  // A verifier that reports findings is not the review: the clean review
  // after it ends the streak.
  commit(root, `clean\n\nWork: ${work}`, { "src/feature.txt": "clean\n" });
  await reviewWith(root, work, { verifier: worker({ envelope: { findings: p1 } }) });
  assert.equal(computeWorkCost(root, work).blockingStreak, 0);
});

test("an earlier version's runs are not counted", () => {
  const { root, work } = fixture({ prefix: "bb-circling-" });
  // A 5.x run (no pass: true) that reviewed three times within one run.
  write(root, `delivery/work/${work}/runs/RUN-A-01/run-record.json`, JSON.stringify({
    run: "RUN-A-01",
    work,
    terminal: { status: "STOPPED", reason: "stopped by a person" },
    startedAt: "2026-01-01T00:00:00.000Z",
    evidence: [1, 2, 3].map((n) => ({
      ref: `.buildbeat/runtime/runs/RUN-A-01/outputs/review-${n}.json`,
      kind: "review",
      status: "failed",
    })),
  }));
  assert.equal(computeWorkCost(root, work).blockingStreak, 0);
  blockingCommit(root, work);
  review(root, work);
  assert.equal(computeWorkCost(root, work).blockingStreak, 1);
});

test("a work past its decision does not show the streak", () => {
  const row = { work: "WORK-A", stage: "MERGE_DECISION", plan: { exists: true, accepted: true }, workArtifact: "work", runs: 3, blockingStreak: 3 };
  assert.match(renderOverview([row]), /^ {2}blocking streak: 3 reviews in a row found blocking problems$/m);
  assert.doesNotMatch(renderOverview([{ ...row, merged: true }]), /blocking streak/);
  assert.doesNotMatch(renderOverview([{ ...row, stage: "CLOSED" }]), /blocking streak/);
});

test("a review a person rejected still counts as a review without blocking findings", async () => {
  const { root, work } = fixture({ prefix: "bb-circling-" });
  const p1 = [{ severity: "P1", summary: "wrong" }];
  for (let n = 0; n < 4; n += 1) {
    commit(root, `try\n\nWork: ${work}`, { "src/feature.txt": `try ${n}\n` });
    await reviewWith(root, work, { findings: p1 });
  }
  commit(root, `clean\n\nWork: ${work}`, { "src/feature.txt": "clean\n" });
  await reviewWith(root, work);
  const rejected = decide(root, work, ["--action", "reject", "--reason", "not what I want"]);
  assert.equal(rejected.status, 0, rejected.all);
  assert.equal(computeWorkCost(root, work).blockingStreak, 0);
  blockingCommit(root, work);
  assert.doesNotMatch(review(root, work).all, /^stop:/m);
  assert.equal(computeWorkCost(root, work).blockingStreak, 1);
});

test("only the reviewer's reports are reviews", () => {
  const at = (ref, status) => ({ ref: `.buildbeat/runtime/runs/RUN-A-01/outputs/${ref}`, kind: "review", status });
  assert.deepEqual(
    reviewerReports([at("verify-1.json", "failed"), { ref: "logs/review-1.log", kind: "command", status: "passed" }, at("review-1.json", "passed")]).map((item) => item.ref),
    [".buildbeat/runtime/runs/RUN-A-01/outputs/review-1.json"],
  );
  assert.deepEqual(reviewerReports([at("verify-1.json", "failed")]), []);
});
