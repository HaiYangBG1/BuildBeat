// Reviews one existing commit of a work: the project's verifier and a
// read-only reviewer look at it at the same time, each in a checkout of its
// own. Something to fix in the review stops the verifier, which would only
// judge code that is about to change. Every fact goes into the run's event
// ledger. Nothing is written, retried or repaired here: the session that wrote
// the commit fixes it and sends the next one, which is a new run.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { verificationSlot } from "./verification-slots.js";
import { reviewFlow, VERIFY_ONLY_NAME } from "../engine/workflow.js";
import { collectCommandEvidence } from "../evidence/collector.js";
import { checkScreenshotFile, screenshotFormat } from "../evidence/image.js";
import { currentScreenshots, mergeChecks, reviewStands } from "../policy/policy.js";
import { EventLedger, canonicalJson } from "../storage/event-ledger.js";
import {
  acquireLock,
  createReviewCheckout,
  createWorkspace,
  discardReviewCheckout,
  discardWorkspace,
  listChangedPaths,
  readback,
  releaseLock,
  withRepoGitLock,
} from "../workspace/workspace-manager.js";
import { writeRunRecord } from "./run-record.js";
import { assertRequires } from "./env-contract.js";
import { formatLimit } from "./hints.js";
import { materialisePrompt } from "./envelope.js";
import {
  buildAnchor,
  fingerprintFinding,
  formatFindingLocation,
  isPreExisting,
  latestAdjudications,
  normalizeFinding,
  readFindingsAccount,
  recordReviewFindings,
} from "./findings.js";
import { resolveRepoRef, toRepoRef } from "./repo-ref.js";
import { reviewerReports } from "./work-cost.js";
import { mainlineOf } from "./work-start.js";

const KERNEL = { kind: "kernel", id: "orchestrator" };

export class OrchestratorError extends Error {
  constructor(message) {
    super(message);
    this.name = "OrchestratorError";
  }
}

function sha256(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

// One review runs in a repository at a time, across all its git worktrees:
// it holds the repository's active-run lock and its own run lock until it
// returns. A lock whose owner
// process is gone is reclaimed inside acquireLock; what is reported here is
// held, and names its owner.
const ACTIVE_LOCK = "active-run";

async function withRunLock(repoRoot, runId, fn) {
  try {
    acquireLock(repoRoot, ACTIVE_LOCK, { repository: true });
  } catch (error) {
    const detail = error.lock?.detail;
    throw new OrchestratorError(
      `another review is running in this repository${detail ? `; ${detail}` : ""}`,
    );
  }
  try {
    acquireLock(repoRoot, runId);
    try {
      return await fn();
    } finally {
      releaseLock(repoRoot, runId);
    }
  } finally {
    releaseLock(repoRoot, ACTIVE_LOCK, { repository: true });
  }
}

// Every run ledger of the repository that holds a run, in name order.
function runLedgers(repoRoot) {
  const runsDir = join(repoRoot, ".buildbeat", "runtime", "runs");
  if (!existsSync(runsDir)) {
    return [];
  }
  const out = [];
  for (const entry of readdirSync(runsDir).sort()) {
    const path = join(runsDir, entry, "events.jsonl");
    if (existsSync(path)) {
      out.push({ entry, path });
    }
  }
  return out;
}

export function parseEnvelope(raw) {
  if (raw === undefined || raw === null) {
    return { envelope: null, error: null };
  }
  let doc = raw;
  if (typeof raw === "string") {
    // Agents habitually wrap JSON in markdown fences; strip one outer fence
    // but stay strict about the JSON inside.
    let text = raw.trim();
    const fenced = text.match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/);
    if (fenced) {
      text = fenced[1].trim();
    }
    try {
      doc = JSON.parse(text);
    } catch {
      return { envelope: null, error: "worker envelope is not valid JSON" };
    }
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { envelope: null, error: "worker envelope must be a JSON object" };
  }
  if (doc.findings !== undefined) {
    if (!Array.isArray(doc.findings)) {
      return { envelope: null, error: "envelope findings must be an array" };
    }
    const normalized = [];
    for (const finding of doc.findings) {
      const parsed = normalizeFinding(finding);
      if (!parsed.ok) {
        return { envelope: null, error: parsed.error };
      }
      normalized.push(parsed.finding);
    }
    return { envelope: { ...doc, findings: normalized }, error: null };
  }
  return { envelope: doc, error: null };
}

