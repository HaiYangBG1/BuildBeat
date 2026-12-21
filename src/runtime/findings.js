// Review findings account per Work (Git plane, invariant 23: runtime stays
// deletable). Every reviewer finding lands as a row keyed by a fingerprint;
// human adjudications (accept/dismiss) append rows bound to that fingerprint.
// A dismissed fingerprint no longer blocks and later reviewers receive the
// adjudicated history as an anchor — re-litigating a settled verdict takes a
// human decision, not a louder fresh reviewer. (Absorbed from the 30-run
// deploy campaign: memoryless fresh reviewers oscillated between mutually
// exclusive prescriptions and re-litigated accepted designs.)

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { actorFrom } from "./actor.js";

export const ADJUDICATION_ACTIONS = ["accept", "dismiss"];
export const FINDING_SCOPES = ["new", "pre_existing"];

export class FindingsError extends Error {
  constructor(message) {
    super(message);
    this.name = "FindingsError";
  }
}

export function findingsAccountRef(workId) {
  return `delivery/work/${workId}/review-findings.jsonl`;
}

function accountPath(repoRoot, workId) {
  return join(repoRoot, "delivery", "work", workId, "review-findings.jsonl");
}

export function isPreExisting(finding) {
  return finding?.scope === "pre_existing";
}

function normalizeFilePath(raw) {
  const normalized = raw.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  return normalized.length > 0 ? normalized : null;
}

function normalizeCategory(raw) {
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, "-");
  return normalized.length > 0 ? normalized : null;
}

// Validates and normalizes one finding at the envelope boundary so downstream
// code receives strict types without re-checking. Structured fields (file,
// line, category, scope) are additive and optional; omitted scope means "new".
export function normalizeFinding(raw) {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    !/^P[0-3]$/.test(raw.severity ?? "") ||
    typeof raw.summary !== "string"
  ) {
    return {
      ok: false,
      error: "each finding needs severity P0-P3 and a summary",
    };
  }
  const finding = {
    severity: raw.severity,
    summary: raw.summary,
  };
  if (raw.file !== undefined && raw.file !== null) {
    if (typeof raw.file !== "string") {
      return { ok: false, error: "finding file must be a string" };
    }
    const file = normalizeFilePath(raw.file);
    if (file) finding.file = file;
  }
  if (raw.line !== undefined && raw.line !== null) {
    if (typeof raw.line !== "number" || !Number.isSafeInteger(raw.line) || raw.line <= 0) {
      return { ok: false, error: "finding line must be a positive integer" };
    }
    finding.line = raw.line;
  }
  if (raw.category !== undefined && raw.category !== null) {
    if (typeof raw.category !== "string") {
      return { ok: false, error: "finding category must be a string" };
    }
    const category = normalizeCategory(raw.category);
    if (category) finding.category = category;
  }
  if (raw.scope !== undefined && raw.scope !== null) {
    if (typeof raw.scope !== "string" || !FINDING_SCOPES.includes(raw.scope)) {
      return {
        ok: false,
        error: `finding scope must be one of ${FINDING_SCOPES.join("|")}`,
      };
    }
    finding.scope = raw.scope;
  }
  return { ok: true, finding };
}

// Exact ruling identity: same-text findings collide; severity is part of the
// identity so an escalation (P2 -> P0) reopens on its own, and reworded
// findings never silently inherit another finding's dismissal.
export function fingerprintFinding(finding) {
  const normalized = `${finding.severity}|${finding.summary}`
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
}

