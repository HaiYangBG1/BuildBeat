// Optional pull-request workflow mode (WORK-PR-WORKFLOW): default stays pure
// local Git (`approval: local`), while projects that use pull requests can opt
// into `approval: pr`, verify readiness in CI via `check --ready --base`,
// render pure-local PR bodies via `status --work --pr-body`, and match
// normalized issue/PR references with `status --ref`.

import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";

import { loadReviewConfig, RunConfigError } from "../src/cli/review-config.js";
import { fingerprintFinding } from "../src/runtime/findings.js";
import { parseExternalRef, refMatches } from "../src/runtime/threads.js";
import { PROJECT_CONFIG, addWork, cli, commit, decide, fixture, git, jsonl, record, review, statusRow, write, yaml } from "./support/review.js";
import { tempDir } from "./support/tmp.js";

const WORK = "WORK-A";
const PR_CONFIG = `${PROJECT_CONFIG}approval: pr\n`;
const VERIFY_ONLY_PR_CONFIG = `${yaml(PROJECT_CONFIG.trimEnd().split("\n").slice(0, 6))}approval: pr\n`;

function minimalPng() {
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) {
      c ^= byte;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(Buffer.from([0, 255, 0, 0]));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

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

test("approval: pr completes clean reviews with approvals: [], stays MERGE_READY on feature branch, allows pre-merge closeout, and passes check --ready", () => {
  const { root } = fixture({ prefix: "bb-pr-clean-", projectConfig: PR_CONFIG });
  git(root, ["switch", "-q", "-c", "feat/issue-42-export"]);
  const candidate = commit(root, "add the feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n" });

  const rev = review(root);
  assert.equal(rev.status, 0, rev.all);
  assert.match(rev.out, /terminal: SUCCEEDED \(verified and reviewed; merge approval happens on the pull request\)/);
  assert.match(rev.out, /next: commit the records of WORK-A, run buildbeat check/);

  // Before merging into main, status on the feature branch stays MERGE_READY (not MERGED).
  const beforeMerge = statusRow(root, WORK, ["--work", WORK]);
  assert.equal(beforeMerge.stage, "MERGE_READY");
  assert.equal(beforeMerge.merged, false);
  assert.match(beforeMerge.next, /reviewed \w{7} \(approval on PR\) is not on main; open or merge the pull request/);
  assert.match(cli(["status", "--repo", root, "--work", WORK, "--pr-body"]).out, /\*\*Work\*\*: `WORK-A` \(`MERGE_READY`\)/);

  // No local merge approval row is written; run-record carries planDigest and empty approvals.
  const decisions = jsonl(root, WORK, "decisions.jsonl");
  assert.deepEqual(decisions.map((row) => row.transition), ["accept-work"]);
  const rec = record(root, WORK, "RUN-A-01");
  assert.equal(rec.terminal.status, "SUCCEEDED");
  assert.deepEqual(rec.approvals, []);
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

test("approval: pr blocks on P0/P1 findings, clears pendingHuman when dismissed, and catches reopened or uncommitted findings in CI", () => {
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

  // Dismissing the second blocking finding settles the waiting PR run and clears pendingHuman.
  const secondDismiss = decide(root, WORK, [
    "--action", "dismiss", "--fingerprint", fingerprintFinding(p1b), "--note", "closed on exit",
  ]);
  assert.equal(secondDismiss.status, 0, secondDismiss.all);
  assert.equal(JSON.parse(secondDismiss.out).settledRun, "RUN-A-01");
  const rec = record(root, WORK, "RUN-A-01");
  assert.equal(rec.terminal.status, "SUCCEEDED");
  assert.deepEqual(rec.approvals, []);
  const runJson = JSON.parse(cli(["status", "--repo", root, "--run", "RUN-A-01", "--json"]).out);
  assert.equal(runJson.state.pendingHuman, null);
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

test("check --ready in PR mode verifies screenshots, acceptance, evidence schema, committed adjudications, and newer findings", () => {
  // 1. UI project with requireScreenshot: true passes with real PNG and fails if screenshot evidence is stripped.
  const pngPath = join(tempDir("bb-pr-png-"), "screen.png");
  writeFileSync(pngPath, minimalPng());
  const uiConfig = yaml([
    "requireScreenshot: true",
    "approval: pr",
    "workers:",
    "  verifier:",
    "    command: bash",
    "    args:",
    "      - -lc",
    `      - test -f src/feature.txt && cp "${pngPath}" "$BUILDBEAT_SCREENSHOT_DIR/view.png"`,
    "  reviewer:",
    "    command: sh",
    "    args:",
    "      - tools/reviewer.sh",
  ]);
  const { root } = fixture({ prefix: "bb-pr-ui-", projectConfig: uiConfig });
  commit(root, "add ui feature\n\nWork: WORK-A", { "src/feature.txt": "ui\n" });
  assert.equal(review(root).status, 0);
  commit(root, "commit ui review records");
  let ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 0, ready.all);

  // Tamper: strip screenshot evidence or masquerade verify log as screenshot -> refused.
  const recPath = join(root, "delivery", "work", WORK, "runs", "RUN-A-01", "run-record.json");
  const originalRec = JSON.parse(readFileSync(recPath, "utf8"));
  const noShots = { ...originalRec, evidence: originalRec.evidence.filter((e) => e.kind !== "screenshot") };
  writeFileSync(recPath, `${JSON.stringify(noShots, null, 2)}\n`);
  commit(root, "strip screenshot evidence");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /has no screenshot evidence/);

  const fakeShotRef = {
    ...originalRec,
    evidence: originalRec.evidence.map((e) =>
      e.kind === "screenshot" ? { ...e, ref: ".buildbeat/runtime/runs/RUN-A-01/logs/verify-1.log" } : e,
    ),
  };
  writeFileSync(recPath, `${JSON.stringify(fakeShotRef, null, 2)}\n`);
  commit(root, "masquerade verify log as screenshot");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /has no screenshot evidence/);

  // Tamper: strip verify evidence -> refused.
  const noVerify = { ...originalRec, evidence: originalRec.evidence.filter((e) => e.kind !== "command") };
  writeFileSync(recPath, `${JSON.stringify(noVerify, null, 2)}\n`);
  commit(root, "strip verify evidence");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /has no passed L2\+ verify evidence/);

  // Tamper: downgrade verify grade to L1 -> refused.
  const lowGrade = {
    ...originalRec,
    evidence: originalRec.evidence.map((e) => (e.kind === "command" ? { ...e, grade: "L1" } : e)),
  };
  writeFileSync(recPath, `${JSON.stringify(lowGrade, null, 2)}\n`);
  commit(root, "downgrade verify grade to L1");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /has no passed L2\+ verify evidence/);

  // Tamper: malformed review evidence (missing digest / findings array / verify log as review ref / failed with empty findings) -> refused.
  const badReview = {
    ...originalRec,
    evidence: originalRec.evidence.map((e) => (e.kind === "review" ? { kind: "review", subject: e.subject } : e)),
  };
  writeFileSync(recPath, `${JSON.stringify(badReview, null, 2)}\n`);
  commit(root, "malform review evidence");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /has no valid review evidence/);

  // Independent checks: bad ref with valid digest, valid ref with bad digest, and failed review without P0/P1.
  const badReviewRef = {
    ...originalRec,
    evidence: originalRec.evidence.map((e) =>
      e.kind === "review" ? { ...e, ref: ".buildbeat/runtime/runs/RUN-A-01/logs/verify-1.log" } : e,
    ),
  };
  writeFileSync(recPath, `${JSON.stringify(badReviewRef, null, 2)}\n`);
  commit(root, "masquerade review ref only");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /has no valid review evidence/);

  const badReviewDigest = {
    ...originalRec,
    evidence: originalRec.evidence.map((e) =>
      e.kind === "review" ? { ...e, digest: "sha256:" } : e,
    ),
  };
  writeFileSync(recPath, `${JSON.stringify(badReviewDigest, null, 2)}\n`);
  commit(root, "empty review digest only");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /has no valid review evidence/);

  const p2OnlyFailedReview = {
    ...originalRec,
    evidence: originalRec.evidence.map((e) =>
      e.kind === "review" ? { ...e, status: "failed", findings: [{ severity: "P2", summary: "nit" }] } : e,
    ),
  };
  writeFileSync(recPath, `${JSON.stringify(p2OnlyFailedReview, null, 2)}\n`);
  commit(root, "failed review with only P2 finding");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /marks review failed without any P0\/P1 finding/);

  // Tamper: wrong work/run binding in run-record.json -> refused.
  const wrongWork = { ...originalRec, work: "WORK-OTHER" };
  writeFileSync(recPath, `${JSON.stringify(wrongWork, null, 2)}\n`);
  commit(root, "misbind run record");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /belongs to WORK-OTHER\/RUN-A-01, not WORK-A\/RUN-A-01/);

  // Restore valid record; tamper suppressedFingerprints without committed dismiss -> refused!
  const p1 = { severity: "P1", summary: "suppressed without committed ruling" };
  const fp = fingerprintFinding(p1);
  const fakeSuppressed = {
    ...originalRec,
    evidence: originalRec.evidence.map((e) =>
      e.kind === "review" ? { ...e, findings: [p1], suppressedFingerprints: [fp] } : e,
    ),
  };
  writeFileSync(recPath, `${JSON.stringify(fakeSuppressed, null, 2)}\n`);
  commit(root, "suppressed without review-findings dismissal");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /has 1 undismissed finding\(s\) more severe than P2/);

  // Restore clean record; a newer run (RUN-A-02) records even a P2 finding in review-findings.jsonl (e.g. stopped WAITING_HUMAN on re-raised P1 or tightened P3) without a run-record -> refused!
  writeFileSync(recPath, `${JSON.stringify(originalRec, null, 2)}\n`);
  const newerFp = fingerprintFinding({ severity: "P2", summary: "found in round 2" });
  write(
    root,
    `delivery/work/${WORK}/review-findings.jsonl`,
    `${JSON.stringify({ ts: "2099-01-01T00:00:00.000Z", kind: "finding", run: "RUN-A-02", severity: "P2", summary: "found in round 2", fingerprint: newerFp })}\n`,
  );
  commit(root, "commit newer round finding without run-record");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /newer review RUN-A-02 recorded findings/);
  // PR body on the same commit also flags PENDING_REVIEW (not MERGE_READY) and the newer uncompacted review!
  const stalePrBody = cli(["status", "--repo", root, "--work", WORK, "--pr-body"]).out;
  assert.match(stalePrBody, /PENDING_REVIEW \(uncommitted RUN-A-02\)/);
  assert.doesNotMatch(stalePrBody, /\(`MERGE_READY`\)/);
  assert.match(stalePrBody, /newer review `RUN-A-02`/);

  // Tightening work-level maxReviewSeverity from P2 to P3 blocks an existing open P2 from RUN-A-01!
  const p2 = { severity: "P2", summary: "tightened threshold blocker" };
  const p2Rec = {
    ...originalRec,
    evidence: originalRec.evidence.map((e) => (e.kind === "review" ? { ...e, findings: [p2] } : e)),
  };
  writeFileSync(recPath, `${JSON.stringify(p2Rec, null, 2)}\n`);
  write(
    root,
    `delivery/work/${WORK}/review-findings.jsonl`,
    `${JSON.stringify({ ts: "2026-12-15T00:00:00Z", kind: "finding", run: "RUN-A-01", severity: "P2", summary: p2.summary, fingerprint: fingerprintFinding(p2) })}\n`,
  );
  write(root, `delivery/work/${WORK}/run-config.yaml`, "maxReviewSeverity: P3\n");
  commit(root, "tighten work maxReviewSeverity to P3");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /RUN-A-01 has 1 undismissed finding\(s\) more severe than P3/);
  rmSync(join(root, "delivery", "work", WORK, "run-config.yaml"));
  writeFileSync(recPath, `${JSON.stringify(originalRec, null, 2)}\n`);

  // Restore findings; accept-work digest mismatch -> refused!
  write(root, `delivery/work/${WORK}/review-findings.jsonl`, "");
  const originalDecisions = readFileSync(join(root, "delivery", "work", WORK, "decisions.jsonl"), "utf8");
  write(
    root,
    `delivery/work/${WORK}/decisions.jsonl`,
    `${JSON.stringify({ ts: "2026-12-15T00:00:00Z", decisionRef: "A-WORK-A-1", decision: "approved", transition: "accept-work", subject: { artifact: "work", digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000" }, by: "owner" })}\n`,
  );
  commit(root, "mismatched accept-work digest");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /has no matching acceptance in delivery\/work\/WORK-A\/decisions\.jsonl/);

  // Restore acceptance; edit committed work.md so it no longer matches reviewed planDigest -> refused!
  write(root, `delivery/work/${WORK}/decisions.jsonl`, originalDecisions);
  write(root, `delivery/work/${WORK}/work.md`, "# Edited after review\n");
  commit(root, "edit work.md after review");
  ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 1);
  assert.match(ready.out, /work\.md at \w{7} is not the one reviewed in RUN-A-01/);
});

