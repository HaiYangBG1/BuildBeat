// Optional pull-request workflow mode (WORK-PR-WORKFLOW): default stays pure
// local Git (`approval: local`), while projects that use pull requests can opt
// into `approval: pr`, verify readiness in CI via `check --ready --base`,
// render pure-local PR bodies via `status --work --pr-body`, and match
// normalized issue/PR references with `status --ref`.

import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { loadReviewConfig, RunConfigError } from "../src/cli/review-config.js";
import { fingerprintFinding } from "../src/runtime/findings.js";
import { parseExternalRef, refMatches } from "../src/runtime/threads.js";
import { PROJECT_CONFIG, addWork, cli, commit, decide, fixture, git, jsonl, record, review, statusRow, write, yaml } from "./support/review.js";
import { tempDir } from "./support/tmp.js";

const WORK = "WORK-A";
const PR_CONFIG = `${PROJECT_CONFIG}approval: pr\n`;
const VERIFY_ONLY_PR_CONFIG = `${yaml(PROJECT_CONFIG.trimEnd().split("\n").slice(0, 6))}approval: pr\n`;

test("approval config defaults to local, accepts pr, and rejects invalid values", () => {
  const { root } = fixture({ prefix: "bb-pr-cfg-" });
  assert.equal(loadReviewConfig(root).approval, "local");
  assert.equal(loadReviewConfig(root).deliveryChecks.approval, undefined);

  write(root, "delivery/run-config.yaml", PR_CONFIG);
  const pr = loadReviewConfig(root);
  assert.equal(pr.approval, "pr");
  assert.equal(pr.deliveryChecks.approval, "pr");

  const checkOut = cli(["check", "--repo", root]);
  assert.equal(checkOut.status, 0, checkOut.all);
  assert.match(checkOut.out, /approval: pr \(merge approval happens on the pull request\)/);

  write(root, "delivery/run-config.yaml", `${PROJECT_CONFIG}approval: github\n`);
  assert.throws(
    () => loadReviewConfig(root),
    (error) => error instanceof RunConfigError && error.problems.includes("approval: must be local or pr"),
  );
});

test("approval: pr completes clean reviews with approvals: [], allows pre-merge closeout, and passes check --ready", () => {
  const { root } = fixture({ prefix: "bb-pr-clean-", projectConfig: PR_CONFIG });
  git(root, ["switch", "-q", "-c", "feat/issue-42-export"]);
  const candidate = commit(root, "add the feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n" });

  const rev = review(root);
  assert.equal(rev.status, 0, rev.all);
  assert.match(rev.out, /terminal: SUCCEEDED \(verified and reviewed; merge approval happens on the pull request\)/);
  assert.match(rev.out, /next: commit the records of WORK-A, run buildbeat check/);

  // No local merge approval row is written; run-record carries planDigest and empty approvals.
  const decisions = jsonl(root, WORK, "decisions.jsonl");
  assert.deepEqual(decisions.map((row) => row.transition), ["accept-work"]);
  const rec = record(root, WORK, "RUN-A-01");
  assert.equal(rec.terminal.status, "SUCCEEDED");
  assert.deepEqual(rec.approvals, []);
  const settledStatus = cli(["status", "--repo", root, "--work", WORK]).out;
  assert.doesNotMatch(settledStatus, /waiting enter-wait-merge/);
  assert.deepEqual(rec.decisions, []);
  assert.equal(rec.deliveryChecks.approval, "pr");
  assert.match(rec.planDigest, /^sha256:[0-9a-f]{64}$/);

  // Records are not committed yet -> check --ready refuses.
  let ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /^not ready: \d+ record file\(s\) of WORK-A are not committed/);

  // Close out on the PR branch before merging — no second closeout PR needed.
  write(root, `delivery/work/${WORK}/result.md`, "# WORK-A result\n\nAdded src/feature.txt for PR review.\n\n## Decided\n- Kept approval on PR.\n\n## Left over\n- none\n\n## Written into the project\n- none (fixture)\n");
  const closed = decide(root, WORK, ["--action", "close"]);
  assert.equal(closed.status, 0, closed.all);
  assert.match(closed.out, /closed WORK-A/);

  const tip = commit(root, "record review and closeout for WORK-A");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 0, ready.all);
  assert.equal(
    ready.out,
    `ready: WORK-A reviewed ${candidate.slice(0, 7)} (RUN-A-01, reviewed, approval on PR); records committed at ${tip.slice(0, 7)}\n`,
  );

  // Code edited after the reviewed commit fails readiness.
  commit(root, "sneak extra code", { "src/extra.txt": "nope\n" });
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /change 1 file\(s\) outside delivery\/work\/WORK-A\/, e\.g\. src\/extra\.txt/);
});