// Cross-round stable anchor from structured file + category (line numbers and
// summary wording excluded so edits that shift lines or reword prose still map
// to the same anchor for recurrence tracking and metrics). Null when either
// structured field is absent.
export function anchorFingerprintFinding(finding) {
  if (typeof finding?.file !== "string" || typeof finding?.category !== "string") {
    return null;
  }
  const file = normalizeFilePath(finding.file);
  const category = normalizeCategory(finding.category);
  if (!file || !category) {
    return null;
  }
  return createHash("sha256")
    .update(`${file.toLowerCase()}|${category}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

// Compact structured prefix for CLI output; empty when no structured fields exist.
export function formatFindingLocation(finding) {
  const parts = [];
  if (typeof finding?.file === "string" && finding.file.length > 0) {
    parts.push(
      Number.isSafeInteger(finding.line) && finding.line > 0
        ? `${finding.file}:${finding.line}`
        : finding.file,
    );
  }
  if (typeof finding?.category === "string" && finding.category.length > 0) {
    parts.push(`(${finding.category})`);
  }
  return parts.join(" ");
}

// Structured anchors that appeared across at least two distinct runs of a work.
export function repeatedAnchors(rows) {
  const byAnchor = new Map();
  for (const row of rows) {
    if (row.kind !== "finding") {
      continue;
    }
    const anchor = row.anchorFingerprint ?? anchorFingerprintFinding(row);
    if (!anchor) {
      continue;
    }
    let entry = byAnchor.get(anchor);
    if (!entry) {
      entry = {
        anchorFingerprint: anchor,
        file: row.file ?? null,
        category: row.category ?? null,
        runs: new Set(),
        count: 0,
      };
      byAnchor.set(anchor, entry);
    }
    if (row.run) {
      entry.runs.add(row.run);
    }
    entry.count += 1;
  }
  return [...byAnchor.values()]
    .filter((entry) => entry.runs.size >= 2)
    .map((entry) => ({
      anchorFingerprint: entry.anchorFingerprint,
      file: entry.file,
      category: entry.category,
      rounds: entry.runs.size,
      count: entry.count,
    }))
    .sort((a, b) => b.rounds - a.rounds || b.count - a.count || a.anchorFingerprint.localeCompare(b.anchorFingerprint));
}

export function readFindingsAccount(repoRoot, workId) {
  return readFindingsFile(accountPath(repoRoot, workId));
}

export function readFindingsFile(filePath) {
  if (!existsSync(filePath)) {
    return [];
  }
  const rows = [];
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    if (line.length === 0) {
      continue;
    }
    try {
      rows.push(JSON.parse(line));
    } catch {
      throw new FindingsError(`findings account has an invalid line: ${filePath}`);
    }
  }
  return rows;
}

function appendRow(repoRoot, workId, row) {
  const dir = join(repoRoot, "delivery", "work", workId);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "review-findings.jsonl"), `${JSON.stringify(row)}\n`, "utf8");
}

// Latest adjudication wins per fingerprint.
export function latestAdjudications(rows) {
  const map = new Map();
  for (const row of rows) {
    if (row.kind === "adjudication") {
      map.set(row.fingerprint, row);
    }
  }
  return map;
}

// Latest finding row per fingerprint in append order of the most recent
// occurrence. Once any row for a fingerprint is in-scope (not pre_existing),
// an older or later pre_existing row cannot downgrade it back to non-blocking.
export function latestFindingsByFingerprint(rows) {
  const byFingerprint = new Map();
  for (const row of rows) {
    if (row.kind !== "finding") {
      continue;
    }
    const fingerprint =
      typeof row.fingerprint === "string" && row.fingerprint.length > 0
        ? row.fingerprint
        : fingerprintFinding(row);
    const prev = byFingerprint.get(fingerprint);
    const merged =
      prev && !isPreExisting(prev) && isPreExisting(row)
        ? { ...row, fingerprint, scope: "new" }
        : row.fingerprint === fingerprint
          ? row
          : { ...row, fingerprint };
    byFingerprint.delete(fingerprint);
    byFingerprint.set(fingerprint, merged);
  }
  return [...byFingerprint.values()];
}

// Records one review attempt's findings into the account. Fingerprints that
// already have an in-scope finding row are not duplicated; a finding whose
// fingerprint escalated from pre_existing to in-scope (new) is appended so
// verify-only checks, overview, and metrics do not stay masked by the earlier
// pre_existing row. A finding whose fingerprint a human dismissed is recorded
// as a re-raise attempt so the oscillation stays visible in the account.
export function recordReviewFindings(repoRoot, workId, { run, step, attempt, findings, ts }) {
  const rows = readFindingsAccount(repoRoot, workId);
  const adjudicated = latestAdjudications(rows);
  const known = new Set(rows.filter((row) => row.kind === "finding").map((row) => row.fingerprint));
  const knownInScope = new Set(
    rows
      .filter((row) => row.kind === "finding" && !isPreExisting(row))
      .map((row) => row.fingerprint),
  );
  const recorded = [];
  for (const [index, finding] of findings.entries()) {
    const fingerprint = fingerprintFinding(finding);
    const anchorFingerprint = anchorFingerprintFinding(finding);
    const dismissed = adjudicated.get(fingerprint)?.action === "dismiss";
    const escalated = !isPreExisting(finding) && !knownInScope.has(fingerprint);
    if (known.has(fingerprint) && !dismissed && !escalated) {
      continue;
    }
    const row = {
      ts,
      kind: "finding",
      run,
      step,
      attempt,
      id: `F-${run}-${step}-${attempt}-${index + 1}`,
      severity: finding.severity,
      summary: finding.summary,
      fingerprint,
      ...(finding.file ? { file: finding.file } : {}),
      ...(finding.line ? { line: finding.line } : {}),
      ...(finding.category ? { category: finding.category } : {}),
      ...(finding.scope ? { scope: finding.scope } : {}),
      ...(anchorFingerprint ? { anchorFingerprint } : {}),
      ...(dismissed ? { reRaised: true } : {}),
    };
    appendRow(repoRoot, workId, row);
    known.add(fingerprint);
    if (!isPreExisting(finding)) {
      knownInScope.add(fingerprint);
    }
    recorded.push(row);
  }
  return recorded;
}

export function adjudicateFinding(repoRoot, workId, { fingerprint, action, by, as, actor, note, ts }) {
  if (!ADJUDICATION_ACTIONS.includes(action)) {
    throw new FindingsError(`action must be one of ${ADJUDICATION_ACTIONS.join("|")}, got: ${action}`);
  }
  const rows = readFindingsAccount(repoRoot, workId);
  const finding = rows.find((row) => row.kind === "finding" && row.fingerprint === fingerprint);
  if (!finding) {
    throw new FindingsError(
      `no recorded finding with fingerprint ${fingerprint}; adjudications bind to recorded findings only`,
    );
  }
  const who = actorFrom({ actor, by, as, repoRoot });
  const row = {
    ts: ts ?? new Date().toISOString(),
    kind: "adjudication",
    fingerprint,
    action,
    by: who.id,
    actor: who,
    ...(note ? { note } : {}),
  };
  appendRow(repoRoot, workId, row);
  return { ...row, summary: finding.summary, severity: finding.severity };
}

// Compact anchor for worker input (BUILDBEAT_INPUT): the full adjudicated
// history plus open findings, capped so the env payload stays small.
const ANCHOR_CAP = 50;
const SUMMARY_CAP = 300;

export function buildAnchor(repoRoot, workId) {
  const rows = readFindingsAccount(repoRoot, workId);
  if (rows.length === 0) {
    return null;
  }
  const adjudicated = latestAdjudications(rows);
  const entries = latestFindingsByFingerprint(rows).map((row) => ({
    fingerprint: row.fingerprint,
    ...(row.anchorFingerprint ? { anchorFingerprint: row.anchorFingerprint } : {}),
    severity: row.severity,
    ...(row.file ? { file: row.file } : {}),
    ...(row.line ? { line: row.line } : {}),
    ...(row.category ? { category: row.category } : {}),
    ...(row.scope ? { scope: row.scope } : {}),
    summary:
      row.summary.length > SUMMARY_CAP ? `${row.summary.slice(0, SUMMARY_CAP)}…` : row.summary,
    adjudication: adjudicated.get(row.fingerprint)?.action ?? "open",
  }));
  return {
    account: findingsAccountRef(workId),
    findings: entries.slice(-ANCHOR_CAP),
  };
}
