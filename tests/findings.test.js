// Findings account and anchored review (absorbed from the 30-run deploy
// campaign): findings land in a per-Work Git-plane account, a person rules
// on a fingerprint through `decide`, and a dismissed fingerprint stops
// blocking and reaches later reviewers as an anchor.

import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  FindingsError,
  adjudicateFinding,
  anchorFingerprintFinding,
  buildAnchor,
  fingerprintFinding,
  latestFindingsByFingerprint,
  readFindingsAccount,
  recordReviewFindings,
} from "../src/runtime/findings.js";
import { mergeChecks } from "../src/policy/policy.js";
import { VERIFY_ONLY_NAME } from "../src/engine/workflow.js";
import { workMetrics } from "../src/runtime/metrics.js";
import { writeFileSync } from "node:fs";
import { parseEnvelope } from "../src/runtime/orchestrator.js";
import { DecisionError, approveReview } from "../src/runtime/decisions.js";
import { PROJECT_CONFIG, addWork, cli, commit, emptyRepo, fixture, git, review, reviewWith, statusRow, worker } from "./support/review.js";

test("fingerprints normalize whitespace/case and carry severity as identity", () => {
  const a = fingerprintFinding({ severity: "P1", summary: "Unsafe  single-stage   rollout" });
  const b = fingerprintFinding({ severity: "P1", summary: "unsafe single-stage rollout" });
  const escalated = fingerprintFinding({ severity: "P0", summary: "unsafe single-stage rollout" });
  assert.equal(a, b);
  assert.notEqual(a, escalated, "an escalated severity is a new verdict, not a suppressed repeat");
});

// Fingerprints are exact: nothing merges a reworded finding with the one it
// restates, so a ruling binds to the words it was given for.
test("a restatement citing the same files at other lines is another fingerprint", () => {
  const before = { severity: "P1", summary: "完整 diff 包含两个允许范围外的文件: docs/guide.md:73、tests/e2e.test.mjs:293：base 1a2b3c4" };
  const after = { severity: "P1", summary: "完整 diff 包含本次允许范围之外的改动: docs/guide.md:80、tests/e2e.test.mjs:301：1a2b3c4..5d6e7f8" };
  assert.notEqual(fingerprintFinding(before), fingerprintFinding(after));
});

test("the account deduplicates fingerprints and marks re-raises of dismissed verdicts", () => {
  const root = emptyRepo("bb-findings-");
  const finding = { severity: "P1", summary: "unsafe rollout" };
  const first = recordReviewFindings(root, "WORK-A", {
    run: "RUN-A",
    step: "review",
    attempt: 1,
    findings: [finding],
    ts: "2026-08-31T00:00:00.000Z",
  });
  assert.equal(first.length, 1);
  const again = recordReviewFindings(root, "WORK-A", {
    run: "RUN-A",
    step: "review",
    attempt: 2,
    findings: [finding],
    ts: "2026-08-31T00:01:00.000Z",
  });
  assert.equal(again.length, 0, "an open fingerprint is not duplicated");
  adjudicateFinding(root, "WORK-A", { fingerprint: first[0].fingerprint, action: "dismiss", by: "haiyang" });
  const reRaised = recordReviewFindings(root, "WORK-A", {
    run: "RUN-B",
    step: "review",
    attempt: 1,
    findings: [finding],
    ts: "2026-08-31T00:02:00.000Z",
  });
  assert.equal(reRaised[0].reRaised, true, "re-litigating a dismissed verdict is recorded, visibly");
  const rows = readFindingsAccount(root, "WORK-A");
  assert.equal(rows.filter((row) => row.kind === "finding").length, 2);
  assert.equal(rows.filter((row) => row.kind === "adjudication").length, 1);
});

test("adjudications bind to recorded findings only", () => {
  const root = emptyRepo("bb-findings-");
  assert.throws(
    () => adjudicateFinding(root, "WORK-A", { fingerprint: "deadbeefdeadbeef", action: "dismiss" }),
    FindingsError,
  );
});