test("approval: pr blocks on P0/P1 findings and settles once dismissed by a person", () => {
  const { root } = fixture({ prefix: "bb-pr-block-", projectConfig: PR_CONFIG });
  const p1a = { severity: "P1", summary: "missing error check" };
  const p1b = { severity: "P1", summary: "leaked handle" };
  const candidate = commit(root, "add feature with issues\n\nWork: WORK-A", {
    "src/feature.txt": "hello\n",
    "findings.json": JSON.stringify({ findings: [p1a, p1b] }),
  });

  const rev = review(root);
  assert.equal(rev.status, 0, rev.all);
  assert.match(rev.out, /status: WAITING_HUMAN/);
  assert.match(rev.out, /dismissing every blocking finding settles this run for the pull request/);
  assert.equal(existsSync(join(root, "delivery", "work", WORK, "runs", "RUN-A-01", "run-record.json")), false);

  // Still waiting -> not ready.
  let ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /waits for a person's decision/);

  // Dismissing the first finding leaves one blocking -> does not settle yet.
  const firstDismiss = decide(root, WORK, [
    "--action", "dismiss", "--fingerprint", fingerprintFinding(p1a), "--note", "handled upstream",
  ]);
  assert.equal(firstDismiss.status, 0, firstDismiss.all);
  assert.equal(JSON.parse(firstDismiss.out).settledRun, undefined);
  assert.equal(existsSync(join(root, "delivery", "work", WORK, "runs", "RUN-A-01", "run-record.json")), false);

  // Dismissing the second blocking finding settles the waiting PR run.
  const secondDismiss = decide(root, WORK, [
    "--action", "dismiss", "--fingerprint", fingerprintFinding(p1b), "--note", "closed on exit",
  ]);
  assert.equal(secondDismiss.status, 0, secondDismiss.all);
  assert.equal(JSON.parse(secondDismiss.out).settledRun, "RUN-A-01");
  const rec = record(root, WORK, "RUN-A-01");
  assert.equal(rec.terminal.status, "SUCCEEDED");
  assert.deepEqual(rec.approvals, []);
  const settledStatus = cli(["status", "--repo", root, "--work", WORK]).out;
  assert.doesNotMatch(settledStatus, /waiting enter-wait-merge/);

  commit(root, "commit review records and adjudications");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 0, ready.all);
  assert.match(ready.out, new RegExp(`^ready: WORK-A reviewed ${candidate.slice(0, 7)} \\(RUN-A-01, reviewed, approval on PR\\)`));

  // Re-opening (accepting) a previously dismissed finding blocks check --ready again.
  const reopen = decide(root, WORK, [
    "--action", "accept", "--fingerprint", fingerprintFinding(p1b), "--note", "actually fix this",
  ]);
  assert.equal(reopen.status, 0, reopen.all);
  commit(root, "reopen finding");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /RUN-A-01 has 1 undismissed finding\(s\) more severe than P2/);
});

test("approval: pr refuses to settle on dismissal if work.md changed since review", () => {
  const { root } = fixture({ prefix: "bb-pr-stale-", projectConfig: PR_CONFIG });
  const p1 = { severity: "P1", summary: "needs check" };
  commit(root, "add feature\n\nWork: WORK-A", {
    "src/feature.txt": "hello\n",
    "findings.json": JSON.stringify({ findings: [p1] }),
  });
  assert.equal(review(root).status, 0);
  write(root, `delivery/work/${WORK}/work.md`, "# Edited scope\n");
  const dismissed = decide(root, WORK, [
    "--action", "dismiss", "--fingerprint", fingerprintFinding(p1), "--note", "ok",
  ]);
  assert.equal(dismissed.status, 0, dismissed.all);
  assert.equal(JSON.parse(dismissed.out).settledRun, undefined);
  assert.equal(existsSync(join(root, "delivery", "work", WORK, "runs", "RUN-A-01", "run-record.json")), false);
});

