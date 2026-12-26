// A work that keeps passing and keeps being changed for findings that hold
// nothing: every second time in a row, `review` has the session ask (#221).

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { fingerprintFinding } from "../src/runtime/findings.js";
import { minorOnlyStreak } from "../src/runtime/work-cost.js";
import { cli, commit, decide, fixture, git, PROJECT_CONFIG, review, reviewWith, worker } from "./support/review.js";

const STOP = /^stop: (\d+) times in a row this work had passed, with only findings left that hold nothing, and was changed and sent again; before changing it again, show the user what is left and ask whether to go on or leave it for the pull request$/m;

let round = 0;
const minor = (severity = "P2") => ({ severity, summary: `could be better ${(round += 1)}` });
const change = (root) => commit(root, "change it", { "src/feature.txt": `try ${(round += 1)}\n` });
// One more change, reviewed with these findings.
async function send(root, findings, more = {}) {
  change(root);
  return reviewWith(root, "WORK-A", { findings, ...more });
}

for (const [mode, projectConfig] of [["local approval", PROJECT_CONFIG], ["approval: pr", `approval: pr\n${PROJECT_CONFIG}`]]) {
  test(`${mode}: every second time in a row it asks, and lists what is left`, () => {
    const { root } = fixture({ projectConfig });
    const outs = [];
    for (let n = 0; n <= 4; n += 1) {
      commit(root, "change it", {
        "src/feature.txt": `try ${n}\n`,
        "findings.json": JSON.stringify({ findings: [{ severity: "P2", summary: `could be better ${n}` }] }),
      });
      outs.push(review(root).out);
    }
    assert.deepEqual(outs.map((out) => out.match(STOP)?.[1] ?? null), [null, null, "2", null, "4"]);
    const [stop, count, finding] = outs[2].slice(outs[2].search(STOP)).split("\n");
    assert.match(stop, STOP);
    assert.match(count, /^not blocking: 1 finding\(s\) stay open/);
    assert.match(finding, /^ {2}\[P2 \S+\] could be better 2$/);
  });
}

test("a pass that leaves nothing asks nothing, and the next change starts again", async () => {
  const { root } = fixture();
  await send(root, [minor()]);
  await send(root, [minor()]);
  await send(root, []);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 0);
  // Nothing was left to fix, so this change is something else.
  await send(root, [minor()]);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 0);
  await send(root, [minor()]);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 1);
});

test("a round that had to be fixed starts the count again; a broken tool does not count", async () => {
  const { root } = fixture();
  await send(root, [minor()]);
  await send(root, [minor()]);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 1);
  const broken = await send(root, null, { reviewer: worker({ exitCode: 3 }) });
  assert.equal(broken.state.terminal.status, "CANCELLED");
  assert.equal(minorOnlyStreak(root, "WORK-A"), 1);
  await send(root, [minor()]);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 2);

  await send(root, [{ severity: "P1", summary: "wrong" }, minor()]);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 0);
  await send(root, [minor()]);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 0);
  await send(root, [minor()]);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 1);

  await send(root, [minor()], { verifier: worker({ exitCode: 1 }) });
  assert.equal(minorOnlyStreak(root, "WORK-A"), 0);
  await send(root, [minor()]);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 0);
});

test("a commit a person rejected has to be changed: that is not for a minor finding", async () => {
  const { root } = fixture();
  await send(root, [minor()]);
  await send(root, [minor()]);
  assert.equal(decide(root, "WORK-A", ["--action", "reject", "--reason", "not what I want"]).status, 0);
  await send(root, [minor()]);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 0);
});

test("the same commit again, a merge of the mainline and a commit of records are no change", async () => {
  const { root } = fixture();
  await send(root, [minor()]);
  await send(root, [minor()]);
  await reviewWith(root, "WORK-A", { findings: [minor()] });
  assert.equal(minorOnlyStreak(root, "WORK-A"), 1);

  commit(root, "records", { "delivery/work/WORK-A/notes.md": "reviewed\n" });
  await reviewWith(root, "WORK-A", { findings: [minor()] });
  assert.equal(minorOnlyStreak(root, "WORK-A"), 1);

  commit(root, "more records");
  const here = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  git(root, ["switch", "-q", "-c", "mainline", "HEAD~2"]);
  commit(root, "somebody else's", { "src/other.txt": "x\n" });
  git(root, ["switch", "-q", here]);
  git(root, ["merge", "-q", "--no-edit", "mainline"]);
  await reviewWith(root, "WORK-A", { findings: [minor()] });
  assert.equal(minorOnlyStreak(root, "WORK-A"), 1);

  await send(root, [minor()]);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 2);
});

test("what was dismissed or there before is nothing left to fix", async () => {
  const { root } = fixture();
  const kept = minor();
  await send(root, [kept]);
  await send(root, [kept]);
  await send(root, [kept]);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 2);
  assert.equal(decide(root, "WORK-A", ["--fingerprint", fingerprintFinding(kept), "--action", "dismiss", "--note", "meant to be so"]).status, 0);
  assert.equal(minorOnlyStreak(root, "WORK-A"), 0);

  const { root: other } = fixture();
  for (let n = 0; n < 3; n += 1) {
    await send(other, [{ ...minor(), scope: "pre_existing" }]);
  }
  assert.equal(minorOnlyStreak(other, "WORK-A"), 0);
});

test("a project that holds commits for P2 counts by its own limit", async () => {
  const { root } = fixture();
  for (let n = 0; n < 3; n += 1) {
    await send(root, [minor("P2"), minor("P3")], { checks: { maxSeverity: "P3" } });
  }
  assert.equal(minorOnlyStreak(root, "WORK-A", { atMost: "P3" }), 0);
});

test("rounds whose runtime is gone are read from their run records", () => {
  const { root } = fixture({ projectConfig: `approval: pr\n${PROJECT_CONFIG}` });
  for (let n = 0; n < 2; n += 1) {
    commit(root, "change it", { "src/feature.txt": `try ${n}\n`, "findings.json": JSON.stringify({ findings: [minor()] }) });
    review(root);
  }
  rmSync(join(root, ".buildbeat"), { recursive: true, force: true });
  assert.equal(minorOnlyStreak(root, "WORK-A"), 1);
  change(root);
  assert.equal(cli(["review", "--repo", root, "--work", "WORK-A"]).out.match(STOP)?.[1], "2");
});
