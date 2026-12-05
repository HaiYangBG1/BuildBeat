// WORK-CHECK-READY: `check --work <ID> --ready` says from the records a
// commit carries whether the work can go up for merge, with an exit code
// for a pre-push hook or the project's CI. Real incident: a session pushed
// and opened a pull request three minutes after its review stopped for the
// person's decision, with nothing approved and no records committed.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { acceptWork } from "../src/runtime/decisions.js";
import { PROJECT_CONFIG, cli, commit, decide, fixture, git, review, write, yaml } from "./support/review.js";
import { tempDir } from "./support/tmp.js";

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
  commit(root, "record the acceptance of WORK-A");
  let result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: \w{7} carries no approved review of WORK-A; buildbeat review --repo \S+ --work WORK-A, then have a person approve it and commit the records\n$/);

  // Reviewed and waiting for the decision: sending it to review again would
  // supersede the waiting review, so the person is asked for instead.
  const candidate = reviewed(root);
  result = ready(root);
  assert.equal(result.status, 1);
  assert.equal(result.out, `not ready: review RUN-A-01 of WORK-A (${candidate.slice(0, 7)}) waits for a person's decision; buildbeat status --repo <repo-path> --work WORK-A shows what it needs, then commit the records of WORK-A\n`);
});

test("an approved work whose records are committed is ready", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const candidate = reviewed(root);
  approve(root, candidate);

  // The approval is only in the checkout so far.
  let result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: \d+ record file\(s\) of WORK-A are not committed/);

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

  // A change made and undone again is still in what gets pushed.
  commit(root, "touch something else", { "src/other.txt": "other\n" });
  commit(root, "undo it", { "src/other.txt": null });
  const result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, new RegExp(`^not ready: the commits after approved commit ${candidate.slice(0, 7)} \\(RUN-A-01\\) up to \\w{7} change 1 file\\(s\\) outside delivery/work/WORK-A/, e\\.g\\. src/other\\.txt; buildbeat review --repo \\S+ --work WORK-A\\n$`));
});

test("--head judges another commit, with the records the checkout carries", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const candidate = reviewed(root);
  approve(root, candidate);
  const records = commit(root, "record the review and approval of WORK-A");
  assert.equal(ready(root, ["--head", records]).status, 0);
  // The approved commit itself, its records committed on top of it.
  const result = ready(root, ["--head", candidate]);
  assert.equal(result.status, 0, result.all);
  assert.match(result.out, new RegExp(`records committed at ${records.slice(0, 7)}\\n$`));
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

test("only an approval of a review's final step counts; a torn decision line stops the check", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const head = commit(root, "add the feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n" });
  const decisions = join(root, "delivery", "work", WORK, "decisions.jsonl");
  const digest = `sha256:${createHash("sha256").update(readFileSync(join(root, "delivery", "work", WORK, "work.md"), "utf8")).digest("hex")}`;
  // An earlier version's approval of an intermediate step.
  appendFileSync(decisions, `${JSON.stringify({ run: "RUN-A-00", decision: "approved", transition: "enter-build", subject: { candidate: head, planDigest: digest } })}\n`);
  write(root, `delivery/work/${WORK}/runs/RUN-A-00/run-record.json`, "{}\n");
  commit(root, "an old intermediate approval");
  let result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: \w{7} carries no approved review of WORK-A/);

  appendFileSync(decisions, '{"run":"RUN-A-01","decision":"appro\n');
  commit(root, "a torn line");
  result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: line \d+ of delivery\/work\/WORK-A\/decisions\.jsonl at \w{7} is not a JSON record; restore it from Git history before going on\n$/);
});

test("a checkout with CRLF line ends in work.md is ready", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  commit(root, "check markdown out with CRLF", { ".gitattributes": "*.md text eol=crlf\n" });
  const path = `delivery/work/${WORK}/work.md`;
  rmSync(join(root, path));
  git(root, ["checkout", "--", path]);
  assert.match(readFileSync(join(root, path), "utf8"), /\r\n/);
  acceptWork(root, WORK, { by: "owner", as: "human" });
  const candidate = reviewed(root);
  approve(root, candidate);
  commit(root, "record the review and approval of WORK-A");
  const result = ready(root);
  assert.equal(result.status, 0, result.all);
});

test("a shallow clone without the approved commit says to fetch it", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const candidate = reviewed(root);
  approve(root, candidate);
  commit(root, "record the review and approval of WORK-A");
  const clone = join(tempDir("bb-ready-clone-"), "c");
  git(root, ["clone", "-q", "--depth", "1", `file://${root}`, clone]);
  const result = ready(clone);
  assert.equal(result.status, 1);
  assert.match(result.out, new RegExp(`^not ready: approved commit ${candidate.slice(0, 7)} \\(RUN-A-01\\) is not in this clone; fetch the history that holds it \\(a shallow CI checkout needs the full history, e\\.g\\. fetch-depth: 0\\)\\n$`));
});