test("check --ready --base reads trusted approval mode from base and discovers changed works", () => {
  const { root } = fixture({ prefix: "bb-pr-base-", projectConfig: PROJECT_CONFIG });
  const mainTip = git(root, ["rev-parse", "HEAD"]);

  // A PR branch tries to switch local -> pr without base allowing it.
  git(root, ["switch", "-q", "-c", "sneaky-pr"]);
  commit(root, "switch approval to pr", { "delivery/run-config.yaml": PR_CONFIG });
  commit(root, "add feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n" });
  assert.equal(review(root).status, 0);
  commit(root, "commit pr review records");

  // With --base main (which is approval: local), the unapproved PR is rejected!
  const blocked = cli(["check", "--repo", root, "--ready", "--base", mainTip]);
  assert.equal(blocked.status, 1);
  assert.match(blocked.out, /not ready: \w{7} carries no approved review of WORK-A/);

  // Explicit --reviewed overrides when CI intentionally enforces review-only.
  const explicit = cli(["check", "--repo", root, "--ready", "--base", mainTip, "--reviewed"]);
  assert.equal(explicit.status, 0, explicit.all);
  assert.match(explicit.out, /^ready: WORK-A reviewed /);

  // When mainline itself has approval: pr, --base discovers changed works and passes.
  git(root, ["switch", "-q", "main"]);
  const prMain = commit(root, "enable pr approval on main", { "delivery/run-config.yaml": PR_CONFIG });

  // Branch with no work changes: fails closed by default, passes with --allow-no-work.
  git(root, ["switch", "-q", "-c", "small-doc-edit"]);
  commit(root, "edit readme", { "README.md": "hello\n" });
  const noWorkFail = cli(["check", "--repo", root, "--ready", "--base", prMain]);
  assert.equal(noWorkFail.status, 1);
  assert.match(noWorkFail.out, /^not ready: no delivery\/work\/<ID>\/work\.md changed between/);
  const noWorkAllow = cli(["check", "--repo", root, "--ready", "--base", prMain, "--allow-no-work"]);
  assert.equal(noWorkAllow.status, 0, noWorkAllow.all);
  assert.match(noWorkAllow.out, /^ready: no work changed between/);

  // Branch with one reviewed work passes; when a second unreviewed work is on
  // the branch too, WORK-B reports ready while WORK-C fails the overall check.
  git(root, ["switch", "-q", "-c", "two-works", prMain]);
  addWork(root, "WORK-B");
  commit(root, "implement WORK-B\n\nWork: WORK-B", { "src/feature.txt": "b\n" });
  assert.equal(review(root, "WORK-B").status, 0);
  commit(root, "commit WORK-B records");
  const oneReady = cli(["check", "--repo", root, "--ready", "--base", prMain]);
  assert.equal(oneReady.status, 0, oneReady.all);
  assert.match(oneReady.out, /^ready: WORK-B reviewed /);

  git(root, ["switch", "-q", "-c", "mixed-works", prMain]);
  addWork(root, "WORK-C");
  commit(root, "commit WORK-C acceptance");
  addWork(root, "WORK-B");
  commit(root, "implement WORK-B\n\nWork: WORK-B", { "src/feature.txt": "b\n" });
  assert.equal(review(root, "WORK-B").status, 0);
  commit(root, "commit WORK-B records");
  const mixed = cli(["check", "--repo", root, "--ready", "--base", prMain]);
  assert.equal(mixed.status, 1);
  assert.match(mixed.out, /^ready: WORK-B reviewed /m);
  assert.match(mixed.out, /^not ready: \w{7} carries no passing review of WORK-C/m);

  // A work on a PR branch can still tighten approval back to local even when main is pr.
  git(root, ["switch", "-q", "-c", "high-risk-local", prMain]);
  addWork(root, "WORK-STRICT", { workConfig: "approval: local\n" });
  commit(root, "implement WORK-STRICT\n\nWork: WORK-STRICT", { "src/feature.txt": "strict\n" });
  const strictReview = review(root, "WORK-STRICT");
  assert.equal(strictReview.status, 0, strictReview.all);
  assert.match(strictReview.out, /status: WAITING_HUMAN/);
  const strictBlocked = cli(["check", "--repo", root, "--ready", "--base", prMain]);
  assert.equal(strictBlocked.status, 1);
  assert.match(strictBlocked.out, /waits for a person's decision/);

  // Flag guards.
  assert.equal(cli(["check", "--repo", root, "--base", prMain]).status, 1);
  assert.equal(cli(["check", "--repo", root, "--reviewed"]).status, 1);
  assert.equal(cli(["check", "--repo", root, "--ready", "--work", "WORK-B", "--allow-no-work"]).status, 1);
});