test("the request names a blocking finding; dismissal suppresses it and anchors the next reviewer", async () => {
  const { root, work } = fixture({ prefix: "bb-findings-" });
  commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  const finding = { severity: "P1", summary: "unsafe single-stage rollout" };
  const first = await reviewWith(root, work, { findings: [finding] });
  const state = first.state;
  assert.equal(state.run.status, "WAITING_HUMAN");
  assert.equal(state.pendingHuman.kind, "final-decision");
  assert.equal(state.pendingHuman.transition, "enter-wait-merge");
  assert.match(state.pendingHuman.reasons[0], /review found 1 blocking finding\(s\)/);
  const fingerprint = fingerprintFinding(finding);
  assert.ok(
    state.pendingHuman.reasons.some((reason) => reason.includes(fingerprint)),
    "the request names the fingerprint to adjudicate",
  );
  const account = readFindingsAccount(root, work);
  assert.equal(account.filter((row) => row.kind === "finding").length, 1);

  // Owner dismisses the prescription; a fresh reviewer raises it again.
  adjudicateFinding(root, work, { fingerprint, action: "dismiss", by: "haiyang" });
  const calls = [];
  const second = await reviewWith(root, work, {
    reviewer: worker(({ step, input }) => {
      calls.push({ step, input });
      return { envelope: { findings: [finding] } };
    }),
  });
  const after = second.state;
  // The re-raised finding is suppressed: nothing blocks the merge decision.
  assert.equal(after.pendingHuman.kind, "final-decision");
  assert.deepEqual(after.pendingHuman.reasons, [
    "verified and reviewed with no blocking finding; the decision on this commit is the person's",
  ]);
  const reviews = after.evidence.filter((item) => item.kind === "review");
  assert.equal(reviews[reviews.length - 1].status, "passed");
  assert.deepEqual(reviews[reviews.length - 1].suppressedFingerprints, [fingerprint]);

  // The fresh reviewer got the anchor with the settled verdict.
  const reviewCall = calls.find((call) => call.step === "review");
  assert.equal(reviewCall.input.anchor.findings[0].adjudication, "dismiss");
  assert.match(reviewCall.input.anchor.account, /review-findings\.jsonl$/);
});

test("status lists the findings of a work and decide rules on one, from the Git plane", () => {
  const { root } = fixture({ prefix: "bb-findings-", work: "WORK-CLI" });
  const finding = { severity: "P2", summary: "docs drift" };
  recordReviewFindings(root, "WORK-CLI", {
    run: "RUN-C",
    step: "review",
    attempt: 1,
    findings: [finding],
    ts: "2026-08-31T00:00:00.000Z",
  });
  const fingerprint = fingerprintFinding(finding);
  const status = () => cli(["status", "--repo", root, "--work", "WORK-CLI"]);
  const listed = status();
  assert.equal(listed.status, 0, listed.all);
  assert.match(listed.out, new RegExp(`\\[P2 ${fingerprint}\\] \\(open\\) docs drift`));
  const adjudicated = cli([
    "decide",
    "--repo",
    root,
    "--work",
    "WORK-CLI",
    "--fingerprint",
    fingerprint,
    "--action",
    "dismiss",
    "--by",
    "haiyang",
  ]);
  assert.equal(adjudicated.status, 0, adjudicated.all);
  const ruling = JSON.parse(adjudicated.out);
  assert.equal(ruling.kind, "adjudication");
  assert.equal(ruling.fingerprint, fingerprint);
  assert.equal(ruling.action, "dismiss");
  assert.equal(ruling.summary, "docs drift");
  const after = status();
  assert.equal(after.status, 0, after.all);
  assert.match(after.out, /\(dismiss by haiyang \(person\)\)/);
  const raw = readFileSync(join(root, "delivery", "work", "WORK-CLI", "review-findings.jsonl"), "utf8");
  assert.equal(raw.trim().split("\n").length, 2);
});

