// The checks an approval must pass, not a user-programmable rule language.
// Evidence and acceptance are scoped to one commit and one digest, and a
// check that cannot be answered fails closed.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { VERIFY_ONLY_NAME } from "../engine/workflow.js";
import { checkScreenshotFile } from "../evidence/image.js";
import { resolveRepoRef } from "../runtime/repo-ref.js";
import {
  fingerprintFinding,
  isPreExisting,
  latestAdjudications,
  readFindingsFile,
} from "../runtime/findings.js";
export class PolicyError extends Error {}
// The review stopped verify (orchestrator.js): there is nothing to approve on.
const VERIFY_STOPPED =
  "verify was stopped when the review found something to fix; once every blocking finding is dismissed, review this commit again and only verify runs";
const GRADES = { L0: 0, L1: 1, L2: 2, L3: 3, L4: 4 };
const SEVERITY = { P0: 0, P1: 1, P2: 2, P3: 3 };
export function sha256Text(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}
// Is the work's description accepted, with the bytes it has now?
export function workAccepted(ctx) {
  const artifact = "work";
  const file = join(ctx.workDir, `${artifact}.md`);
  if (!existsSync(file))
    return { ok: "unverified", why: `artifact file missing: ${artifact}.md` };
  const path = join(ctx.workDir, "decisions.jsonl");
  const rows = existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  const accepted = rows
    .filter(
      (row) =>
        row.transition === `accept-${artifact}` && row.decision === "approved",
    )
    .at(-1);
  if (!accepted)
    return { ok: false, why: `artifact ${artifact} has never been accepted` };
  return accepted.subject?.digest === sha256Text(readFileSync(file, "utf8"))
    ? { ok: true, why: `artifact ${artifact} accepted at current digest` }
    : {
        ok: false,
        why: `artifact ${artifact} changed after its acceptance (stale acceptance)`,
      };
}
export function evidencePresent(
  { kind = "command", minGrade = "L2", step = null },
  ctx,
) {
  if (GRADES[minGrade] === undefined)
    return { ok: "unverified", why: `unknown grade ${minGrade}` };
  const hit = ctx.state.evidence.some(
    (e) =>
      e.kind === kind &&
      e.status === "passed" &&
      (GRADES[e.grade] ?? -1) >= GRADES[minGrade] &&
      (!ctx.candidate || e.subject === ctx.candidate) &&
      (!step || new RegExp(`(?:^|/)${step}-[0-9]+\\.log$`).test(e.ref ?? "")),
  );
  return {
    ok: hit,
    why: hit
      ? `evidence ${kind} present`
      : `no passed evidence of kind ${kind} at grade >= ${minGrade} for the current candidate`,
  };
}
// The screenshot set of a candidate is what its latest passed verify left
// (screenshot evidence links to that verify through `source`); screenshots
// of earlier verifies of the same candidate are history, not requirements.
export function currentScreenshots(evidence, candidate) {
  const verify = [...evidence]
    .reverse()
    .find(
      (e) =>
        e.kind === "command" &&
        e.status === "passed" &&
        (!candidate || e.subject === candidate) &&
        /(?:^|\/)verify-[0-9]+\.log$/.test(e.ref ?? ""),
    );
  if (!verify) return [];
  return evidence.filter(
    (e) =>
      e.kind === "screenshot" &&
      e.status === "passed" &&
      e.source === verify.ref &&
      (!candidate || e.subject === candidate),
  );
}
// Screenshots of the current candidate's latest verify; when the repository
// is known, each file must still hold the bytes its digest names.
export function screenshotsPresent(ctx) {
  const shots = currentScreenshots(ctx.state.evidence, ctx.candidate);
  if (!shots.length)
    return {
      ok: false,
      why: "no screenshot evidence for the current candidate",
    };
  if (ctx.repoRoot) {
    // Today's screenshot check, not only the digest: evidence recorded
    // under looser rules cannot carry a merge.
    const changed = shots.filter((e) => {
      const checked = checkScreenshotFile(resolveRepoRef(ctx.repoRoot, e.ref));
      return !checked.ok || checked.digest !== e.digest;
    });
    if (changed.length)
      return {
        ok: false,
        why: `screenshot evidence no longer matches its file: ${changed.map((e) => e.ref).join(", ")}`,
      };
  }
  return {
    ok: true,
    why: `${shots.length} screenshot(s) for the current candidate`,
  };
}
export function reviewClear(atMost, ctx) {
  if (SEVERITY[atMost] === undefined)
    return { ok: "unverified", why: `unknown severity ${atMost}` };
  const reviews = ctx.state.evidence.filter(
    (e) =>
      e.kind === "review" && (!ctx.candidate || e.subject === ctx.candidate),
  );
  if (!reviews.length)
    return {
      ok: "unverified",
      why: "no review evidence for the current candidate",
    };
  // Adjudication is current Work-level authority. A no-op fix may keep the
  // candidate SHA, so an older unsuppressed review must not undo a later
  // dismissal. Conversely, a later accept must reopen a formerly suppressed
  // finding; historical suppression alone cannot override that decision.
  const rows = ctx.workDir
    ? readFindingsFile(join(ctx.workDir, "review-findings.jsonl"))
    : [];
  const adjudications = latestAdjudications(rows);
  const severe = reviews
    .flatMap((e) =>
      (e.findings ?? []).filter((f) => {
        const fingerprint = fingerprintFinding(f);
        const verdict = adjudications.get(fingerprint);
        if (verdict) {
          return verdict.action !== "dismiss";
        }
        if (isPreExisting(f)) {
          return false;
        }
        return !(e.suppressedFingerprints ?? []).includes(fingerprint);
      }),
    )
    .filter((f) => (SEVERITY[f.severity] ?? 0) < SEVERITY[atMost]);
  return {
    ok: severe.length === 0,
    why: severe.length
      ? `${severe.length} finding(s) more severe than ${atMost}`
      : `no findings above ${atMost}`,
  };
}
// Whether nothing a run's review found keeps its commit from an approval.
export function reviewStands(repoRoot, state, candidate) {
  return reviewClear(state.run.deliveryChecks?.maxSeverity ?? "P2", {
    state,
    candidate,
    workDir: join(repoRoot, "delivery", "work", state.run.work),
  }).ok === true;
}
// Nobody reviewed a verify-only commit, so every finding of the work above the
// floor, fixed or not, holds it until a person dismisses it (owner's choice).
export function verifyOnlyBlockers(rows, atMost) {
  const ruled = latestAdjudications(rows);
  const above = (row) => row.kind === "finding" && (SEVERITY[row.severity] ?? 0) < SEVERITY[atMost];
  return new Set(
    rows
      .filter((row) => {
        if (!above(row)) return false;
        const verdict = ruled.get(row.fingerprint);
        if (verdict) return verdict.action !== "dismiss";
        return !isPreExisting(row);
      })
      .map((row) => row.fingerprint),
  );
}

