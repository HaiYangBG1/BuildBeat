// Findings that hold nothing are named while the code has to change anyway,
// and are no reason to change it once the commit passed (#208).

import assert from "node:assert/strict";
import test from "node:test";

import { fingerprintFinding } from "../src/runtime/findings.js";
import { sayNext, sayReview } from "../src/review/report.js";
import { commit, decide, fixture, PROJECT_CONFIG, review } from "./support/review.js";

const P1 = { severity: "P1", summary: "loses the last row" };
const P2 = { severity: "P2", summary: "the name is misleading", file: "src/feature.txt", line: 1 };
const P3 = { severity: "P3", summary: "a typo in a comment" };
const OLD = { severity: "P2", summary: "was slow before", scope: "pre_existing" };

const TOGETHER = /^not blocking: (\d+) finding\(s\); fix the ones worth it in the same commit, later they take a round of their own:$/m;
const LEFT = /^not blocking: (\d+) finding\(s\) stay open, for the pull request \(buildbeat status --repo \S+ --work WORK-A --pr-body\); changing the code for them now takes another round of tests and review$/m;

let round = 0;
function send(root, findings, files = { "src/feature.txt": `try ${(round += 1)}\n` }) {
  commit(root, "change the feature", { ...files, "findings.json": JSON.stringify({ findings }) });
  return review(root).out;
}

for (const [mode, projectConfig, passed] of [
  ["local approval", PROJECT_CONFIG, /status: WAITING_HUMAN/],
  ["approval: pr", `approval: pr\n${PROJECT_CONFIG}`, /status: SUCCEEDED/],
]) {
  test(`${mode}: listed next to a blocking finding, only counted after a pass`, () => {
    const { root } = fixture({ projectConfig });
    const blocked = send(root, [P1, P2, OLD, P3]);
    assert.equal(blocked.match(TOGETHER)?.[1], "2", blocked);
    const listed = blocked.slice(blocked.search(TOGETHER));
    assert.match(listed, new RegExp(`\\n  \\[P2 ${fingerprintFinding(P2)}\\] src/feature\\.txt:1 the name is misleading\\n  \\[P3 \\S+\\] a typo in a comment\\n`));
    assert.doesNotMatch(listed, /loses the last row|was slow before/);
    assert.doesNotMatch(blocked, LEFT);

    const clean = send(root, [P2, P3]);
    assert.match(clean, passed);
    assert.equal(clean.match(LEFT)?.[1], "2", clean);
    assert.doesNotMatch(clean, TOGETHER);
    assert.doesNotMatch(clean, /a typo in a comment/);

    // A finding somebody ruled out is not brought up again.
    assert.equal(decide(root, "WORK-A", ["--fingerprint", fingerprintFinding(P2), "--action", "dismiss", "--reason", "the name is the domain's"]).status, 0);
    assert.equal(send(root, [P2, P3]).match(LEFT)?.[1], "1");
    assert.doesNotMatch(send(root, []), /not blocking/);
  });
}

test("a failed verify means the code changes: they are listed then too", () => {
  const { root } = fixture();
  const failed = send(root, [P2], { "src/other.txt": "no feature here\n" });
  assert.match(failed, /status: FAILED/);
  assert.equal(failed.match(TOGETHER)?.[1], "1", failed);
});

test("a project that also holds commits for P2 has them among the blocking ones", () => {
  const { root } = fixture({ projectConfig: `maxReviewSeverity: P3\n${PROJECT_CONFIG}` });
  const held = send(root, [P2, P3]);
  assert.equal(held.match(TOGETHER)?.[1], "1", held);
  assert.match(held.slice(held.search(TOGETHER)), /a typo in a comment/);
});

test("dismissing the last blocking finding settles the run and says the same", () => {
  const { root } = fixture({ projectConfig: `approval: pr\n${PROJECT_CONFIG}` });
  send(root, [P1, P2]);
  const ruled = JSON.parse(decide(root, "WORK-A", ["--fingerprint", fingerprintFinding(P1), "--action", "dismiss", "--note", "it cannot happen"]).out);
  assert.equal(ruled.settledRun, "RUN-A-01");
  assert.equal(ruled.note, "it cannot happen");
  assert.equal(ruled.notBlocking.match(LEFT)?.[1], "1", ruled.notBlocking);
});

test("what was there before is not among them, even once accepted", () => {
  const { root } = fixture();
  send(root, [OLD]);
  assert.equal(decide(root, "WORK-A", ["--fingerprint", fingerprintFinding(OLD), "--action", "accept"]).status, 0);
  assert.doesNotMatch(send(root, [OLD]), /^not blocking/m);
});

test("the self review says so with its next step", () => {
  const next = (minor) => {
    const said = [];
    sayReview((line) => said.push(line), { review: null, toReview: false, nothingNew: true, state: { minor, items: [], rounds: [{}] }, open: [{ id: 1, problem: "wrong" }] });
    sayNext((line) => said.push(line), { status: "must-fix", again: "buildbeat review", state: { minor } });
    return said.join("\n");
  };
  assert.match(next([{ problem: "a typo" }]), /minor: 1\n- a typo\n\nnext: fix them, with the minor ones worth it, and run buildbeat review;/);
  assert.match(next([]), /next: fix them and run buildbeat review;/);
});