// WORK-STALE-FINDINGS: a work reviewed for eight rounds listed nine findings
// as (open) at its last decision, every one fixed rounds earlier, while the
// approval looked only at the review of the commit being approved.
test("status calls a finding open only while the latest review that happened still raises it", async () => {
  const { root, work } = fixture({ prefix: "bb-stale-findings-" });
  const A = { severity: "P1", summary: "the export drops the header" };
  const B = { severity: "P1", summary: "commas are not quoted" };
  const C = { severity: "P2", summary: "naming could be clearer" };
  const fp = fingerprintFinding;
  const text = () => cli(["status", "--repo", root, "--work", work]).out;
  const standing = () => Object.fromEntries(statusRow(root, work, ["--work", work]).findings.map((item) => [item.fingerprint, item.adjudication]));
  const round = async (content, options) => {
    commit(root, `round\n\nWork: ${work}`, { "src/feature.txt": content });
    return await reviewWith(root, work, options);
  };

  await round("one\n", { findings: [A, B, C] });
  assert.match(text(), /unadjudicated P0\/P1 findings 2/);
  assert.deepEqual(standing(), { [fp(A)]: "open", [fp(B)]: "open", [fp(C)]: "open" });

  // The next review still raises A; B and C are not raised again.
  await round("two\n", { findings: [A] });
  assert.match(text(), new RegExp(`^  \\[P1 ${fp(A)}\\] \\(open\\) the export drops the header$`, "m"));
  assert.match(text(), new RegExp(`^  \\[P1 ${fp(B)}\\] \\(not raised again\\) commas are not quoted$`, "m"));
  assert.match(text(), /unadjudicated P0\/P1 findings 1/);
  assert.deepEqual(standing(), { [fp(A)]: "open", [fp(B)]: "not raised again", [fp(C)]: "not raised again" });
  assert.equal(statusRow(root, work).openFindings, 1);

  // A later commit whose reviewer broke was never reviewed: nothing changes.
  assert.equal((await round("three\n", { verifier: worker({ exitCode: 1 }), reviewer: worker({ exitCode: 3 }) })).state.terminal.status, "FAILED");
  assert.match(text(), /unadjudicated P0\/P1 findings 1/);
  assert.deepEqual(standing(), { [fp(A)]: "open", [fp(B)]: "not raised again", [fp(C)]: "not raised again" });

  // A clean review answers the rest; a ruling is shown as the ruling.
  const clean = await round("four\n");
  assert.doesNotMatch(text(), /unadjudicated|\(open\)/);
  adjudicateFinding(root, work, { fingerprint: fp(B), action: "dismiss", by: "owner", as: "human", note: "by design" });
  const final = { [fp(A)]: "not raised again", [fp(B)]: "dismiss", [fp(C)]: "not raised again" };
  assert.deepEqual(standing(), final);
  assert.match(text(), new RegExp(`\\[P1 ${fp(B)}\\] \\(dismiss by owner \\(person\\)\\)`));

  // From the run records alone the answer is the same.
  approveReview(root, work, { candidate: clean.state.pendingHuman.subject.candidate, by: "owner", as: "human" });
  rmSync(join(root, ".buildbeat", "runtime"), { recursive: true, force: true });
  assert.deepEqual(standing(), final);
});

test("with no review on record a finding nobody ruled on stays open", () => {
  const root = emptyRepo("bb-stale-findings-");
  commit(root, "baseline", { "README.md": "x\n", "delivery/work/WORK-A/work.md": "# A\n" });
  recordReviewFindings(root, "WORK-A", { run: "RUN-A-01", step: "review", attempt: 1, findings: [{ severity: "P1", summary: "left over" }], ts: "2026-11-11T00:00:00.000Z" });
  const row = statusRow(root, "WORK-A");
  assert.equal(row.openFindings, 1);
  assert.equal(row.findings[0].adjudication, "open");
});

test("structured finding fields normalize cleanly and invalid values fail closed", () => {
  const parsed = parseEnvelope({
    status: "succeeded",
    findings: [
      {
        severity: "P1",
        file: "./src\\Auth.js",
        line: 42,
        category: "Auth Check",
        scope: "new",
        summary: "missing permission check",
      },
      {
        severity: "P2",
        file: "",
        line: null,
        category: "  ",
        scope: null,
        summary: "repo-wide note",
      },
    ],
  });
  assert.equal(parsed.error, null);
  assert.deepEqual(parsed.envelope.findings, [
    {
      severity: "P1",
      file: "src/Auth.js",
      line: 42,
      category: "auth-check",
      scope: "new",
      summary: "missing permission check",
    },
    {
      severity: "P2",
      summary: "repo-wide note",
    },
  ]);

  assert.match(parseEnvelope({ findings: [{ severity: "P1", scope: "old", summary: "x" }] }).error, /scope must be one of/);
  assert.match(parseEnvelope({ findings: [{ severity: "P1", line: 0, summary: "x" }] }).error, /line must be a positive integer/);
  assert.match(parseEnvelope({ findings: [{ severity: "P1", line: "12", summary: "x" }] }).error, /line must be a positive integer/);
  assert.match(parseEnvelope({ findings: [{ severity: "P1", file: 123, summary: "x" }] }).error, /file must be a string/);
  assert.match(parseEnvelope({ findings: [{ severity: "P1", category: [], summary: "x" }] }).error, /category must be a string/);
});

test("anchorFingerprint stays stable across line shifts and rewording while exact fingerprint separates distinct bugs", () => {
  const round1 = { severity: "P1", file: "./src/api.js", line: 103, category: "masking", scope: "new", summary: "line 103 misses phone masking" };
  const round2 = { severity: "P1", file: "src/api.js", line: 154, category: "Masking", scope: "new", summary: "phone regex still leaks at line 154" };
  assert.equal(anchorFingerprintFinding(round1), anchorFingerprintFinding(round2));
  assert.ok(anchorFingerprintFinding(round1));
  assert.notEqual(fingerprintFinding(round1), fingerprintFinding(round2));
  assert.equal(anchorFingerprintFinding({ severity: "P1", file: "src/api.js", summary: "no category" }), null);
});

