// WORK-CHECK-READY: `check --work <ID> --ready` says from the records a
// commit carries whether the work can go up for merge, with an exit code
// for a pre-push hook or the project's CI. Real incident: a session pushed
// and opened a pull request three minutes after its review stopped for the
// person's decision, with nothing approved and no records committed.

import assert from "node:assert/strict";
import test from "node:test";

import { PROJECT_CONFIG, cli, commit, decide, fixture, review, write, yaml } from "./support/review.js";

const WORK = "WORK-A";
const ready = (root, extra = []) => cli(["check", "--repo", root, "--work", WORK, "--ready", ...extra]);

// A work reviewed and waiting for the person's decision; returns the commit.
function reviewed(root) {
  const candidate = commit(root, "add the feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n" });
  const result = review(root);
  assert.equal(result.status, 0, result.all);
  return candidate;
}

function approve(root, candidate) {
  const result = decide(root, WORK, ["--action", "approve", "--candidate", candidate]);
  assert.equal(result.status, 0, result.all);
}

test("a work nobody approved is not ready, and says what comes next", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  let result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: \w{7} carries no approved review of WORK-A; buildbeat review --repo \S+ --work WORK-A, then have a person approve it and commit the records\n$/);

  // Reviewed, waiting for the decision, records committed: still not ready.
  reviewed(root);
  commit(root, "record the review of WORK-A");
  result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: \w{7} carries no approved review of WORK-A/);
});

test("an approved work whose records are committed is ready", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const candidate = reviewed(root);
  approve(root, candidate);

  // The approval is only in the checkout so far.
  let result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: \w{7} carries no approved review of WORK-A/);

  const records = commit(root, "record the review and approval of WORK-A");
  result = ready(root);
  assert.equal(result.status, 0, result.all);
  assert.equal(result.out, `ready: WORK-A approved ${candidate.slice(0, 7)} (RUN-A-01, reviewed) by owner; records committed at ${records.slice(0, 7)}\n`);

  // A record written since and not committed is reported.
  write(root, `delivery/work/${WORK}/notes.md`, "notes\n");
  result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: 1 record file\(s\) of WORK-A are not committed, e.g. delivery\/work\/WORK-A\/notes\.md; commit them\n$/);
});

test("after the approval only the work's own records may change", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const candidate = reviewed(root);
  approve(root, candidate);
  commit(root, "record the review and approval of WORK-A");
  commit(root, "add the result page of WORK-A", { [`delivery/work/${WORK}/notes.md`]: "notes\n" });
  assert.equal(ready(root).status, 0);

  commit(root, "touch something else", { "src/other.txt": "other\n" });
  const result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, new RegExp(`^not ready: \\w{7} changes 1 file\\(s\\) outside delivery/work/WORK-A/ after approved commit ${candidate.slice(0, 7)} \\(RUN-A-01\\), e\\.g\\. src/other\\.txt; buildbeat review --repo \\S+ --work WORK-A\\n$`));
});

test("--head checks another commit; a commit without the approval is not ready", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const candidate = reviewed(root);
  approve(root, candidate);
  const records = commit(root, "record the review and approval of WORK-A");
  assert.equal(ready(root, ["--head", records]).status, 0);
  // The approved commit itself does not carry the approval yet.
  const result = ready(root, ["--head", candidate]);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: \w{7} carries no approved review of WORK-A/);
  const bad = ready(root, ["--head", "no-such-commit"]);
  assert.equal(bad.status, 1);
  assert.match(bad.err, /^error: no-such-commit is not a commit in this repository$/m);
});

test("a work.md changed after the approval is not ready", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const candidate = reviewed(root);
  approve(root, candidate);
  commit(root, "record the review and approval of WORK-A");
  commit(root, "widen WORK-A", { [`delivery/work/${WORK}/work.md`]: "# Add the feature\n\n## Goal\nTwo feature files.\n" });
  const result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: work\.md at \w{7} is not the one approved in RUN-A-01; accept it again and buildbeat review/);
});

test("a rejection after the review is not ready", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  reviewed(root);
  assert.equal(decide(root, WORK, ["--action", "reject", "--reason", "not this way"]).status, 0);
  commit(root, "record the rejection of WORK-A");
  const result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: the latest decision on WORK-A at \w{7} is rejected \(RUN-A-01\); fix it in a new commit and buildbeat review/);
});

test("an approval of a verified, unreviewed commit is ready and says so", () => {
  const verifyOnly = yaml(PROJECT_CONFIG.trimEnd().split("\n").slice(0, 6));
  const { root } = fixture({ prefix: "bb-ready-", projectConfig: verifyOnly });
  const candidate = reviewed(root);
  approve(root, candidate);
  commit(root, "record the review and approval of WORK-A");
  const result = ready(root);
  assert.equal(result.status, 0, result.all);
  assert.match(result.out, /\(RUN-A-01, verified, not reviewed\)/);
});

test("--ready needs a work, and --head needs --ready", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const noWork = cli(["check", "--repo", root, "--ready"]);
  assert.equal(noWork.status, 1);
  assert.match(noWork.err, /^error: check --ready requires --work <WORK-ID>$/m);
  const headAlone = cli(["check", "--repo", root, "--head", "HEAD"]);
  assert.equal(headAlone.status, 1);
  assert.match(headAlone.err, /^error: --head goes with --ready$/m);
});