test("check --ready --reviewed catches a P1 re-accepted after local merge approval", () => {
  const { root } = fixture({ prefix: "bb-pr-reopen-local-", projectConfig: PROJECT_CONFIG });
  const p1 = { severity: "P1", summary: "race on cache" };
  const fp = fingerprintFinding(p1);
  const sha = commit(root, "add feature\n\nWork: WORK-A", {
    "src/feature.txt": "hello\n",
    "findings.json": JSON.stringify({ findings: [p1] }),
  });
  assert.equal(review(root).status, 0);
  assert.equal(decide(root, WORK, ["--action", "dismiss", "--fingerprint", fp, "--note", "ok"]).status, 0);
  assert.equal(decide(root, WORK, ["--action", "approve", "--candidate", sha]).status, 0);
  commit(root, "commit approval and dismissal");
  assert.equal(cli(["check", "--repo", root, "--work", WORK, "--ready", "--reviewed"]).status, 0);

  // Re-open the P1 with accept -> --reviewed must block instead of bypassing via local approval!
  assert.equal(decide(root, WORK, ["--action", "accept", "--fingerprint", fp, "--note", "real bug"]).status, 0);
  commit(root, "reopen finding");
  const blocked = cli(["check", "--repo", root, "--work", WORK, "--ready", "--reviewed"]);
  assert.equal(blocked.status, 1);
  assert.match(blocked.out, /RUN-A-01 has 1 undismissed finding\(s\) more severe than P2/);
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

test("check --ready --base reads trusted approval mode from base, discovers changed works, and fails closed on deleted/missing work.md", () => {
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

  // Branch that deletes an existing work's work.md or commits records without work.md MUST NOT pass under --allow-no-work!
  git(root, ["switch", "-q", "-c", "delete-work-md", prMain]);
  commit(root, "delete work.md", { [`delivery/work/${WORK}/work.md`]: null });
  const deletedBlocked = cli(["check", "--repo", root, "--ready", "--base", prMain, "--allow-no-work"]);
  assert.equal(deletedBlocked.status, 1);
  assert.match(deletedBlocked.out, /has no delivery\/work\/WORK-A\/work\.md/);

  git(root, ["switch", "-q", "-c", "orphan-records", prMain]);
  commit(root, "records without work.md", { "delivery/work/WORK-ORPHAN/notes.md": "notes\n" });
  const orphanBlocked = cli(["check", "--repo", root, "--ready", "--base", prMain, "--allow-no-work"]);
  assert.equal(orphanBlocked.status, 1);
  assert.match(orphanBlocked.out, /has no delivery\/work\/WORK-ORPHAN\/work\.md/);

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

test("#187 verify-only lists the historical blockers until each is dismissed", () => {
  const config = "maxReviewSeverity: P3\n";
  const { root } = fixture({ prefix: "bb-pr-verify-history-", projectConfig: PR_CONFIG + config });
  git(root, ["switch", "-q", "-c", "feat/verify-history"]);
  const p1 = { severity: "P1", summary: "lost header" };
  const p2 = { severity: "P2", summary: "bad delimiter", scope: "pre_existing" };
  const legacy = { severity: "P1", summary: "old note", scope: "pre_existing" };
  const fp = fingerprintFinding;
  const status = (...args) => cli(["status", "--repo", root, "--work", WORK, ...args]).out;
  const rule = (finding, action) => {
    const result = decide(root, WORK, ["--action", action, "--fingerprint", fp(finding), "--note", "checked"]);
    assert.equal(result.status, 0, result.all);
  };
  commit(root, "report issues", {
    "src/feature.txt": "first",
    "findings.json": JSON.stringify({ findings: [{ ...p1, scope: "pre_existing" }, p1, p2, legacy] }),
  });
  assert.equal(review(root).status, 0);
  rule(p2, "accept");
  commit(root, "fix and review", { "src/feature.txt": "fixed", "findings.json": null });
  assert.equal(review(root).status, 0);
  assert.equal(statusRow(root, WORK).openFindings, 0);
  assert.doesNotMatch(status("--pr-body"), /Open blocking/);

  commit(root, "verify-only with failed verification", {
    "delivery/run-config.yaml": VERIFY_ONLY_PR_CONFIG + config,
    "src/feature.txt": null,
  });
  assert.equal(review(root).status, 1);
  assert.equal(statusRow(root, WORK).openFindings, 0);
  assert.doesNotMatch(status("--pr-body"), /Open blocking/);

  commit(root, "verification passes", { "src/feature.txt": "verified" });
  assert.equal(review(root).status, 0);
  const waiting = statusRow(root, WORK);
  assert.equal(waiting.latest.status, "WAITING_HUMAN");
  assert.equal(waiting.openFindings, 2);
  assert.deepEqual(waiting.findings.filter((item) => item.requiresDismissal).map((item) => item.fingerprint), [fp(p1), fp(p2)]);
  assert.match(status(), /not raised again.*dismissal required/);
  const body = status("--pr-body");
  assert.match(body, /Open blocking \(2\)/);
  assert.ok(body.includes(`[P1 ${fp(p1)}]`));
  assert.ok(body.includes(`[P2 ${fp(p2)}]`));
  assert.ok(!body.includes(fp(legacy)));

  rule(p1, "dismiss");
  assert.equal(statusRow(root, WORK).openFindings, 1);
  const remaining = status("--pr-body").split("**Adjudicated")[0];
  assert.match(remaining, /Open blocking \(1\)/);
  assert.ok(remaining.includes(fp(p2)));
  assert.ok(!remaining.includes(fp(p1)));
  rule(p2, "dismiss");
  const settled = statusRow(root, WORK);
  assert.equal(settled.latest.status, "SUCCEEDED");
  assert.equal(settled.openFindings, 0);
  assert.doesNotMatch(status("--pr-body"), /Open blocking/);
  commit(root, "commit records");
  const ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 0, ready.all);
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

test("status --work --pr-body renders evidence, maxReviewSeverity P3, Chinese human checks, result refs, deduplicated rulings, and redacts host paths", () => {
  const { root } = fixture({ prefix: "bb-pr-body-", projectConfig: PR_CONFIG, accept: false });
  write(root, `delivery/work/${WORK}/work.md`, [
    "# Export CSV safely",
    "",
    "## 目标",
    `Quote commas in /Users/alice/secret-project/export.js and ${root}/src/feature.txt.`,
    "",
    "## 起因",
    "- ref: https://github.com/example/ledger/issues/42",
    "- follows: WORK-BASE",
    "",
    "## 验收",
    "机器检查：npm test 全部通过。",
    "",
    "**由人确认：**",
    "",
    "- 用 Excel 打开导出文件核对列对齐。",
    "",
  ].join("\n"));
  commit(root, "describe WORK-A with refs and acceptance");
  assert.equal(cli(["accept", "--repo", root, "--work", WORK, "--by", "owner", "--as", "human"]).status, 0);

  const p1 = {
    severity: "P1",
    summary: "quote newlines in file:///Users/alice/project/src/index.js and /var/lib/jenkins/workspace/project/src/index.js and C:/Users/alice/source/index.ts",
    file: "C:\\Users\\alice\\source\\index.ts",
    line: 1,
  };
  const p2 = { severity: "P2", summary: "clarify variable name" };
  const sha = commit(root, "add export\n\nWork: WORK-A", {
    "src/feature.txt": "hello\n",
    "findings.json": JSON.stringify({ findings: [p1, p2] }),
  });
  assert.equal(review(root).status, 0);
  assert.equal(
    decide(root, WORK, ["--action", "dismiss", "--fingerprint", fingerprintFinding(p1), "--note", "检查 /tmp/out.csv，确认金额无误。"]).status,
    0,
  );
  // A real second review re-raises the same dismissed P1 (recording a reRaised row);
  // Adjudicated must still list that fingerprint once, not twice.
  const sha2 = commit(root, "touch comment\n\nWork: WORK-A", { "src/feature.txt": "hello\n// comment\n" });
  assert.equal(review(root).status, 0);
  write(
    root,
    `delivery/work/${WORK}/result.md`,
    "# WORK-A result\n\nExport quotes commas cleanly.\n\n- ref: example/ledger#99\n- related: WORK-FOLLOW\n\n## Written into the project\n- none\n",
  );
  assert.equal(decide(root, WORK, ["--action", "close"]).status, 0);
  commit(root, "commit records");

  const out = cli(["status", "--repo", root, "--work", WORK, "--pr-body"]);
  assert.equal(out.status, 0, out.all);
  assert.match(out.out, /## Summary\n\n\*\*WORK-A\*\*: Export CSV safely/);
  assert.match(out.out, /- Ref: https:\/\/github\.com\/example\/ledger\/issues\/42/);
  assert.match(out.out, /- Ref: example\/ledger#99/);
  assert.match(out.out, /- follows: `WORK-BASE`/);
  assert.match(out.out, /- related: `WORK-FOLLOW`/);
  assert.match(out.out, new RegExp(`\`RUN-A-02\` — \`SUCCEEDED\` on \`${sha2}\``));
  assert.match(out.out, /Verification\*\*: passed \(L2\)/);
  assert.match(out.out, /Approval\*\*: delegated to pull request review \(`approval: pr`\)/);
  assert.match(out.out, /Adjudicated \(1\)/);
  assert.match(out.out, /Non-blocking notes \(1\)/);
  assert.match(out.out, /## Close-out\n\nExport quotes commas cleanly\./);
  assert.match(out.out, /## Human Confirmation\n\n- \[ \] 用 Excel 打开导出文件核对列对齐。/);
  // Never leaks machine-local paths (Unix, file:///, CI /var/lib/, Windows), and preserves URLs & trailing CJK text.
  assert.equal(out.out.includes(root), false);
  assert.equal(out.out.includes("/Users/alice"), false);
  assert.equal(out.out.includes("file:///"), false);
  assert.equal(out.out.includes("/var/lib/jenkins"), false);
  assert.equal(out.out.includes("C:/Users/alice"), false);
  assert.equal(out.out.includes("/tmp/out.csv"), false);
  assert.match(out.out, /检查 <local-path>，确认金额无误。/);

  // maxReviewSeverity: P3 treats both open and accepted P2 as blocking, not passed / Non-blocking notes!
  const p3Config = `${PR_CONFIG}maxReviewSeverity: P3\n`;
  const { root: p3Root } = fixture({ prefix: "bb-pr-p3-", projectConfig: p3Config });
  const p2Blocker = { severity: "P2", summary: "missing validation" };
  commit(p3Root, "add feature\n\nWork: WORK-A", {
    "src/feature.txt": "hello\n",
    "findings.json": JSON.stringify({ findings: [p2Blocker] }),
  });
  assert.equal(review(p3Root).status, 0);
  const p3Body = cli(["status", "--repo", p3Root, "--work", WORK, "--pr-body"]).out;
  assert.match(p3Body, /blocked by 1 finding\(s\) above `P3`/);
  assert.match(p3Body, /Open blocking \(1\)/);
  assert.doesNotMatch(p3Body, /Non-blocking notes/);

  // Accepting the blocking P2 under P3 still keeps it blocking in Independent review!
  assert.equal(
    decide(p3Root, WORK, ["--action", "accept", "--fingerprint", fingerprintFinding(p2Blocker), "--note", "will fix"]).status,
    0,
  );
  const p3AcceptedBody = cli(["status", "--repo", p3Root, "--work", WORK, "--pr-body"]).out;
  assert.match(p3AcceptedBody, /blocked by 1 finding\(s\) above `P3`/);
  assert.match(p3AcceptedBody, /Open blocking \(1\)/);

  // Once fixed in round 2 (clean review), a later round 3 that fails verify before review must NOT revive the fixed P2!
  commit(p3Root, "fix validation\n\nWork: WORK-A", { "findings.json": JSON.stringify({ findings: [] }) });
  assert.equal(review(p3Root).status, 0);
  commit(p3Root, "break verify\n\nWork: WORK-A", { "src/feature.txt": null });
  assert.equal(review(p3Root).status, 1);
  const afterFailBody = cli(["status", "--repo", p3Root, "--work", WORK, "--pr-body"]).out;
  assert.doesNotMatch(afterFailBody, /Open blocking/);

  // Failed verify in PR mode does not claim waiting for findings or verified!
  const { root: failRoot } = fixture({ prefix: "bb-pr-fail-", projectConfig: VERIFY_ONLY_PR_CONFIG });
  commit(failRoot, "missing feature\n\nWork: WORK-A", { "src/other.txt": "x\n" });
  assert.equal(review(failRoot).status, 1);
  const failBody = cli(["status", "--repo", failRoot, "--work", WORK, "--pr-body"]).out;
  assert.match(failBody, /verification did not pass/);
  assert.match(failBody, /verification or scope check failed/);

  // Flag conflicts rejected cleanly (including --metrics --pr-body).
  assert.equal(cli(["status", "--repo", root, "--pr-body"]).status, 1);
  assert.equal(cli(["status", "--repo", root, "--work", WORK, "--pr-body", "--json"]).status, 1);
  assert.equal(cli(["status", "--repo", root, "--work", WORK, "--pr-body", "--metrics"]).status, 1);
});

test("status --ref matches normalized GitHub/GitLab issue and MR references without cross-repo or cross-host collisions", () => {
  assert.deepEqual(parseExternalRef("https://github.com/Acme/App/issues/12"), {
    host: "github.com", repo: "acme/app", kind: "issue", number: "12",
  });
  assert.deepEqual(parseExternalRef("Acme/App#12"), {
    host: null, repo: "acme/app", kind: "hash", number: "12",
  });
  assert.deepEqual(parseExternalRef("#012"), {
    host: null, repo: null, kind: "hash", number: "12",
  });
  assert.deepEqual(parseExternalRef("https://gitlab.example.com/team/sub/app/-/merge_requests/7"), {
    host: "gitlab.example.com", repo: "team/sub/app", kind: "mr", number: "7",
  });
  assert.deepEqual(parseExternalRef("team/sub/app!7"), {
    host: null, repo: "team/sub/app", kind: "mr", number: "7",
  });
  assert.deepEqual(parseExternalRef("!7"), {
    host: null, repo: null, kind: "mr", number: "7",
  });
  assert.equal(parseExternalRef("TASK-15"), null);

  assert.equal(refMatches("https://github.com/acme/app/issues/12", "acme/app#12"), true);
  assert.equal(refMatches("https://github.com/acme/app/issues/12", "#12"), true);
  assert.equal(refMatches("acme/app#12", "https://github.com/acme/app/issues/12"), true);
  assert.equal(refMatches("https://github.com/acme/app/issues/12", "https://gitlab.example.com/acme/app/issues/12"), false);
  assert.equal(refMatches("https://github.com/acme/app/issues/12", "other/repo#12"), false);
  assert.equal(refMatches("https://github.com/acme/app/issues/12", "https://github.com/acme/app/pull/12"), false);
  assert.equal(refMatches("https://github.com/acme/app/issues/120", "#12"), false);
  assert.equal(refMatches("#12", "acme/app#12"), false);
  assert.equal(refMatches("https://gitlab.example.com/team/sub/app/-/merge_requests/7", "team/sub/app!7"), true);
  assert.equal(refMatches("https://gitlab.example.com/team/sub/app/-/merge_requests/7", "!7"), true);
  assert.equal(refMatches("https://gitlab.example.com/team/sub/app/-/merge_requests/7", "other/app!7"), false);
  assert.equal(refMatches("https://gitlab.example.com/team/sub/app/-/merge_requests/7", "#7"), false);

  const root = tempDir("bb-pr-ref-");
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  commit(root, "init");
  mkdirSync(join(root, "delivery", "work", "WORK-GH"), { recursive: true });
  writeFileSync(join(root, "delivery", "work", "WORK-GH", "work.md"), "# GH work\n\n- ref: https://github.com/acme/app/issues/42\n");
  mkdirSync(join(root, "delivery", "work", "WORK-GL-ISSUE"), { recursive: true });
  writeFileSync(join(root, "delivery", "work", "WORK-GL-ISSUE", "work.md"), "# GL issue\n\n- ref: https://gitlab.example.com/acme/app/issues/42\n");
  mkdirSync(join(root, "delivery", "work", "WORK-GL-MR"), { recursive: true });
  writeFileSync(join(root, "delivery", "work", "WORK-GL-MR", "work.md"), "# GL MR\n\n- ref: https://gitlab.example.com/team/sub/app/-/merge_requests/7\n");
  mkdirSync(join(root, "delivery", "work", "WORK-GL-OTHER"), { recursive: true });
  writeFileSync(join(root, "delivery", "work", "WORK-GL-OTHER", "work.md"), "# GL other MR\n\n- ref: https://gitlab.example.com/team/other/app/-/merge_requests/7\n");

  // Full URL lookup isolates GitHub from self-hosted GitLab with same owner/repo and issue number.
  const ghOnly = JSON.parse(cli(["status", "--repo", root, "--ref", "https://github.com/acme/app/issues/42", "--json"]).out).works;
  assert.deepEqual(ghOnly.map((row) => row.work), ["WORK-GH"]);
  // Repo-qualified MR lookup (!7) isolates team/sub/app from team/other/app.
  const mrQualified = JSON.parse(cli(["status", "--repo", root, "--ref", "team/sub/app!7", "--json"]).out).works;
  assert.deepEqual(mrQualified.map((row) => row.work), ["WORK-GL-MR"]);
  // Bare !7 finds both MR works without matching #42 issues.
  const mrBare = JSON.parse(cli(["status", "--repo", root, "--ref", "!7", "--json"]).out).works;
  assert.deepEqual(mrBare.map((row) => row.work).sort(), ["WORK-GL-MR", "WORK-GL-OTHER"]);
});

test("status on mainline shows approval on PR cleanly for unmerged PR-mode work and transitions to MERGED once on mainline", () => {
  const { root } = fixture({ prefix: "bb-pr-status-", projectConfig: PR_CONFIG });
  git(root, ["switch", "-q", "-c", "feat/pr"]);
  commit(root, "add feature\n\nWork: WORK-A", { "src/feature.txt": "hello\n" });
  assert.equal(review(root).status, 0);
  commit(root, "commit records");

  // On the feature branch before merge -> MERGE_READY (not MERGED).
  assert.equal(statusRow(root, WORK, ["--work", WORK]).stage, "MERGE_READY");

  // On mainline before merge -> MERGE_READY with approval on PR tag.
  git(root, ["switch", "-q", "main"]);
  const row = statusRow(root, WORK, ["--work", WORK]);
  assert.equal(row.stage, "MERGE_READY");
  assert.equal(row.latest.approval, "pr");
  assert.match(row.next, /reviewed \w{7} \(approval on PR\) is not on main; open or merge the pull request/);
  const text = cli(["status", "--repo", root, "--work", WORK]).out;
  assert.match(text, /\(approval on PR\)/);

  // After merging the PR branch into main -> MERGED!
  git(root, ["merge", "-q", "--no-ff", "--no-edit", "feat/pr"]);
  const merged = statusRow(root, WORK, ["--work", WORK]);
  assert.equal(merged.stage, "MERGED");
  assert.equal(merged.merged, true);
  assert.equal(merged.next, `merged ${merged.latest.candidate.slice(0, 7)} (approval on PR)`);
  const afterMerge = cli(["status", "--repo", root, "--work", WORK]);
  assert.equal(afterMerge.status, 0, afterMerge.all);
  assert.match(afterMerge.out, /^  next: merged \w{7} \(approval on PR\)$/m);
  assert.doesNotMatch(afterMerge.out, /open or merge|result\.md|--action close/);

  // Staged merge: part 2 of the same work reviewed on a new feature branch stays MERGE_READY until merged!
  git(root, ["switch", "-q", "-c", "feat/pr-part-2"]);
  commit(root, "part 2\n\nWork: WORK-A", { "src/feature.txt": "hello v2\n" });
  assert.equal(review(root).status, 0);
  commit(root, "commit part 2 records");
  const part2 = statusRow(root, WORK, ["--work", WORK]);
  assert.equal(part2.stage, "MERGE_READY");
  assert.equal(part2.merged, false);

  // If part 2 later fails verification on the feature branch, status reports STOPPED_FAILED (not part 1's MERGED)!
  commit(root, "part 2 breaks verify\n\nWork: WORK-A", { "src/feature.txt": null });
  assert.equal(review(root).status, 1);
  const part2Failed = statusRow(root, WORK, ["--work", WORK]);
  assert.equal(part2Failed.stage, "STOPPED_FAILED");
  assert.equal(part2Failed.merged, false);
});

// Issue #181 acceptance: in PR mode, fixing a P1 in a new commit and re-reviewing
// reaches `ready:` without creating result.md or recording a close decision.
test("approval: pr reaches ready after fixing a P1 without result.md or close-out", () => {
  const { root } = fixture({ prefix: "bb-pr-fix-no-close-", projectConfig: PR_CONFIG });
  git(root, ["switch", "-q", "-c", "feat/pr-fix"]);
  const p1 = { severity: "P1", summary: "negative input unhandled" };

  commit(root, "initial change\n\nWork: WORK-A", {
    "src/feature.txt": "v1\n",
    "findings.json": JSON.stringify({ findings: [p1] }),
  });
  assert.equal(review(root).status, 0);
  assert.equal(statusRow(root, WORK).latest.status, "WAITING_HUMAN");

  // Fix the P1 in a new commit and re-review cleanly.
  const fixedSha = commit(root, "fix negative input\n\nWork: WORK-A", {
    "src/feature.txt": "v2\n",
    "findings.json": null,
  });
  assert.equal(review(root).status, 0);
  commit(root, "commit PR review records");

  const ready = cli(["check", "--repo", root, "--work", WORK, "--ready"]);
  assert.equal(ready.status, 0, ready.all);
  assert.match(ready.out, new RegExp(`^ready: WORK-A reviewed ${fixedSha.slice(0, 7)} \\(RUN-A-02, reviewed, approval on PR\\)`));
  assert.equal(existsSync(join(root, "delivery", "work", WORK, "result.md")), false);
  const decisions = jsonl(root, WORK, "decisions.jsonl");
  assert.equal(decisions.some((row) => row.transition === "close-work" || row.decision === "closed"), false);
});