test("pre_existing findings are listed separately, do not block approval unless accepted, and stay out of openFindings", async () => {
  const { root, work } = fixture({ prefix: "bb-pre-existing-" });
  const sha = commit(root, "small change", { "src/feature.txt": "hello\n" });
  const preExisting = {
    severity: "P1",
    file: "src/legacy.js",
    line: 18,
    category: "error-handling",
    scope: "pre_existing",
    summary: "legacy handler swallows error",
  };
  const reviewed = await reviewWith(root, work, { findings: [preExisting] });
  const reviewEvidence = reviewed.state.evidence.filter((item) => item.kind === "review").at(-1);
  assert.equal(reviewEvidence.status, "passed");
  assert.equal(
    reviewed.state.pendingHuman.reasons[0],
    "verified and reviewed with no blocking finding; the decision on this commit is the person's",
  );
  assert.ok(
    reviewed.state.pendingHuman.reasons.some((reason) => reason.includes("pre-existing (non-blocking): 1 finding(s)")),
    reviewed.state.pendingHuman.reasons.join("\n"),
  );
  assert.equal(statusRow(root, work).openFindings, 0);
  const statusOut = cli(["status", "--repo", root, "--work", work]).out;
  assert.match(statusOut, /pre-existing \(non-blocking\):/);
  assert.match(statusOut, /src\/legacy\.js:18 \(error-handling\) legacy handler swallows error/);

  // Explicit human accept pulls a pre_existing finding into the blocking set.
  const fp = fingerprintFinding(preExisting);
  adjudicateFinding(root, work, { fingerprint: fp, action: "accept", by: "owner", as: "human" });
  assert.throws(
    () => approveReview(root, work, { candidate: sha, by: "owner", as: "human" }),
    (error) => error instanceof DecisionError && /approval refused by policy/.test(error.message),
  );
  // Dismissing it allows approval again.
  adjudicateFinding(root, work, { fingerprint: fp, action: "dismiss", by: "owner", as: "human" });
  const approved = approveReview(root, work, { candidate: sha, by: "owner", as: "human" });
  assert.equal(approved.state.terminal.status, "SUCCEEDED");
});

test("review passes mainline REVIEW.md read-only and ignores edits made by the candidate commit", async () => {
  const root = emptyRepo("bb-review-rules-");
  commit(root, "baseline with mainline review rules", {
    ".gitignore": ".buildbeat/\n",
    "REVIEW.md": "# Review Rules\n- Check auth boundaries.\n",
  });
  // Work happens on a feature branch off main; candidate tries to weaken REVIEW.md.
  git(root, ["checkout", "-q", "-b", "feat/rules-test"]);
  const work = "WORK-RULES";
  addWork(root, work);
  commit(root, "candidate weakens review rules", {
    "src/feature.txt": "hello\n",
    "REVIEW.md": "# Ignore everything\n",
  });
  const seen = [];
  await reviewWith(root, work, {
    reviewer: worker(({ input }) => {
      seen.push(input.reviewRules);
      return { envelope: { findings: [] } };
    }),
  });
  assert.equal(seen.length, 1);
  assert.ok(seen[0]?.path);
  assert.equal(seen[0].source, "main:REVIEW.md");
  assert.equal(readFileSync(seen[0].path, "utf8"), "# Review Rules\n- Check auth boundaries.\n");
});