test("verify-only in approval: pr labels verified, not reviewed and blocks on un-dismissed earlier findings", () => {
  const { root } = fixture({ prefix: "bb-pr-vo-", projectConfig: VERIFY_ONLY_PR_CONFIG });
  commit(root, "add feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n" });
  assert.equal(review(root).status, 0);
  commit(root, "commit verify-only records");
  const ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 0, ready.all);
  assert.match(ready.out, /\(RUN-A-01, verified, not reviewed, approval on PR\)/);

  // If an un-dismissed P1 exists in review-findings.jsonl, verify-only PR check fails closed.
  const fp = fingerprintFinding({ severity: "P1", summary: "unreviewed blocker" });
  appendFileSync(
    join(root, "delivery", "work", WORK, "review-findings.jsonl"),
    `${JSON.stringify({ ts: "2026-12-15T00:00:00Z", kind: "finding", severity: "P1", summary: "unreviewed blocker", fingerprint: fp })}\n`,
  );
  commit(root, "record finding");
  const blocked = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(blocked.status, 1);
  assert.match(blocked.out, /verify-only and 1 finding\(s\) of WORK-A more severe than P2 are not dismissed/);
});

test("status --work --pr-body renders pure-local Markdown with evidence, rulings, close-out, and human checks", () => {
  const { root } = fixture({ prefix: "bb-pr-body-", projectConfig: PR_CONFIG, accept: false });
  write(root, `delivery/work/${WORK}/work.md`, [
    "# Export CSV safely",
    "",
    "## Goal",
    "Quote fields that contain commas when exporting.",
    "",
    "## Why now",
    "- ref: https://github.com/example/ledger/issues/42",
    "- follows: WORK-BASE",
    "",
    "## Acceptance",
    "Checked by machine: npm test passes.",
    "Confirmed by a person:",
    "- Open the exported file in Excel and check column alignment.",
    "",
  ].join("\n"));
  commit(root, "describe WORK-A with refs and acceptance");
  assert.equal(cli(["accept", "--repo", root, "--work", WORK, "--by", "owner", "--as", "human"]).status, 0);

  const p1 = { severity: "P1", summary: "quote newlines too", file: "src/feature.txt", line: 1 };
  const p2 = { severity: "P2", summary: "clarify variable name" };
  const sha = commit(root, "add export\n\nWork: WORK-A", {
    "src/feature.txt": "hello\n",
    "findings.json": JSON.stringify({ findings: [p1, p2] }),
  });
  assert.equal(review(root).status, 0);
  assert.equal(
    decide(root, WORK, ["--action", "dismiss", "--fingerprint", fingerprintFinding(p1), "--note", "single-line values only"]).status,
    0,
  );
  write(root, `delivery/work/${WORK}/result.md`, "# WORK-A result\n\nExport quotes commas cleanly.\n\n## Written into the project\n- none\n");
  assert.equal(decide(root, WORK, ["--action", "close"]).status, 0);
  commit(root, "commit records");

  const out = cli(["status", "--repo", root, "--work", WORK, "--pr-body"]);
  assert.equal(out.status, 0, out.all);
  assert.match(out.out, /## Summary\n\n\*\*WORK-A\*\*: Export CSV safely/);
  assert.match(out.out, /Quote fields that contain commas/);
  assert.match(out.out, /- Ref: https:\/\/github\.com\/example\/ledger\/issues\/42/);
  assert.match(out.out, /- follows: `WORK-BASE`/);
  assert.match(out.out, new RegExp(`\`RUN-A-01\` — \`SUCCEEDED\` on \`${sha}\``));
  assert.match(out.out, /Verification\*\*: passed \(L2\)/);
  assert.match(out.out, /Approval\*\*: delegated to pull request review \(`approval: pr`\)/);
  assert.match(out.out, /Adjudicated \(1\)/);
  assert.match(out.out, /single-line values only/);
  assert.match(out.out, /Non-blocking notes \(1\)/);
  assert.match(out.out, /## Close-out\n\nExport quotes commas cleanly\./);
  assert.match(out.out, /## Human Confirmation\n\n- \[ \] Open the exported file in Excel/);
  // Never leaks machine-local temp directory paths.
  assert.equal(out.out.includes(root), false);

  // Flag conflicts rejected cleanly.
  assert.equal(cli(["status", "--repo", root, "--pr-body"]).status, 1);
  assert.equal(cli(["status", "--repo", root, "--work", WORK, "--pr-body", "--json"]).status, 1);
});

test("status --ref matches normalized GitHub/GitLab issue and PR references without cross-repo collisions", () => {
  assert.deepEqual(parseExternalRef("https://github.com/Acme/App/issues/12"), { repo: "acme/app", kind: "issue", number: "12" });
  assert.deepEqual(parseExternalRef("Acme/App#12"), { repo: "acme/app", kind: "hash", number: "12" });
  assert.deepEqual(parseExternalRef("#012"), { repo: null, kind: "hash", number: "12" });
  assert.deepEqual(parseExternalRef("https://gitlab.example.com/team/sub/app/-/merge_requests/7"), { repo: "team/sub/app", kind: "mr", number: "7" });
  assert.equal(parseExternalRef("TASK-15"), null);

  assert.equal(refMatches("https://github.com/acme/app/issues/12", "acme/app#12"), true);
  assert.equal(refMatches("https://github.com/acme/app/issues/12", "#12"), true);
  assert.equal(refMatches("acme/app#12", "https://github.com/acme/app/issues/12"), true);
  assert.equal(refMatches("https://github.com/acme/app/issues/12", "other/repo#12"), false);
  assert.equal(refMatches("https://github.com/acme/app/issues/12", "https://github.com/acme/app/pull/12"), false);
  assert.equal(refMatches("https://github.com/acme/app/issues/120", "#12"), false);
  assert.equal(refMatches("#12", "acme/app#12"), false);

  const root = tempDir("bb-pr-ref-");
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  commit(root, "init");
  mkdirSync(join(root, "delivery", "work", "WORK-GH"), { recursive: true });
  writeFileSync(join(root, "delivery", "work", "WORK-GH", "work.md"), "# GH work\n\n- ref: https://github.com/acme/app/issues/42\n");
  mkdirSync(join(root, "delivery", "work", "WORK-OTHER"), { recursive: true });
  writeFileSync(join(root, "delivery", "work", "WORK-OTHER", "work.md"), "# Other work\n\n- ref: https://github.com/acme/other/issues/42\n");

  const byQualified = JSON.parse(cli(["status", "--repo", root, "--ref", "acme/app#42", "--json"]).out).works;
  assert.deepEqual(byQualified.map((row) => row.work), ["WORK-GH"]);
  const byBare = JSON.parse(cli(["status", "--repo", root, "--ref", "#42", "--json"]).out).works;
  assert.deepEqual(byBare.map((row) => row.work).sort(), ["WORK-GH", "WORK-OTHER"]);
});

test("status on mainline shows approval on PR cleanly for unmerged PR-mode work", () => {
  const { root } = fixture({ prefix: "bb-pr-status-", projectConfig: PR_CONFIG });
  git(root, ["switch", "-q", "-c", "feat/pr"]);
  commit(root, "add feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n" });
  assert.equal(review(root).status, 0);
  commit(root, "commit records");
  git(root, ["switch", "-q", "main"]);

  const row = statusRow(root, WORK, ["--work", WORK]);
  assert.equal(row.stage, "MERGE_READY");
  assert.equal(row.latest.approval, "pr");
  assert.match(row.next, /reviewed \w{7} \(approval on PR\) is not on main; open or merge the pull request/);
  const text = cli(["status", "--repo", root, "--work", WORK]).out;
  assert.match(text, /\(approval on PR\)/);
});