test("a commit without work.md says what to do", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const result = cli(["check", "--repo", root, "--work", "WORK-Z", "--ready"]);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: \w{7} has no delivery\/work\/WORK-Z\/work\.md; commit the accepted work\.md, or check a commit that has it\n$/);
});

test("a pull request's merge preview with only the work's records after the approval is ready", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const main = git(root, ["rev-parse", "HEAD"]);
  git(root, ["switch", "-q", "-c", "work"]);
  const candidate = reviewed(root);
  approve(root, candidate);
  const records = commit(root, "record the review and approval of WORK-A");
  // What CI checks out for a pull request: main merged with its head.
  git(root, ["switch", "-q", "--detach", main]);
  git(root, ["merge", "-q", "--no-ff", "--no-edit", records]);
  const result = ready(root);
  assert.equal(result.status, 0, result.all);
});

test("a review waiting on another branch does not hold up an approved branch", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const candidate = reviewed(root);
  approve(root, candidate);
  const records = commit(root, "record the review and approval of WORK-A");
  git(root, ["switch", "-q", "-c", "experiment"]);
  commit(root, "try something\n\nWork: WORK-A", { "src/feature.txt": "tried\n" });
  assert.equal(review(root).status, 0);
  const result = ready(root, ["--head", records]);
  assert.equal(result.status, 0, result.all);
  // On the experiment itself the waiting review is what comes next.
  assert.match(ready(root).out, /^not ready: review RUN-A-02 of WORK-A \(\w{7}\) waits for a person's decision/);
});

test("an earlier version's adoption of a session's own changes is not an approval", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const head = commit(root, "add the feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n" });
  const digest = `sha256:${createHash("sha256").update(readFileSync(join(root, "delivery", "work", WORK, "work.md"), "utf8")).digest("hex")}`;
  appendFileSync(join(root, "delivery", "work", WORK, "decisions.jsonl"), `${JSON.stringify({ run: "RUN-A-00", decision: "approved", transition: "enter-wait-merge", adopted: head, subject: { candidate: head, planDigest: digest } })}\n`);
  write(root, `delivery/work/${WORK}/runs/RUN-A-00/run-record.json`, "{}\n");
  commit(root, "an old adoption");
  const result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /^not ready: \w{7} carries no approved review of WORK-A/);
});

test("a change made in a merge commit itself after the approval counts", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  git(root, ["switch", "-q", "-c", "work"]);
  const candidate = reviewed(root);
  approve(root, candidate);
  const records = commit(root, "record the review and approval of WORK-A");
  // A side line that touches only the work's records merges in cleanly...
  git(root, ["switch", "-q", "-c", "side", records]);
  commit(root, "a note", { [`delivery/work/${WORK}/notes.md`]: "notes\n" });
  git(root, ["switch", "-q", "work"]);
  git(root, ["merge", "-q", "--no-ff", "--no-commit", "side"]);
  // ...but the merge commit also carries code nobody reviewed.
  write(root, "src/feature.txt", "changed in the merge\n");
  git(root, ["add", "src/feature.txt"]);
  git(root, ["commit", "-q", "--no-edit"]);
  const result = ready(root);
  assert.equal(result.status, 1);
  assert.match(result.out, /outside delivery\/work\/WORK-A\/, e\.g\. src\/feature\.txt;/);
});

test("--head on another commit does not look at what the checkout left uncommitted", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  const candidate = reviewed(root);
  approve(root, candidate);
  const records = commit(root, "record the review and approval of WORK-A");
  git(root, ["switch", "-q", "-c", "experiment"]);
  commit(root, "try something", { "src/other.txt": "x\n" });
  write(root, `delivery/work/${WORK}/notes.md`, "notes\n");
  assert.equal(ready(root, ["--head", records]).status, 0);
  assert.match(ready(root).out, /^not ready: 1 record file\(s\) of WORK-A are not committed/);
});

test("merging two lines of records at once after the approval is still ready", () => {
  const { root } = fixture({ prefix: "bb-ready-" });
  git(root, ["switch", "-q", "-c", "work"]);
  const candidate = reviewed(root);
  approve(root, candidate);
  const records = commit(root, "record the review and approval of WORK-A");
  for (const name of ["one", "two"]) {
    git(root, ["switch", "-q", "-c", name, records]);
    commit(root, `note ${name}`, { [`delivery/work/${WORK}/${name}.md`]: `${name}\n` });
  }
  git(root, ["switch", "-q", "work"]);
  git(root, ["merge", "-q", "--no-edit", "one", "two"]);
  const result = ready(root);
  assert.equal(result.status, 0, result.all);
});