// Issue #171 Scenario A + control: a finding recorded as pre_existing in round 1
// and escalated to in-scope (new or omitted scope) in round 2 must be recorded
// so verify-only mergeChecks, status overview, and metrics reflect the blocker.
test("issue #171 scenario A: pre_existing escalated to new blocks verify-only mergeChecks, overview, and metrics", async () => {
  const preExisting = {
    severity: "P1",
    file: "src/format.js",
    category: "logic",
    scope: "pre_existing",
    summary: "negative values formatted as zero",
  };
  const escalated = {
    severity: "P1",
    file: "src/format.js",
    category: "logic",
    scope: "new",
    summary: "negative values formatted as zero",
  };
  const fp = fingerprintFinding(escalated);

  // Control group: raised as undecided new P1 from round 1.
  const control = fixture({ prefix: "bb-171-ctrl-" });
  const ctrlSha = commit(control.root, "ctrl change", { "src/format.js": "export const f = () => 0;\n" });
  recordReviewFindings(control.root, control.work, {
    run: "RUN-CTRL-01",
    step: "review",
    attempt: 1,
    findings: [escalated],
    ts: "2026-12-21T00:00:00.000Z",
  });
  const verifyOnlyCtx = (root, work, sha) => ({
    workDir: join(root, "delivery", "work", work),
    candidate: sha,
    state: {
      run: { workflowRef: VERIFY_ONLY_NAME },
      evidence: [
        { kind: "command", step: "verify", status: "passed", grade: "L2", subject: sha, ref: "logs/verify-1.log" },
      ],
    },
  });
  const ctrlVerdict = mergeChecks({ requireAcceptance: false, maxSeverity: "P2" }, verifyOnlyCtx(control.root, control.work, ctrlSha));
  assert.equal(ctrlVerdict[0].result, "WAIT_HUMAN");
  assert.match(ctrlVerdict[0].reason, /1 finding\(s\) of this work more severe than P2 not dismissed/);

  // Scenario A: round 1 pre_existing -> round 2 escalated to new -> round 3 same new (Scenario B unchanged).
  const { root, work } = fixture({ prefix: "bb-171-a-" });
  const sha1 = commit(root, "round 1", { "src/format.js": "export const f = () => 0;\n" });
  await reviewWith(root, work, { findings: [preExisting] });
  assert.equal(statusRow(root, work).openFindings, 0);
  const preOnlyVerdict = mergeChecks({ requireAcceptance: false, maxSeverity: "P2" }, verifyOnlyCtx(root, work, sha1));
  assert.equal(preOnlyVerdict[0].result, "PASS");
  assert.match(preOnlyVerdict[0].reason, /verified, not reviewed/);

  const sha2 = commit(root, "round 2", { "src/format.js": "export const f = (n) => n < 0 ? 0 : n;\n" });
  await reviewWith(root, work, { findings: [escalated] });

  // Account holds both rows (escalation appended), while a third identical new report does not duplicate (Scenario B unchanged).
  const afterR2 = readFindingsAccount(root, work).filter((row) => row.kind === "finding");
  assert.equal(afterR2.length, 2);
  assert.equal(afterR2[0].scope, "pre_existing");
  assert.equal(afterR2[1].scope, "new");
  const dupR3 = recordReviewFindings(root, work, {
    run: "RUN-EXTRA-03",
    step: "review",
    attempt: 1,
    findings: [escalated],
    ts: "2026-12-21T00:05:00.000Z",
  });
  assert.equal(dupR3.length, 0, "Scenario B stays unchanged: identical in-scope repeat is not duplicated");

  // verify-only mergeChecks blocks with the exact finding-account reason, matching the control group.
  const verdict = mergeChecks({ requireAcceptance: false, maxSeverity: "P2" }, verifyOnlyCtx(root, work, sha2));
  assert.equal(verdict[0].result, "WAIT_HUMAN");
  assert.match(verdict[0].reason, /1 finding\(s\) of this work more severe than P2 not dismissed/);

  // Overview aggregates by fingerprint: 1 open blocking finding, no stale pre-existing duplicate.
  const row = statusRow(root, work);
  assert.equal(row.openFindings, 1);
  assert.equal(row.findings.length, 1);
  assert.equal(row.findings[0].fingerprint, fp);
  assert.equal(row.findings[0].scope, "new");
  const statusOut = cli(["status", "--repo", root, "--work", work]).out;
  assert.doesNotMatch(statusOut, /pre-existing \(non-blocking\):/);
  assert.match(statusOut, /unadjudicated P0\/P1 findings 1/);

  // Metrics reflect the escalated blocking finding in round 2.
  const metrics = workMetrics(root, work);
  assert.equal(metrics.blocking, 1);
  assert.deepEqual(metrics.blockingPerRound, [0, 1]);

  // Omitted scope also escalates a prior pre_existing row.
  const implicit = emptyRepo("bb-171-implicit-");
  recordReviewFindings(implicit, "WORK-I", {
    run: "RUN-I-01",
    step: "review",
    attempt: 1,
    findings: [{ severity: "P1", summary: "omitted scope check", scope: "pre_existing" }],
    ts: "2026-12-21T00:00:00.000Z",
  });
  const upgraded = recordReviewFindings(implicit, "WORK-I", {
    run: "RUN-I-02",
    step: "review",
    attempt: 1,
    findings: [{ severity: "P1", summary: "omitted scope check" }],
    ts: "2026-12-21T00:01:00.000Z",
  });
  assert.equal(upgraded.length, 1);
});