// Reads REVIEW.md from the authoritative mainline (never the candidate under
// review) and materializes it into the run directory so the reviewer can read
// it without trusting edits made by the candidate commit itself.
function materialiseReviewRules({ repoRoot, reference, candidate, runtimeDir, runId }) {
  const readBlob = (ref) => {
    try {
      return execFileSync("git", ["-C", repoRoot, "show", `${ref}:REVIEW.md`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
  };
  const resolveRef = (ref) => {
    try {
      return execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return null;
    }
  };
  const mainline = mainlineOf(repoRoot);
  let ref = null;
  let sourceLabel = null;
  if (mainline) {
    const mainlineSha = resolveRef(mainline.ref);
    if (mainlineSha && (mainline.remote || mainlineSha !== candidate)) {
      ref = mainline.ref;
      sourceLabel = `${mainline.name}:REVIEW.md`;
    }
  }
  if (!ref && reference && reference !== candidate) {
    ref = reference;
    sourceLabel = `${reference.slice(0, 7)}:REVIEW.md`;
  }
  if (!ref) return null;
  const text = readBlob(ref);
  if (text === null || text.trim() === "") return null;
  const dir = join(runtimeDir, "runs", runId, "prompts");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "review-rules.md");
  writeFileSync(path, text, "utf8");
  return {
    path,
    ref: toRepoRef(repoRoot, path),
    source: sourceLabel,
    digest: sha256(text),
  };
}

// The most recent review of this work whose commit is an ancestor of (and
// not equal to) the one under review: a reviewer told about it can read the
// difference instead of the whole change again. Null when there is none.
function lastReviewedCandidate(repoRoot, workId, worktreePath, head) {
  let best = null;
  for (const { path } of runLedgers(repoRoot)) {
    const ledger = EventLedger.open(path);
    if (ledger.state.run?.work !== workId) {
      continue;
    }
    for (const event of ledger.events) {
      if (event.type !== "EVIDENCE_RECORDED" || event.data.kind !== "review") {
        continue;
      }
      const subject = event.data.subject;
      if (!subject || subject === head || (best && event.ts <= best.ts)) {
        continue;
      }
      try {
        execFileSync(
          "git",
          ["-C", worktreePath, "merge-base", "--is-ancestor", subject, head],
          { stdio: "ignore" },
        );
      } catch {
        continue;
      }
      best = {
        candidate: subject,
        run: ledger.state.run.id,
        evidenceRef: event.data.evidenceRef,
        ts: event.ts,
      };
    }
  }
  return best
    ? {
        candidate: best.candidate,
        run: best.run,
        evidenceRef: best.evidenceRef,
        range: `${best.candidate}..${head}`,
      }
    : null;
}

// Records STEP_STARTED and prepares the worker's input: for the reviewer,
// the read-only snapshot, where the change starts, the adjudicated findings
// so far, the commit the last review saw and the screenshots of this one.
function beginStep(context, stepDef) {
  const { ledger, workspace, now } = context;
  const step = stepDef.id;
  const checkout = context.checkouts[step];
  ledger.append({
    type: "STEP_STARTED",
    actor: KERNEL,
    ts: now(),
    data: {
      step,
      attempt: 1,
      worker: stepDef.worker,
      adapter: context.adapters[stepDef.worker].name,
      workspaceId: workspace.workspaceId,
    },
  });
  const before = stepDef.readonly ? readback(checkout) : null;
  const outputsDir = join(
    context.runtimeDir,
    "runs",
    ledger.state.run.id,
    "outputs",
  );
  mkdirSync(outputsDir, { recursive: true });
  const outputPath = join(outputsDir, `${step}-1.json`);
  const input = {
    workId: ledger.state.run.work,
    runId: ledger.state.run.id,
    step,
    attempt: 1,
    workArtifact: {
      ref: `delivery/work/${ledger.state.run.work}/work.md`,
      digest: ledger.state.run.planDigest,
    },
    // What the change is, for a verifier that runs the tests it touches and
    // a reviewer alike: the commit sits on its author's branch, so the
    // branch does not say where the change starts.
    base: context.reference,
    commit: ledger.state.workspaces[workspace.workspaceId].candidate,
  };
  // The worker's prompt, materialised into the run directory and handed
  // over as BUILDBEAT_PROMPT / input.envelope.
  const prompt = materialisePrompt({
    envelope: context.envelope,
    worker: stepDef.worker,
    runtimeDir: context.runtimeDir,
    runId: ledger.state.run.id,
    step,
    attempt: 1,
    repoRoot: context.repoRoot,
  });
  if (prompt) {
    input.envelope = {
      promptRef: prompt.ref,
      file: prompt.file,
      digest: context.envelope.digest,
      vars: context.envelope.vars,
    };
  }
  if (stepDef.readonly) {
    // Anchored review: a fresh reviewer inherits settled verdicts instead of
    // re-litigating them.
    const anchor = buildAnchor(context.repoRoot, ledger.state.run.work);
    if (anchor) {
      input.anchor = anchor;
    }
    const lastReviewed = lastReviewedCandidate(
      context.repoRoot,
      ledger.state.run.work,
      checkout,
      before.head,
    );
    if (lastReviewed) {
      input.lastReviewed = lastReviewed;
    }
    // Checks the project deliberately runs elsewhere, not in verify: their
    // absence from the verify log is the project's choice, not a gap.
    if (context.deferred?.length > 0) {
      input.deferred = context.deferred;
    }
    // Repository review rules from mainline (never from the candidate commit).
    const reviewRules = materialiseReviewRules({
      repoRoot: context.repoRoot,
      reference: context.reference,
      candidate: before.head,
      runtimeDir: context.runtimeDir,
      runId: ledger.state.run.id,
    });
    if (reviewRules) {
      input.reviewRules = reviewRules;
    }
    // The reviewer judges the real render it is shown, not a description.
    const screenshots = currentScreenshots(ledger.state.evidence, before.head);
    if (screenshots.length > 0) {
      input.screenshots = screenshots.map((item) => ({
        path: resolveRepoRef(context.repoRoot, item.ref),
        digest: item.digest,
      }));
    }
  }
  return { before, outputPath, input, prompt };
}

// An image counts only as a regular file (no symlink that could point at
// something removed later) that is structurally complete for its format.
function screenshotFiles(dir) {
  const accepted = [];
  const rejected = [];
  for (const name of readdirSync(dir).sort()) {
    if (!screenshotFormat(name)) {
      continue;
    }
    const path = join(dir, name);
    const checked = checkScreenshotFile(path);
    if (checked.ok) {
      accepted.push({ file: path, digest: checked.digest });
    } else {
      rejected.push(checked.reason);
    }
  }
  return { accepted, rejected };
}

// Runs the worker and records the command evidence for the commit Git reads
// back, plus the screenshots a UI work's verify left. A step that was stopped
// leaves its log and no evidence: it says nothing about the commit.
async function executeStep(context, stepDef, { outputPath, input, prompt }, signal) {
  const { ledger, now } = context;
  const checkout = context.checkouts[stepDef.id];
  const step = stepDef.id;
  // UI work (requireScreenshot): verify leaves screenshots of the real
  // render in a fresh directory outside the checkout; each image becomes
  // screenshot evidence for this commit.
  let screenshotDir = null;
  if (
    step === "verify" &&
    ledger.state.run.deliveryChecks?.requireScreenshot === true
  ) {
    screenshotDir = join(
      context.runtimeDir,
      "runs",
      ledger.state.run.id,
      "screenshots",
      `${step}-1`,
    );
    rmSync(screenshotDir, { recursive: true, force: true });
    mkdirSync(screenshotDir, { recursive: true });
  }
  const adapter = context.adapters[stepDef.worker];
  let exec = await (adapter.start ?? adapter.execute).call(adapter, {
    signal,
    step,
    worker: stepDef.worker,
    workspacePath: checkout,
    input,
    outputPath,
    promptPath: prompt?.path ?? null,
    vars: context.envelope?.vars ?? null,
    extraEnv: screenshotDir
      ? { BUILDBEAT_SCREENSHOT_DIR: screenshotDir }
      : undefined,
  });
  const found = screenshotDir
    ? screenshotFiles(screenshotDir)
    : { accepted: [], rejected: [] };
  // Rejections are reported whether or not another screenshot passed.
  if (found.rejected.length > 0) {
    exec = { ...exec, screenshotsRejected: found.rejected };
  }
  if (
    screenshotDir &&
    found.accepted.length === 0 &&
    exec.exitCode === 0 &&
    !exec.timedOut &&
    !exec.signal &&
    !exec.spawnError
  ) {
    exec = {
      ...exec,
      requirementFailure:
        "requireScreenshot is on, but verify left no PNG screenshot in BUILDBEAT_SCREENSHOT_DIR" +
        (found.rejected.length > 0
          ? `; rejected: ${found.rejected.join(", ")}`
          : ""),
    };
  }
  const tree = exec.stopped ? null : readback(checkout);
  const evidence = collectCommandEvidence({
    runtimeDir: context.runtimeDir,
    runId: ledger.state.run.id,
    step,
    attempt: 1,
    execResult: exec,
    subject: tree?.head,
    grade: stepDef.grade,
    redact: context.redact,
  });
  if (exec.stopped) {
    return { exec, tree };
  }
  const source = toRepoRef(context.repoRoot, evidence.location);
  ledger.append({
    type: "EVIDENCE_RECORDED",
    actor: KERNEL,
    ts: now(),
    data: {
      evidenceRef: source,
      kind: evidence.kind,
      subject: evidence.subject,
      digest: evidence.digest,
      status: evidence.status,
      grade: evidence.grade,
    },
  });
  if (evidence.status === "passed") {
    for (const shot of found.accepted) {
      ledger.append({
        type: "EVIDENCE_RECORDED",
        actor: KERNEL,
        ts: now(),
        data: {
          evidenceRef: toRepoRef(context.repoRoot, shot.file),
          kind: "screenshot",
          subject: tree.head,
          digest: shot.digest,
          status: "passed",
          grade: "L2",
          source,
        },
      });
    }
  }
  return { exec, tree };
}

// Which findings of a report hold the commit. A fingerprint a person
// dismissed stays visible in the evidence but no longer blocks: settled
// verdicts do not reopen without a person. Pre-existing findings are listed
// separately and do not block unless a person explicitly accepts them for
// this work.
function judgeFindings(repoRoot, workId, findings) {
  const adjudicated = latestAdjudications(readFindingsAccount(repoRoot, workId));
  const suppressed = [];
  const preExisting = [];
  const blocking = findings.filter((finding) => {
    const fp = fingerprintFinding(finding);
    const verdict = adjudicated.get(fp);
    if (verdict?.action === "dismiss") {
      suppressed.push(fp);
      return false;
    }
    if (isPreExisting(finding) && verdict?.action !== "accept") {
      preExisting.push(finding);
      return false;
    }
    return finding.severity === "P0" || finding.severity === "P1";
  });
  return { blocking, preExisting, suppressed };
}

function recordReviewEvidence(context, { path, subject, envelope, reused = null }) {
  const { ledger, repoRoot, now } = context;
  const { blocking, preExisting, suppressed } = judgeFindings(repoRoot, ledger.state.run.work, envelope.findings);
  ledger.append({
    type: "EVIDENCE_RECORDED",
    actor: KERNEL,
    ts: now(),
    data: {
      evidenceRef: toRepoRef(repoRoot, path),
      kind: "review",
      subject,
      digest: sha256(canonicalJson(envelope)),
      status: blocking.length > 0 ? "failed" : "passed",
      grade: "L2",
      findings: envelope.findings,
      ...(suppressed.length > 0 ? { suppressedFingerprints: suppressed } : {}),
      ...(reused ? { reused } : {}),
    },
  });
  return { blocking, preExisting };
}

// Classifies what the step did and records it. Returns the blocking findings
// of a step that passed; { stopped } for one that was stopped; or { ended },
// how it ends the run: FAILED when the commit failed verify or broke a rule
// the runner checks, CANCELLED when the tooling failed, which is no verdict
// on the commit.
function recordStepResult(context, stepDef, { before, outputPath }, { exec, tree }) {
  const { ledger, workspace, now } = context;
  const step = stepDef.id;
  const checkout = context.checkouts[step];
  const end = (status, reason) => ({ ended: { status, reason } });
  const finish = (status, extra = {}) =>
    ledger.append({
      type: "STEP_FINISHED",
      actor: KERNEL,
      ts: now(),
      data: { step, attempt: 1, status, ...extra },
    });
  const blocked = (policy, reason) =>
    ledger.append({
      type: "POLICY_EVALUATED",
      actor: KERNEL,
      ts: now(),
      data: {
        policy,
        phase: "action",
        result: "BLOCK",
        enforcement: "LOCAL_ENFORCED",
        reason,
      },
    });

  if (exec.notStarted) {
    finish("stopped", { infra: true, reason: exec.notStarted, queuedOnly: true });
    return end("CANCELLED", exec.notStarted);
  }
  if (exec.stopped) {
    finish("stopped", exec.queuedOnly ? { queuedOnly: true } : {});
    return { stopped: true };
  }

  const limit = exec.limitMs ? ` after ${formatLimit(exec.limitMs)} (workers.${stepDef.worker}.timeoutMs sets the limit)` : "";
  const timeout = !exec.timedOut
    ? null
    : exec.stalledMs
      ? `it hung: no output and no CPU use for ${formatLimit(exec.stalledMs)} (workers.${stepDef.worker}.stallMs sets this)`
      : `timeout${limit}`;

  // Read-only enforcement: a reviewer that changed the checkout reviewed
  // something other than the commit, and its report counts for nothing.
  if (
    stepDef.readonly &&
    (tree.head !== before.head || tree.dirty !== before.dirty)
  ) {
    const reason = `read-only step ${step} modified the workspace`;
    blocked("step.readonly", reason);
    finish("blocked");
    return end("CANCELLED", `${reason}${timeout ? `; ${timeout}` : ""}; its report is not a verdict on the commit`);
  }

  let envelopeRaw = exec.envelope;
  if (exec.envelope !== undefined && exec.envelope !== null) {
    writeFileSync(
      outputPath,
      `${JSON.stringify(exec.envelope, null, 2)}\n`,
      "utf8",
    );
  } else if (existsSync(outputPath)) {
    envelopeRaw = readFileSync(outputPath, "utf8");
  }
  const { envelope, error: envelopeError } = parseEnvelope(envelopeRaw);
  // A review that exits cleanly without a report reviewed nothing the runner
  // can check. Real incident: a reviewer printed 3 P1, 6 P2 and 4 P3
  // findings to stdout only and the step counted as passed.
  const reportMissing =
    stepDef.readonly && (envelopeRaw === undefined || envelopeRaw === null);
  // Neither does a report that does not say what it found: `{}` counted as a
  // review with nothing to fix, and only the approval was refused (#200).
  const findingsMissing = stepDef.readonly && Boolean(envelope) && !envelope.findings;

  let stepStatus;
  if (exec.spawnError) {
    stepStatus = "crashed";
  } else if (exec.timedOut) {
    stepStatus = "timeout";
  } else if (exec.signal) {
    stepStatus = "crashed";
  } else if (exec.exitCode !== 0) {
    stepStatus = "failed";
  } else if (exec.requirementFailure) {
    // The command passed but a requirement the runner checks did not (no
    // screenshots): a failure of the commit.
    stepStatus = "failed";
  } else if (envelopeError || reportMissing || findingsMissing) {
    stepStatus = "invalid-output";
  } else {
    stepStatus = "succeeded";
  }
  let outputProblem = null;
  if (stepStatus === "invalid-output" && findingsMissing) {
    outputProblem = 'the reviewer\'s report has no "findings" list; a review that found nothing writes "findings": []';
  } else if (stepStatus === "invalid-output" && !envelopeError) {
    const stdoutBytes = Buffer.byteLength(String(exec.stdout ?? "").trim());
    outputProblem =
      "the reviewer exited 0 without writing a report to $BUILDBEAT_OUTPUT (stdout is not read)" +
      (stdoutBytes > 0
        ? `; stdout has ${stdoutBytes} bytes; write the JSON report to $BUILDBEAT_OUTPUT`
        : "");
  }
  // Tooling failure or failure of the commit. A timeout, a crash, garbage
  // output, the worker's own "environment unavailable" (exit 75,
  // EX_TEMPFAIL) or a reviewer that exits non-zero says nothing about the
  // commit. Real incidents: a worker backend outage and non-JSON reviewer
  // output ended five runs in two days as candidate failures.
  const infra =
    stepStatus === "timeout" ||
    stepStatus === "crashed" ||
    stepStatus === "invalid-output" ||
    (stepStatus === "failed" && (exec.exitCode === 75 || stepDef.readonly));
  finish(stepStatus, {
    exitCode: exec.exitCode,
    ...(exec.requirementFailure ? { reason: exec.requirementFailure } : {}),
    ...(outputProblem ? { reason: outputProblem } : {}),
    ...(exec.stalledMs ? { reason: timeout } : {}),
    ...(exec.screenshotsRejected
      ? { screenshotsRejected: exec.screenshotsRejected }
      : {}),
    ...(infra ? { infra: true } : {}),
  });
  if (infra) {
    let cause = stepStatus;
    if (stepStatus === "timeout") {
      cause = timeout;
    } else if (stepStatus === "invalid-output") {
      cause = outputProblem ?? "output is not a worker envelope";
    } else if (stepStatus === "failed") {
      cause =
        exec.exitCode === 75
          ? "exit 75 (worker reports its environment unavailable)"
          : `exit ${exec.exitCode} without a verdict`;
    }
    return end(
      "CANCELLED",
      `worker infrastructure failure at ${step}: ${cause}; not a candidate defect`,
    );
  }
  if (stepStatus !== "succeeded") {
    return end(
      "FAILED",
      `${step} failed (exit ${exec.exitCode})${exec.requirementFailure ? `: ${exec.requirementFailure}` : ""}`,
    );
  }

  // Only a reviewer's report is review evidence, never a verifier's.
  if (stepDef.readonly) {
    recordReviewFindings(context.repoRoot, ledger.state.run.work, {
      run: ledger.state.run.id,
      step,
      attempt: 1,
      findings: envelope.findings,
      ts: now(),
    });
    return recordReviewEvidence(context, { path: outputPath, subject: tree.head, envelope });
  }

  // What the runner checks on the commit itself, once verify passed.
  // Scope: any path changed outside allowedPaths, unless it is as the
  // mainline has it (work-start.js). The work's own records
  // (decisions, findings, run records) are committed next to the code and
  // are always in scope; its work.md is bound by digest.
  if (context.allowedPaths) {
    const records = `delivery/work/${ledger.state.run.work}/`;
    const landed = context.landed && listChangedPaths(checkout, context.landed);
    const violations = listChangedPaths(
      checkout,
      context.reference,
    ).filter(
      (path) =>
        (!landed || landed.includes(path)) &&
        !path.startsWith(records) &&
        !context.allowedPaths.some(
          (prefix) =>
            path === prefix ||
            path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
        ),
    );
    if (violations.length > 0) {
      const reason = `the commit changes paths outside the allowed scope: ${violations.slice(0, 5).join(", ")}`;
      blocked("workspace.scope", reason);
      return end("FAILED", reason);
    }
  }
  if (tree.dirty) {
    return end(
      "FAILED",
      `step ${step} left a dirty checkout; verify must leave the commit as it found it`,
    );
  }
  // The commit's work.md was compared with the accepted one on this
  // checkout, and the approval will name this commit. A verifier that leaves
  // another HEAD behind (it committed, or checked something else out) would
  // have the reviewer and the approval look at a commit nobody sent.
  const candidate = ledger.state.workspaces[workspace.workspaceId].candidate;
  if (tree.head !== candidate) {
    return end(
      "FAILED",
      `step ${step} moved the checkout from ${candidate.slice(0, 7)} to ${tree.head.slice(0, 7)}; a review judges the commit it was given`,
    );
  }
  return { blocking: [], preExisting: [] };
}

async function runStep(context, stepDef, signal) {
  // Yield on both paths so an immediately available verifier still
  // starts first. A queued verifier lets the review proceed on its own.
  const slot = await (stepDef.id === "verify" ? waitForCapacity(context, signal) : null);
  try {
    // A stopped attempt still needs a matching start in the v1 ledger.
    // Record the pair only after leaving the queue, with no worker time.
    const started = beginStep(context, stepDef);
    if (slot?.reason || signal?.aborted) {
      const exec = signal?.aborted ? { stopped: true, queuedOnly: true } : { notStarted: slot.reason };
      return recordStepResult(context, stepDef, started, { exec });
    }
    return recordStepResult(context, stepDef, started, await executeStep(context, stepDef, started, signal));
  } finally {
    slot?.release?.();
  }
}

function waitForCapacity(context, signal) {
  let queued = false;
  const say = (reason) => {
    if (!queued) {
      context.ledger.append({
        type: "POLICY_EVALUATED", actor: KERNEL, ts: context.now(),
        data: { policy: "verify.capacity", phase: "pre", result: "RETRY", enforcement: "LOCAL_ENFORCED", reason },
      });
      queued = true;
    }
    context.say?.(reason);
  };
  return verificationSlot({ signal, say });
}

// Verify and review at the same time. Either can settle the round: something
// to fix in the review, or a reviewer that broke, stops verify; a machine that
// cannot verify stops the review. A commit that fails verify does not: what
// the reviewer finds is wanted for the same fix.
async function runTogether(context, [verifyDef, reviewDef]) {
  const stops = { verify: new AbortController(), review: new AbortController() };
  const stopAll = (error) => {
    stops.verify.abort();
    stops.review.abort();
    throw error;
  };
  const verifying = runStep(context, verifyDef, stops.verify.signal).then((result) => {
    if (result.ended?.status === "CANCELLED") {
      stops.review.abort();
    }
    return result;
  }).catch(stopAll);
  const reviewing = runStep(context, reviewDef, stops.review.signal).then((result) => {
    if (result.ended || result.blocking?.length > 0) {
      stops.verify.abort();
    }
    return result;
  }).catch(stopAll);
  // Both are over before anything is taken down, whatever went wrong.
  const settled = await Promise.allSettled([verifying, reviewing]);
  const broken = settled.find((one) => one.status === "rejected");
  if (broken) {
    throw broken.reason;
  }
  return settled.map((one) => one.value);
}

// The review a rerun of the same commit does not have to pay for again: an
// earlier run of this work reviewed this very commit under the same accepted
// work.md, but its tests did not get through (stopped, failed, or the machine
// was not ready), and nothing it found still stands. Null when there is none;
// a commit that was verified and reviewed once is reviewed anew when asked.
function standingReview(context, planDigest) {
  const { repoRoot, ledger, workspace } = context;
  const { id, work } = ledger.state.run;
  const { candidate, base } = ledger.state.workspaces[workspace.workspaceId];
  const earlier = runLedgers(repoRoot)
    .filter(({ entry }) => entry !== id)
    .map(({ path }) => EventLedger.open(path))
    .filter(({ corruption, state }) => !corruption && state.run?.pass && state.run.work === work)
    .filter(({ state }) => {
      const bound = state.workspaces[state.run.id];
      return bound?.candidate === candidate && bound.base === base && state.run.planDigest === planDigest;
    })
    .sort((a, b) => String(b.events[0].ts).localeCompare(String(a.events[0].ts)));
  for (const { state } of earlier) {
    if (state.steps.verify?.status === "SUCCEEDED") {
      return null;
    }
    const report = reviewerReports(state.evidence).at(-1);
    if (!report) {
      continue;
    }
    let envelope;
    try {
      ({ envelope } = parseEnvelope(readFileSync(resolveRepoRef(repoRoot, report.ref), "utf8")));
    } catch {
      return null;
    }
    if (!envelope?.findings || sha256(canonicalJson(envelope)) !== report.digest) {
      return null;
    }
    // Nothing may be left that stops verify, or that refuses the approval
    // (maxReviewSeverity: P3 holds a commit for its P2 findings too).
    if (judgeFindings(repoRoot, work, envelope.findings).blocking.length > 0 || !reviewStands(repoRoot, state, candidate)) {
      return null;
    }
    return { envelope, from: report.reused ?? { run: state.run.id, evidenceRef: report.ref, digest: report.digest } };
  }
  return null;
}

// Verify alone, with the review an earlier run made of this commit.
async function runWithStandingReview(context, [verifyDef], { envelope, from }) {
  const { ledger, workspace } = context;
  const dir = join(context.runtimeDir, "runs", ledger.state.run.id, "outputs");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "review-1.json");
  writeFileSync(path, `${JSON.stringify(envelope, null, 2)}\n`, "utf8");
  const { candidate } = ledger.state.workspaces[workspace.workspaceId];
  const review = recordReviewEvidence(context, { path, subject: candidate, envelope, reused: from });
  return [await runStep(context, verifyDef), review];
}

// One after the other: verify alone when no reviewer is configured, and a UI
// work, whose reviewer looks at the screenshots verify leaves.
async function runInTurn(context, steps) {
  const results = [];
  for (const stepDef of steps) {
    const result = await runStep(context, stepDef);
    results.push(result);
    if (result.ended) {
      break;
    }
  }
  return results;
}

// Runs the steps, each once, and ends the run, or leaves it waiting for the
// person's decision on the commit.
async function runSteps(context) {
  const { ledger, workspace, now, steps } = context;
  const { standing } = context;
  const inTurn = steps.length === 1 || ledger.state.run.deliveryChecks?.requireScreenshot === true;
  const results = standing
    ? await runWithStandingReview(context, steps, standing)
    : inTurn
      ? await runInTurn(context, steps)
      : await runTogether(context, steps);
  const blocking = results.flatMap((result) => result.blocking ?? []);
  const preExisting = results.flatMap((result) => result.preExisting ?? []);
  // A verdict on the commit counts more than tooling that broke beside it.
  const endings = results.map((result) => result.ended).filter(Boolean);
  const ended = endings.find(({ status }) => status === "FAILED") ?? endings[0];
  if (ended) {
    context.end(
      ended.status,
      [
        ended.reason,
        ...(blocking.length > 0 ? [`the review found ${blocking.length} blocking finding(s)`] : []),
        // The commit failed and the other step broke: both are said.
        ...endings.filter((other) => other !== ended).map((other) => other.reason),
      ].join("; "),
    );
    return;
  }
  for (const [index, stepDef] of steps.entries()) {
    const { stopped, blocking: found = [] } = results[index];
    ledger.append({
      type: "TRANSITION",
      actor: KERNEL,
      ts: now(),
      data: {
        from: stepDef.id,
        to: steps[index + 1]?.id ?? "wait-merge",
        cause: `outcome:${stopped ? "stopped" : found.length > 0 ? "findings-blocking" : "succeeded"}`,
      },
    });
  }
  const testsStopped = results[0].stopped === true;
  const candidate = ledger.state.workspaces[workspace.workspaceId].candidate;
  // What the person decides on: the review, when there is one.
  const lastEvidence = reviewerReports(ledger.state.evidence).at(-1) ?? ledger.state.evidence.at(-1);
  const formatLine = (finding, tag = "") => {
    const loc = formatFindingLocation(finding);
    return `[${finding.severity} ${fingerprintFinding(finding)}${tag}]${loc ? ` ${loc}` : ""} ${finding.summary.slice(0, 200)}`;
  };
  // In pull-request approval mode (`approval: pr`), a commit whose local
  // checks all pass compacts its run-record immediately with `approvals: []`
  // so CI can verify it on the PR and human merge approval happens on the PR
  // itself. Blocking findings still stop in WAITING_HUMAN until fixed or ruled.
  let prRefused = [];
  if (ledger.state.run.deliveryChecks?.approval === "pr") {
    const workDir = join(context.repoRoot, "delivery", "work", ledger.state.run.work);
    const rows = mergeChecks(ledger.state.run.deliveryChecks, {
      repoRoot: context.repoRoot,
      state: ledger.state,
      candidate,
      workDir,
    });
    const when = now();
    for (const row of rows) {
      ledger.append({
        type: "POLICY_EVALUATED",
        actor: KERNEL,
        ts: when,
        data: {
          policy: row.policy,
          phase: "transition",
          result: row.result,
          enforcement: row.enforcement,
          reason: row.reason,
        },
      });
    }
    prRefused = rows.filter((row) => row.result !== "PASS");
    if (prRefused.length === 0) {
      context.end(
        "SUCCEEDED",
        ledger.state.run.workflowRef === VERIFY_ONLY_NAME
          ? "verified, not reviewed; merge approval happens on the pull request"
          : "verified and reviewed; merge approval happens on the pull request",
      );
      return;
    }
  }
  const reasons =
    blocking.length > 0
      ? [
          `review found ${blocking.length} blocking finding(s); approval is refused until each is dismissed, or a fixed commit is reviewed`,
          ...blocking.slice(0, 5).map((finding) => formatLine(finding)),
          ...(testsStopped ? ["verify was stopped: this code is about to change; if every finding is dismissed instead, review this commit again and only verify runs"] : []),
        ]
      : prRefused.length > 0
        ? prRefused.map(
            (row) =>
              `pull-request readiness blocked by ${row.policy} (${row.reason}); fix in a new commit or adjudicate the findings`,
          )
        : [
            steps.some((stepDef) => stepDef.readonly)
              ? "verified and reviewed with no blocking finding; the decision on this commit is the person's"
              : "verified; not reviewed: no workers.reviewer in the run config; the decision on this commit is the person's",
          ];
  if (preExisting.length > 0) {
    reasons.push(
      `pre-existing (non-blocking): ${preExisting.length} finding(s) outside this change; listed separately and do not block approval unless accepted`,
      ...preExisting.slice(0, 5).map((finding) => formatLine(finding, " pre_existing")),
    );
  }
  ledger.append({
    type: "HUMAN_REQUESTED",
    actor: KERNEL,
    ts: now(),
    data: {
      transition: "enter-wait-merge",
      subject: {
        candidate,
        planDigest: ledger.state.run.planDigest,
        evidenceDigest: lastEvidence?.digest ?? "UNVERIFIED",
      },
      reasons,
      kind: "final-decision",
    },
  });
}

// A newer review of the same work makes an older one still waiting for a
// decision moot: the person would be approving a commit nobody intends to
// merge. Real incident: two waiting runs sat in a pilot repository's inbox
// for a day after their successor had shipped. This includes a run an
// earlier version left waiting, which nothing else can end.
function supersedeWaitingRuns(repoRoot, workId, newRunId, now) {
  const superseded = [];
  const skipped = [];
  const waiting = (ledger) =>
    !ledger.corruption &&
    ledger.state.run?.work === workId &&
    !ledger.state.terminal &&
    ledger.state.run.status === "WAITING_HUMAN";
  for (const { entry, path } of runLedgers(repoRoot)) {
    if (entry === newRunId || !waiting(EventLedger.open(path))) {
      continue;
    }
    try {
      acquireLock(repoRoot, entry);
    } catch {
      skipped.push({ run: entry, reason: "locked by another process" });
      continue;
    }
    try {
      // Read again under the lock: the run may have been approved or
      // rejected since the scan, and the scan's read must not be written to.
      const ledger = EventLedger.open(path);
      if (!waiting(ledger)) {
        continue;
      }
      ledger.append({
        type: "RUN_TERMINAL",
        actor: KERNEL,
        ts: now(),
        data: {
          status: "SUPERSEDED",
          reason: `superseded by ${newRunId} (same work ${workId})`,
        },
      });
      writeRunRecord({ repoRoot, ledger, ts: now() });
      superseded.push(entry);
    } finally {
      releaseLock(repoRoot, entry);
    }
  }
  return { superseded, skipped };
}

// A review whose process died (killed, host shut down) left its run RUNNING
// with a checkout behind it, and there is nothing to resume: the next review
// of the same work ends it. Called with the repository's run lock held, so
// no run recorded as RUNNING can still be alive. Only this version's reviews:
// a run an earlier version left RUNNING may hold a worktree with work in it.
function settleInterruptedRuns(repoRoot, workId, newRunId, now) {
  const settled = [];
  const interrupted = (ledger) =>
    !ledger.corruption &&
    ledger.state.run?.work === workId &&
    ledger.state.run.pass === true &&
    !ledger.state.terminal &&
    ledger.state.run.status === "RUNNING";
  for (const { entry, path } of runLedgers(repoRoot)) {
    if (entry === newRunId || !interrupted(EventLedger.open(path))) {
      continue;
    }
    try {
      acquireLock(repoRoot, entry);
    } catch {
      continue;
    }
    try {
      const ledger = EventLedger.open(path);
      if (!interrupted(ledger)) {
        continue;
      }
      const state = ledger.state;
      ledger.append({
        type: "RUN_INTERRUPTED",
        actor: KERNEL,
        ts: now(),
        data: { cause: "process lost during a review" },
      });
      for (const [step, { status, attempts }] of Object.entries(state.steps)) {
        if (status === "RUNNING") {
          ledger.append({
            type: "STEP_FINISHED",
            actor: KERNEL,
            ts: now(),
            data: { step, attempt: attempts, status: "crashed", infra: true },
          });
        }
      }
      ledger.append({
        type: "RUN_TERMINAL",
        actor: KERNEL,
        ts: now(),
        data: {
          status: "CANCELLED",
          reason: `interrupted: the process that ran this review is gone; superseded by ${newRunId}`,
        },
      });
      writeRunRecord({ repoRoot, ledger, ts: now() });
      // Its checkouts and branch, when they are still there. A run that never
      // got to its reviewer may have failed because that path was taken.
      if (state.steps.review?.attempts > 0) {
        try {
          withRepoGitLock(repoRoot, () => discardReviewCheckout({ repoRoot, runId: entry }));
        } catch {
          // already gone
        }
      }
      const bound = state.workspaces[entry];
      if (bound) {
        try {
          withRepoGitLock(repoRoot, () =>
            discardWorkspace({
              repoRoot,
              worktreePath: resolveRepoRef(repoRoot, bound.worktreePath),
              branch: bound.branch,
            }),
          );
        } catch {
          // already gone
        }
      }
      settled.push(entry);
    } finally {
      releaseLock(repoRoot, entry);
    }
  }
  return settled;
}

// One run over one commit. How it ends:
//   FAILED         verify failed, or the commit broke a rule the runner
//                  checks (paths outside allowedPaths, a dirty checkout, a
//                  moved HEAD); what the review found is recorded all the same
//   CANCELLED      the tooling failed (timeout, crash, exit 75, no review
//                  report, a reviewer that wrote or exited non-zero): no
//                  verdict on the commit
//   WAITING_HUMAN  verified and reviewed (verified only, when no reviewer is
//                  configured): the decision on this commit is the person's. Blocking findings do not end the run; the merge
//                  checks refuse the approval while they stand
//
// The checkout and its branch are removed before this returns. The subject
// of the decision is a commit, which cannot change, so the approval reads
// the ledger and Git, not a checkout.
//
// `say` is told, while the run goes on, what the caller could not know.
export async function reviewCommit(options) {
  const { repoRoot, workId, runId, base, commit, planDigest } = options;
  if (!repoRoot || !workId || !runId || !base || !commit) {
    throw new OrchestratorError(
      "repoRoot, workId, runId, base and commit are required",
    );
  }
  if (!options.adapters?.verifier) {
    throw new OrchestratorError("no verifier configured; a review needs a verifier");
  }
  const flow = reviewFlow(Boolean(options.adapters.reviewer));
  // Environment contract first: a missing or too-old binary fails here with
  // a readable cause instead of spending a run on an implicit PATH fact.
  if (options.requires?.length) {
    assertRequires(options.requires);
  }
  const ledgerPath = join(
    repoRoot,
    ".buildbeat",
    "runtime",
    "runs",
    runId,
    "events.jsonl",
  );
  const ledger = EventLedger.open(ledgerPath);
  if (ledger.events.length > 0 || ledger.corruption) {
    throw new OrchestratorError(`run ${runId} already has a ledger`);
  }
  const now = options.now ?? (() => new Date().toISOString());

  return withRunLock(repoRoot, runId, async () => {
    const interrupted = settleInterruptedRuns(repoRoot, workId, runId, now);
    const workspace = withRepoGitLock(repoRoot, () =>
      createWorkspace({ repoRoot, runId, base, at: commit }),
    );
    let result;
    let leftover = null;
    let ownReviewCheckout = false;
    try {
      // The checkout is the final word on what the reviewer is shown.
      if (options.verifyCheckout) {
        options.verifyCheckout(workspace.worktreePath);
      }
      const candidate = readback(workspace.worktreePath).head;
      const context = {
        repoRoot,
        adapters: options.adapters,
        say: options.say,
        steps: flow.steps,
        now,
        runtimeDir: join(repoRoot, ".buildbeat", "runtime"),
        ledger,
        workspace,
        checkouts: { verify: workspace.worktreePath, review: workspace.worktreePath },
        allowedPaths: options.allowedPaths ?? null,
        reference: options.reference ?? workspace.base,
        landed: options.landed ?? null,
        deferred: options.deferred ?? [],
        envelope: options.envelope ?? null,
        redact: options.redact ?? [],
        end: (status, reason) => {
          ledger.append({
            type: "RUN_TERMINAL",
            actor: KERNEL,
            ts: now(),
            data: { status, reason },
          });
          writeRunRecord({ repoRoot, ledger, ts: now() });
          return null;
        },
      };
      const supersession = supersedeWaitingRuns(repoRoot, workId, runId, now);
      ledger.append({
        type: "RUN_CREATED",
        actor: KERNEL,
        ts: now(),
        run: runId,
        work: workId,
        data: {
          pass: true,
          workflowRef: flow.name,
          workflowDigest: flow.digest,
          base: workspace.base,
          riskPreset: "standard",
          entry: flow.steps[0].id,
          planDigest: planDigest ?? "UNVERIFIED",
          intentDigest: "UNVERIFIED",
          ...(options.deliveryChecks
            ? { deliveryChecks: options.deliveryChecks }
            : {}),
          ...(supersession.superseded.length > 0
            ? { supersedes: supersession.superseded }
            : {}),
          ...(options.envelope
            ? {
                envelopeDigest: options.envelope.digest,
                envelopeSource: options.envelope.source,
              }
            : {}),
        },
      });
      ledger.append({
        type: "RUN_STARTED",
        actor: KERNEL,
        ts: now(),
        data: {},
      });
      ledger.append({
        type: "WORKSPACE_BOUND",
        actor: KERNEL,
        ts: now(),
        data: {
          workspaceId: workspace.workspaceId,
          repo: toRepoRef(repoRoot, repoRoot),
          branch: workspace.branch,
          worktreePath: toRepoRef(repoRoot, workspace.worktreePath),
          base: workspace.base,
        },
      });
      // The candidate is the commit under review, whatever verify says.
      ledger.append({
        type: "CANDIDATE_PINNED",
        actor: KERNEL,
        ts: now(),
        data: {
          workspaceId: workspace.workspaceId,
          base: workspace.base,
          candidate,
        },
      });
      context.standing = flow.steps.length > 1 ? standingReview(context, ledger.state.run.planDigest) : null;
      if (context.standing) {
        options.say?.(`the review of this commit in ${context.standing.from.run} stands; only verify runs`);
      } else if (flow.steps.length > 1) {
        context.checkouts.review = withRepoGitLock(repoRoot, () => createReviewCheckout({ repoRoot, runId, commit: candidate }));
        ownReviewCheckout = true;
      }
      await runSteps(context);
      result = {
        runId,
        workId,
        ledgerPath,
        candidate,
        state: ledger.state,
        superseded: supersession.superseded,
        supersedeSkipped: supersession.skipped,
        interrupted,
      };
    } finally {
      for (const discard of [...(ownReviewCheckout ? [() => discardReviewCheckout({ repoRoot, runId })] : []), () => discardWorkspace(workspace)]) {
        try {
          withRepoGitLock(repoRoot, discard);
        } catch (error) {
          // Evidence lives in the run directory; a checkout that could not be
          // removed is reported, it does not change what the run found.
          leftover = [leftover, error.message].filter(Boolean).join("; ");
        }
      }
    }
    return leftover ? { ...result, checkoutLeft: leftover } : result;
  });
}