function earlierFindings(atMost, ctx) {
  const rows = ctx.workDir ? readFindingsFile(join(ctx.workDir, "review-findings.jsonl")) : [];
  const open = verifyOnlyBlockers(rows, atMost);
  return open.size
    ? { ok: false, why: `${open.size} finding(s) of this work more severe than ${atMost} not dismissed, and nobody reviewed this commit; dismiss each once checked` }
    : { ok: true, why: "verified, not reviewed: no reviewer was configured" };
}

// What approving a commit requires, in the order a person would ask: did
// verify pass on this commit, is the work description the accepted one, are
// there screenshots when the work asks for them, and is every finding above
// the floor dismissed. `checks` is what the run froze when it was created.
// One row, under the name these checks have always had in the ledger.
export function mergeChecks(
  { requireAcceptance = true, maxSeverity = "P2", requireScreenshot = false } = {},
  ctx,
) {
  let verdict = evidencePresent(
    { kind: "command", minGrade: "L2", step: "verify" },
    ctx,
  );
  if (verdict.ok !== true && ctx.state?.steps?.verify?.detail === "stopped")
    verdict = { ...verdict, why: VERIFY_STOPPED };
  if (verdict.ok === true && requireAcceptance) verdict = workAccepted(ctx);
  // UI work proves its real render: screenshots the verify step left for
  // this commit (lessons.md "静态稿拍板 → 返工螺旋").
  if (verdict.ok === true && requireScreenshot) verdict = screenshotsPresent(ctx);
  // A run that pinned the verify-only flow has no reviewer to wait for
  // (WORK-SINGLE-TOOL); its approval records that nobody reviewed it.
  if (verdict.ok === true) {
    verdict = ctx.state?.run?.workflowRef === VERIFY_ONLY_NAME
      ? earlierFindings(maxSeverity, ctx)
      : reviewClear(maxSeverity, ctx);
  }
  return [
    {
      policy: "merge-evidence-floor",
      result:
        verdict.ok === true
          ? "PASS"
          : verdict.ok === "unverified"
            ? "UNVERIFIED"
            : "WAIT_HUMAN",
      reason: verdict.why,
      enforcement: "LOCAL_ENFORCED",
    },
  ];
}