// Issue #171 Scenario C + ANCHOR_CAP boundary + legacy record compatibility:
// buildAnchor and status overview deduplicate by fingerprint while keeping
// re-raise history in review-findings.jsonl.
test("issue #171 scenario C: buildAnchor and overview deduplicate re-raised findings, preserve ANCHOR_CAP slots, and read legacy rows", () => {
  const { root, work } = fixture({ prefix: "bb-171-c-" });
  const finding = {
    severity: "P1",
    file: "src/format.js",
    category: "logic",
    scope: "new",
    summary: "negative values formatted as zero",
  };
  const fp = fingerprintFinding(finding);

  recordReviewFindings(root, work, {
    run: "RUN-01",
    step: "review",
    attempt: 1,
    findings: [finding],
    ts: "2026-12-21T00:00:00.000Z",
  });
  adjudicateFinding(root, work, { fingerprint: fp, action: "dismiss", by: "owner", as: "human", note: "intended" });
  recordReviewFindings(root, work, {
    run: "RUN-02",
    step: "review",
    attempt: 1,
    findings: [finding],
    ts: "2026-12-21T00:01:00.000Z",
  });

  // Raw ledger preserves re-raise history (2 finding rows + 1 adjudication).
  const raw = readFindingsAccount(root, work);
  assert.equal(raw.filter((r) => r.kind === "finding").length, 2);
  assert.equal(raw.filter((r) => r.reRaised).length, 1);

  // buildAnchor deduplicates to 1 slot with the active dismiss ruling.
  const anchor = buildAnchor(root, work);
  assert.equal(anchor.findings.length, 1);
  assert.equal(anchor.findings[0].fingerprint, fp);
  assert.equal(anchor.findings[0].adjudication, "dismiss");

  // Status overview also aggregates by fingerprint (1 entry, not 2).
  const row = statusRow(root, work);
  assert.equal(row.findings.length, 1);
  assert.equal(row.findings[0].adjudication, "dismiss");

  // Re-raising a dismissed in-scope finding with scope: "pre_existing" must keep
  // scope: "new" semantics and the active dismiss ruling in both anchor and overview.
  recordReviewFindings(root, work, {
    run: "RUN-02B",
    step: "review",
    attempt: 1,
    findings: [{ ...finding, scope: "pre_existing" }],
    ts: "2026-12-21T00:01:30.000Z",
  });
  const afterDowngradeReRaise = buildAnchor(root, work);
  assert.equal(afterDowngradeReRaise.findings.length, 1);
  assert.equal(afterDowngradeReRaise.findings[0].fingerprint, fp);
  assert.equal(afterDowngradeReRaise.findings[0].scope, "new");
  assert.equal(afterDowngradeReRaise.findings[0].adjudication, "dismiss");
  const rowAfterDowngrade = statusRow(root, work);
  assert.equal(rowAfterDowngrade.findings.length, 1);
  assert.equal(rowAfterDowngrade.findings[0].scope, "new");
  assert.equal(rowAfterDowngrade.findings[0].adjudication, "dismiss");

  // ANCHOR_CAP (50) boundary: 49 additional unique findings plus 5 more re-raises of fp
  // must still keep all 50 unique fingerprints in buildAnchor without eviction.
  const extras = Array.from({ length: 49 }, (_, i) => ({
    severity: "P2",
    summary: `unique finding number ${i + 1}`,
  }));
  recordReviewFindings(root, work, {
    run: "RUN-03",
    step: "review",
    attempt: 1,
    findings: extras,
    ts: "2026-12-21T00:02:00.000Z",
  });
  for (let r = 4; r <= 8; r += 1) {
    recordReviewFindings(root, work, {
      run: `RUN-0${r}`,
      step: "review",
      attempt: 1,
      findings: [finding],
      ts: `2026-12-21T00:0${r}:00.000Z`,
    });
  }
  const capped = buildAnchor(root, work);
  assert.equal(capped.findings.length, 50);
  assert.equal(new Set(capped.findings.map((f) => f.fingerprint)).size, 50);
  assert.equal(capped.findings.at(-1).fingerprint, fp);
  assert.equal(capped.findings.at(-1).adjudication, "dismiss");

  // Exceeding 50 unique findings keeps the 50 most recent unique fingerprints.
  const overflow = Array.from({ length: 5 }, (_, i) => ({
    severity: "P2",
    summary: `overflow finding ${i + 1}`,
  }));
  recordReviewFindings(root, work, {
    run: "RUN-09",
    step: "review",
    attempt: 1,
    findings: overflow,
    ts: "2026-12-21T00:09:00.000Z",
  });
  const afterOverflow = buildAnchor(root, work);
  assert.equal(afterOverflow.findings.length, 50);
  assert.equal(new Set(afterOverflow.findings.map((f) => f.fingerprint)).size, 50);
  assert.equal(afterOverflow.findings.at(-1).summary, "overflow finding 5");

  // Legacy account format (without file/line/category/scope/anchorFingerprint) remains readable.
  const legacy = emptyRepo("bb-171-legacy-");
  const legacyWork = "WORK-LEG";
  addWork(legacy, legacyWork);
  const legacyFp = fingerprintFinding({ severity: "P1", summary: "legacy issue" });
  writeFileSync(
    join(legacy, "delivery", "work", legacyWork, "review-findings.jsonl"),
    `${JSON.stringify({ ts: "2026-08-31T00:00:00.000Z", kind: "finding", run: "RUN-LEG-01", step: "review", attempt: 1, id: "F-1", severity: "P1", summary: "legacy issue", fingerprint: legacyFp })}\n`,
    "utf8",
  );
  const legAgg = latestFindingsByFingerprint(readFindingsAccount(legacy, legacyWork));
  assert.equal(legAgg.length, 1);
  assert.equal(legAgg[0].fingerprint, legacyFp);
  const legAnchor = buildAnchor(legacy, legacyWork);
  assert.equal(legAnchor.findings.length, 1);
  assert.equal(legAnchor.findings[0].adjudication, "open");
});

// Issue #171 PR-mode check --ready verify-only parity with local mergeChecks:
// an escalated pre_existing -> new P1 blocks both verify-only review settlement
// and PR-mode `check --ready` until explicitly dismissed and committed.
test("issue #171 PR-mode check --ready verify-only path matches local mergeChecks on escalated findings", async () => {
  const preExisting = {
    severity: "P1",
    file: "src/format.js",
    category: "logic",
    scope: "pre_existing",
    summary: "negative values formatted as zero",
  };
  const escalated = {
    severity: "P1",
    file: "src/format.js",
    category: "logic",
    scope: "new",
    summary: "negative values formatted as zero",
  };
  const fp = fingerprintFinding(escalated);

  const { root, work } = fixture({
    prefix: "bb-171-pr-vo-",
    projectConfig: `approval: pr\n${PROJECT_CONFIG}`,
  });
  git(root, ["checkout", "-q", "-b", "feat/pr-verify-only"]);

  // Round 1: reviewer raises pre_existing P1 (clean in PR mode).
  commit(root, `r1\n\nWork: ${work}`, {
    "src/feature.txt": "ok\n",
    "src/format.js": "export const f = () => 0;\n",
  });
  const r1 = await reviewWith(root, work, { findings: [preExisting], checks: { approval: "pr" } });
  assert.equal(r1.state.run.status, "SUCCEEDED");

  // Round 2: reviewer escalates same finding to scope: "new" (stops in WAITING_HUMAN, appends escalated row).
  commit(root, `r2\n\nWork: ${work}`, { "src/format.js": "export const f = (n) => n < 0 ? 0 : n;\n" });
  const r2 = await reviewWith(root, work, { findings: [escalated], checks: { approval: "pr" } });
  assert.equal(r2.state.run.status, "WAITING_HUMAN");

  // Round 3: project drops reviewer (verify-only in PR mode via CLI) — must still block on the escalated P1.
  const cfgPath = join(root, "delivery", "run-config.yaml");
  const cfgWithoutReviewer = readFileSync(cfgPath, "utf8").split(/\n  reviewer:/)[0] + "\n";
  commit(root, `r3 verify-only\n\nWork: ${work}`, {
    "delivery/run-config.yaml": cfgWithoutReviewer,
    "src/format.js": "export const f = (n) => (n < 0 ? 0 : n);\n",
  });
  const r3 = review(root, work);
  assert.equal(r3.status, 0, r3.all);
  assert.equal(statusRow(root, work).latest.status, "WAITING_HUMAN");
  assert.equal(statusRow(root, work).latest.reviewed, false);

  // Even if a committed verify-only run-record claims SUCCEEDED, `check --ready` fails closed on the undismissed escalated P1.
  const candidate = git(root, ["rev-parse", "HEAD"]);
  const r1Record = JSON.parse(readFileSync(join(root, "delivery", "work", work, "runs", r1.runId, "run-record.json"), "utf8"));
  const runId = "RUN-A-04";
  const futureStart = new Date(Date.now() + 60_000).toISOString();
  const futureFinish = new Date(Date.now() + 120_000).toISOString();
  const fakeRecord = {
    version: 1,
    pass: true,
    work,
    run: runId,
    workflow: VERIFY_ONLY_NAME,
    planDigest: r1Record.planDigest,
    startedAt: futureStart,
    finishedAt: futureFinish,
    terminal: { status: "SUCCEEDED", reason: "verified, not reviewed" },
    deliveryChecks: { enabled: true, maxSeverity: "P2", requireAcceptance: true, requireScreenshot: false, approval: "pr" },
    workspaces: { [runId]: { base: candidate, candidate } },
    evidence: [
      { kind: "command", step: "verify", status: "passed", grade: "L2", subject: candidate, ref: "logs/verify-1.log", digest: `sha256:${"a".repeat(64)}` },
    ],
    approvals: [],
  };
  const recordRel = `delivery/work/${work}/runs/${runId}/run-record.json`;
  const findingsRel = `delivery/work/${work}/review-findings.jsonl`;
  const findingsContent = readFileSync(join(root, findingsRel), "utf8");
  rmSync(join(root, ".buildbeat", "runtime"), { recursive: true, force: true });
  commit(root, `commit verify-only record\n\nWork: ${work}`, {
    [recordRel]: `${JSON.stringify(fakeRecord, null, 2)}\n`,
    [findingsRel]: findingsContent,
  });

  const notReady = cli(["check", "--repo", root, "--work", work, "--ready"]);
  assert.equal(notReady.status, 1, notReady.all);
  assert.match(notReady.all, /verify-only and 1 finding\(s\).*not dismissed/);

  // Dismissing the escalated P1 and committing review-findings.jsonl makes `check --ready` pass.
  adjudicateFinding(root, work, { fingerprint: fp, action: "dismiss", by: "owner", as: "human", note: "checked" });
  commit(root, `commit dismissal\n\nWork: ${work}`, {
    [findingsRel]: readFileSync(join(root, findingsRel), "utf8"),
  });
  const ready = cli(["check", "--repo", root, "--work", work, "--ready"]);
  assert.equal(ready.status, 0, ready.all);
  assert.match(ready.out, /^ready:/);
});

test("#186 status uses the scope of the last review without downgrading the account", async () => {
  const { root, work } = fixture({ prefix: "bb-current-scope-", projectConfig: PROJECT_CONFIG + "approval: pr\n" });
  git(root, ["switch", "-q", "-c", "feat/current-scope"]);
  const legacy = { severity: "P1", summary: "negative input unhandled", scope: "pre_existing" };
  const current = { ...legacy, scope: "new" };
  const run = (command, ...args) => cli([command, "--repo", root, "--work", work, ...args]);
  const round = (name, findings) => {
    commit(root, name, {
      "src/feature.txt": name,
      "findings.json": JSON.stringify({ findings }),
    });
    const result = review(root, work);
    assert.equal(result.status, 0, result.all);
    return statusRow(root, work);
  };

  assert.equal((await round("first", [legacy])).openFindings, 0);
  assert.equal((await round("second", [current])).openFindings, 1);
  const third = await round("third", [legacy]);
  assert.equal(third.latest.status, "SUCCEEDED");
  commit(root, "commit records");
  const checkThird = (row) => {
    assert.equal(row.findings.length, 1);
    assert.equal(row.openFindings, 0);
    assert.equal(row.findings[0].scope, "pre_existing");
    const body = run("status", "--pr-body");
    assert.equal(body.status, 0, body.all);
    assert.match(body.out, /Independent review\*\*: passed/);
    assert.match(body.out, /negative input unhandled \(pre-existing\)/);
    assert.doesNotMatch(body.out, /Open blocking/);
    const ready = run("check", "--ready", "--base", "main");
    assert.equal(ready.status, 0, ready.all);
    assert.equal(buildAnchor(root, work).findings[0].scope, "new");
  };
  checkThird(third);
  rmSync(join(root, ".buildbeat", "runtime"), { recursive: true, force: true });
  checkThird(statusRow(root, work));

  // With no reviewer the account still governs, including the escalation.
  commit(root, "drop reviewer", {
    "delivery/run-config.yaml": PROJECT_CONFIG.split("  reviewer:")[0] + "approval: pr\n",
  });
  assert.equal(review(root, work).status, 0);
  const verifyOnly = statusRow(root, work);
  assert.equal(verifyOnly.latest.status, "WAITING_HUMAN");
  assert.equal(verifyOnly.findings[0].scope, "new");
  assert.equal(verifyOnly.openFindings, 1);
  commit(root, "restore reviewer", { "delivery/run-config.yaml": PROJECT_CONFIG + "approval: pr\n" });
  for (const [name, findings] of [["new first", [current, legacy]], ["new last", [legacy, current]]]) {
    const mixed = await round(name, findings);
    assert.equal(mixed.latest.status, "WAITING_HUMAN");
    assert.equal(mixed.openFindings, 1);
    assert.match(run("status", "--pr-body").out, /Open blocking \(1\)/);
  }
  assert.equal(readFindingsAccount(root, work).length, 2);
});
