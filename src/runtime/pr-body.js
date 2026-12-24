// Pure-local pull-request body generator (`status --work <ID> --pr-body`):
// summarizes a work's goal, external references, verification/review evidence,
// finding adjudications, close-out promotions, and human-confirmed acceptance
// items into Markdown that can be piped into `gh pr create --body-file -`,
// `glab mr create`, or any other Git host. Reads local Git and BuildBeat
// records only — zero network calls, zero platform tokens, zero local paths.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { VERIFY_ONLY_NAME } from "../engine/workflow.js";
import { describeActor } from "./actor.js";
import { checkPromotions, readResult, textLines } from "./closeout.js";
import {
  fingerprintFinding,
  formatFindingLocation,
  isPreExisting,
  latestAdjudications,
  readFindingsAccount,
} from "./findings.js";
import { computeOverview, readJsonl, runsFor } from "./overview.js";
import { parseLinks } from "./threads.js";
import { computeWorkCost } from "./work-cost.js";

const SEVERITY = { P0: 0, P1: 1, P2: 2, P3: 3 };
const GOAL_HEADINGS = /^(?:goal|目标|目的)$/i;
const ACCEPTANCE_HEADINGS = /^(?:acceptance|验收|验收标准)$/i;
const HUMAN_ACCEPTANCE_LEAD =
  /^(?:confirmed by a person|human(?:-confirmed| confirmation| checks?)?|只有人或线上能确认|只有人能确认|由人或线上确认|由人确认|要人确认|人工确认|人或线上确认)(?:\s*[:：]\s*(.*))?$/i;
const MACHINE_ACCEPTANCE_LEAD =
  /^(?:checked by machine|machine(?:-checked)?|机器检查|机器可查|机器验收)(?:\s*[:：]|$)/i;
const MAX_NONBLOCKING = 10;

// Strips repository root prefixes to relative paths and redacts machine-local
// absolute filesystem paths (file:/// URIs, common Unix roots, and Windows
// drive paths with `/` or `\`) without corrupting HTTP(S) URLs, API routes,
// or trailing CJK punctuation.
const PATH_STOP = "[^\\s`\"')\\]>,;，。、；：！？（）【】《》“”‘’]+";
const HOST_ABS_PATH = new RegExp(
  `file:\\/\\/\\/${PATH_STOP}` +
    `|(?<![A-Za-z0-9:/._-])(?:\\/(?:Users|home|private|var|tmp|Volumes|root|mnt|opt|srv|etc|usr|workspace|runner|github\\/workspace|cygdrive)\\/${PATH_STOP}|[A-Za-z]:[\\\\/]${PATH_STOP})`,
  "g",
);

function sanitizePaths(text, roots) {
  let out = String(text ?? "");
  for (const root of roots) {
    if (!root) continue;
    for (const variant of new Set([root, root.replaceAll("\\", "/")])) {
      const normalized = variant.replace(/[\\/]+$/, "");
      if (!normalized) continue;
      out = out.split(`file://${normalized}/`).join("");
      out = out.split(`file://${normalized}`).join(".");
      out = out.split(`${normalized}/`).join("");
      out = out.split(`${normalized}\\`).join("");
      out = out.split(normalized).join(".");
    }
  }
  return out.replace(HOST_ABS_PATH, "<local-path>");
}

// Extracts markdown sections keyed by level-2 heading text (outside fenced
// code blocks and HTML comments, via textLines).
function parseSections(markdown) {
  let title = null;
  const sections = [];
  let current = null;
  for (const raw of textLines(markdown)) {
    const trimmed = raw.trim();
    const h1 = /^#\s+(.+)$/.exec(trimmed);
    if (h1 && title === null && sections.length === 0 && !current) {
      title = h1[1].trim();
      continue;
    }
    const h2 = /^##\s+(.+)$/.exec(trimmed);
    if (h2) {
      current = { heading: h2[1].trim(), lines: [] };
      sections.push(current);
      continue;
    }
    if (current) {
      current.lines.push(raw);
    }
  }
  return { title, sections };
}

function sectionBody(sections, pattern) {
  const found = sections.find((item) => pattern.test(item.heading));
  if (!found) return [];
  const lines = [...found.lines];
  while (lines.length && lines[0].trim() === "") lines.shift();
  while (lines.length && lines.at(-1).trim() === "") lines.pop();
  return lines;
}

function unwrapHeadingLabel(line) {
  return line
    .replace(/^###\s+|^[-*+]\s+/, "")
    .replace(/^\*\*([^*]+)\*\*/, "$1")
    .replace(/^__([^_]+)__/, "$1")
    .trim();
}

// Lines in Acceptance that name human- or production-only confirmation.
function humanChecksFrom(sections) {
  const lines = sectionBody(sections, ACCEPTANCE_HEADINGS);
  if (lines.length === 0) return [];
  const out = [];
  let capturing = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (capturing && out.length > 0) capturing = false;
      continue;
    }
    const unwrapped = unwrapHeadingLabel(trimmed);
    if (MACHINE_ACCEPTANCE_LEAD.test(unwrapped)) {
      capturing = false;
      continue;
    }
    const human = HUMAN_ACCEPTANCE_LEAD.exec(unwrapped);
    if (human) {
      capturing = true;
      const tail = (human[1] ?? "").trim();
      if (tail) out.push(tail);
      continue;
    }
    if (capturing) {
      if (/^###\s+/.test(trimmed)) {
        capturing = false;
        continue;
      }
      out.push(trimmed.replace(/^[-*+]\s+/, ""));
    }
  }
  return out;
}

function attemptNumber(runId) {
  return Number(/-(\d+)$/.exec(String(runId))?.[1] ?? 0);
}

function latestRunDetails(repoRoot, workId, runs) {
  const live = runs.filter((run) => run.status !== "SUPERSEDED");
  const latest = live.at(-1) ?? null;
  if (!latest) return null;
  if (latest.state) {
    const space = latest.state.workspaces?.[latest.id] ?? {};
    return {
      id: latest.id,
      status: latest.status,
      workflow: latest.workflow,
      approval: latest.approval,
      approved: latest.approved,
      deliveryChecks: latest.state.run?.deliveryChecks ?? {},
      base: space.base ?? latest.state.run?.base ?? null,
      candidate: latest.candidate ?? space.candidate ?? null,
      finishedAt: latest.lastAt ?? null,
      evidence: latest.state.evidence ?? [],
      terminalReason: latest.terminal?.reason ?? null,
    };
  }
  const path = join(repoRoot, "delivery", "work", workId, "runs", latest.id, "run-record.json");
  if (!existsSync(path)) {
    return {
      id: latest.id,
      status: latest.status,
      workflow: latest.workflow,
      approval: latest.approval,
      approved: latest.approved,
      deliveryChecks: {},
      base: null,
      candidate: latest.candidate ?? null,
      finishedAt: latest.lastAt ?? null,
      evidence: [],
      terminalReason: latest.terminal?.reason ?? null,
    };
  }
  let record = {};
  try {
    record = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    record = {};
  }
  const space = record.workspaces?.[latest.id] ?? {};
  return {
    id: latest.id,
    status: latest.status,
    workflow: latest.workflow,
    approval: latest.approval,
    approved: latest.approved,
    deliveryChecks: record.deliveryChecks ?? {},
    base: space.base ?? null,
    candidate: latest.candidate ?? space.candidate ?? null,
    finishedAt: record.finishedAt ?? latest.lastAt ?? null,
    evidence: Array.isArray(record.evidence) ? record.evidence : [],
    terminalReason: latest.terminal?.reason ?? null,
  };
}

export function renderPrBody(repoRoot, workId) {
  const workDir = join(repoRoot, "delivery", "work", workId);
  const workPath = join(workDir, "work.md");
  if (!existsSync(workPath)) {
    throw new Error(`delivery/work/${workId}/work.md is missing`);
  }
  const roots = [repoRoot];
  try {
    const real = realpathSync(repoRoot);
    if (!roots.includes(real)) roots.push(real);
  } catch {
    // keep repoRoot alone
  }
  const clean = (value) => sanitizePaths(value, roots);

  const workText = readFileSync(workPath, "utf8");
  const resultPath = join(workDir, "result.md");
  const resultText = existsSync(resultPath) ? readFileSync(resultPath, "utf8") : null;
  const { title, sections } = parseSections(workText);
  const workLinks = parseLinks(workText);
  const resultLinks = resultText !== null ? parseLinks(resultText) : { links: [], refs: [] };
  const refs = [...new Set([...workLinks.refs, ...resultLinks.refs])];
  const links = [...workLinks.links, ...resultLinks.links].filter(
    (link, index, all) =>
      all.findIndex((item) => item.kind === link.kind && item.to === link.to) === index,
  );

  const row = computeOverview(repoRoot, { work: workId })[0];
  const runs = runsFor(repoRoot, workId);
  const latest = latestRunDetails(repoRoot, workId, runs);
  const cost = runs.length > 0 ? computeWorkCost(repoRoot, workId) : null;
  const decisions = readJsonl(join(workDir, "decisions.jsonl"));
  const findingRows = readFindingsAccount(repoRoot, workId);
  const adjudications = latestAdjudications(findingRows);
  const maxSeverity = latest?.deliveryChecks?.maxSeverity ?? "P2";
  const severityLimit = SEVERITY[maxSeverity] ?? SEVERITY.P2;
  const isBlockingSeverity = (severity) => (SEVERITY[severity] ?? 0) < severityLimit;

  // Detect findings recorded by a newer review whose run-record is not in Git
  // (e.g. waiting on another machine) so PR body stays consistent with check --ready.
  const isNewerRun = (run) => {
    if (!latest || !run || run === latest.id) return false;
    const rowAttempt = attemptNumber(run);
    const latestAttempt = attemptNumber(latest.id);
    if (rowAttempt > 0 && latestAttempt > 0 && rowAttempt !== latestAttempt) {
      return rowAttempt > latestAttempt;
    }
    return false;
  };
  const latestReviewEvidence = latest
    ? [...latest.evidence]
        .reverse()
        .find(
          (item) =>
            item.kind === "review" &&
            (!latest.candidate || item.subject === latest.candidate),
        )
    : null;
  // Use the latest run that actually reached review (even if a newer run
  // failed verify before review) so findings already cleared in an earlier
  // passing review are not revived as open blockers.
  const latestReviewedRun = runs.filter((run) => run.reviewed).at(-1) ?? null;
  const latestReviewFingerprints = Array.isArray(latestReviewEvidence?.findings)
    ? new Set(latestReviewEvidence.findings.map(fingerprintFinding))
    : latestReviewedRun?.reviewed ?? null;
  const newerFindings = findingRows.filter(
    (item) => item.kind === "finding" && isNewerRun(item.run),
  );
  const newerRunId = newerFindings.at(-1)?.run ?? null;
  const newerFingerprints = new Set(newerFindings.map((item) => item.fingerprint));

  // Deduplicate finding rows by fingerprint so reRaised entries do not
  // duplicate adjudicated rulings in the summary.
  const uniqueFindings = [];
  const seenFingerprints = new Set();
  for (const item of [...(row?.findings ?? [])].reverse()) {
    if (seenFingerprints.has(item.fingerprint)) continue;
    seenFingerprints.add(item.fingerprint);
    uniqueFindings.push(item);
  }
  uniqueFindings.reverse();

  // Matches policy.js: a finding above maxSeverity blocks if it is open (and
  // not pre_existing) OR explicitly accepted while present in the latest/newer
  // review (even if pre_existing).
  const raisedInCurrent = (item) => {
    if (newerFingerprints.has(item.fingerprint)) return true;
    if (item.adjudication === "open") return true;
    if (latestReviewFingerprints) return latestReviewFingerprints.has(item.fingerprint);
    return true;
  };
  const openBlocking = uniqueFindings.filter((item) => {
    if (item.requiresDismissal) return true;
    if (!isBlockingSeverity(item.severity)) return false;
    const verdict = adjudications.get(item.fingerprint);
    if (verdict?.action === "dismiss") return false;
    if (verdict?.action === "accept") return raisedInCurrent(item);
    if (isPreExisting(item)) return false;
    return item.adjudication === "open" || newerFingerprints.has(item.fingerprint);
  });
  const ruled = uniqueFindings.filter((item) => adjudications.has(item.fingerprint));
  const nonBlocking = uniqueFindings.filter(
    (item) =>
      !item.requiresDismissal &&
      !adjudications.has(item.fingerprint) &&
      (item.adjudication === "open" || newerFingerprints.has(item.fingerprint)) &&
      (isPreExisting(item) || !isBlockingSeverity(item.severity)),
  );

  const lines = [];
  lines.push("## Summary");
  lines.push("");
  if (title) {
    lines.push(`**${workId}**: ${clean(title)}`);
  } else {
    lines.push(`**${workId}**`);
  }
  const goal = sectionBody(sections, GOAL_HEADINGS);
  if (goal.length > 0) {
    lines.push("");
    lines.push(...goal.map(clean));
  }

  if (refs.length > 0 || links.length > 0) {
    lines.push("");
    lines.push("## References");
    lines.push("");
    for (const ref of refs) {
      lines.push(`- Ref: ${clean(ref)}`);
    }
    for (const link of links) {
      lines.push(`- ${link.kind}: \`${link.to}\``);
    }
  }

  lines.push("");
  lines.push("## BuildBeat Evidence");
  lines.push("");
  const displayStage = newerRunId
    ? `PENDING_REVIEW (uncommitted ${newerRunId})`
    : (row?.stage ?? "UNKNOWN");
  lines.push(`- **Work**: \`${workId}\` (\`${displayStage}\`)`);
  let latestVerify = null;
  if (latest) {
    const range =
      latest.base && latest.candidate
        ? ` (\`${latest.base.slice(0, 7)}..${latest.candidate.slice(0, 7)}\`)`
        : "";
    const candidate = latest.candidate ? `\`${latest.candidate}\`${range}` : "(none)";
    const supersededNote = newerRunId ? ` (superseded by uncommitted \`${newerRunId}\`)` : "";
    lines.push(`- **Latest run**: \`${latest.id}\` — \`${latest.status}\` on ${candidate}${supersededNote}`);
    latestVerify = [...latest.evidence]
      .reverse()
      .find(
        (item) =>
          item.kind === "command" &&
          (!latest.candidate || item.subject === latest.candidate) &&
          /(?:^|\/)verify-[0-9]+\.log$/.test(item.ref ?? ""),
      );
    lines.push(
      `- **Verification**: ${latestVerify ? `${latestVerify.status} (${latestVerify.grade ?? "?"})` : latest.status === "WAITING_HUMAN" ? "stopped when the review found something to fix" : "not recorded"}`,
    );
    const screenshots = latestVerify
      ? latest.evidence.filter(
          (item) =>
            item.kind === "screenshot" &&
            item.status === "passed" &&
            item.source === latestVerify.ref &&
            (!latest.candidate || item.subject === latest.candidate),
        )
      : [];
    if (screenshots.length > 0) {
      lines.push(`- **Screenshots**: ${screenshots.length} verified PNG(s)`);
    }
    if (latest.workflow === VERIFY_ONLY_NAME) {
      lines.push(
        latestVerify?.status === "passed"
          ? "- **Independent review**: verified, not reviewed (`verify-only`)"
          : "- **Independent review**: not reviewed (`verify-only`; verification did not pass)",
      );
    } else {
      const rounds = cost ? ` (${cost.reviewRounds} round${cost.reviewRounds === 1 ? "" : "s"})` : "";
      if (!latestReviewEvidence) {
        lines.push("- **Independent review**: not recorded");
      } else if (newerRunId) {
        lines.push(
          `- **Independent review**: pending — newer review \`${newerRunId}\` recorded findings without a committed run record`,
        );
      } else if (openBlocking.length > 0 && latestReviewEvidence.status === "passed") {
        lines.push(
          `- **Independent review**: blocked by ${openBlocking.length} finding(s) above \`${maxSeverity}\`${rounds}`,
        );
      } else {
        lines.push(`- **Independent review**: ${latestReviewEvidence.status}${rounds}`);
      }
    }
  } else {
    lines.push("- **Latest run**: none (not reviewed)");
  }

  const mergeDecision = decisions
    .filter(
      (item) =>
        item.transition === "enter-wait-merge" &&
        item.adopted === undefined,
    )
    .at(-1);
  if (mergeDecision && mergeDecision.decision === "approved" && (!latest || mergeDecision.run === latest.id)) {
    lines.push(
      `- **Approval**: locally approved by ${describeActor(mergeDecision)} (\`${mergeDecision.decisionRef ?? "-"}\`)`,
    );
  } else if (mergeDecision && mergeDecision.decision === "rejected" && (!latest || mergeDecision.run === latest.id)) {
    const why = mergeDecision.reason ? `: ${clean(mergeDecision.reason)}` : "";
    lines.push(
      `- **Approval**: rejected by ${describeActor(mergeDecision)}${why}`,
    );
  } else if (newerRunId) {
    lines.push(
      `- **Approval**: not ready — newer review \`${newerRunId}\` recorded findings without a committed run record`,
    );
  } else if (latest?.approval === "pr") {
    if (latest.status === "SUCCEEDED") {
      lines.push("- **Approval**: delegated to pull request review (`approval: pr`)");
    } else if (latest.status === "WAITING_HUMAN") {
      lines.push("- **Approval**: waiting for blocking findings to be resolved (`approval: pr`)");
    } else if (latest.status === "FAILED") {
      lines.push("- **Approval**: not ready — verification or scope check failed (`approval: pr`)");
    } else if (latest.status === "CANCELLED") {
      const why = latest.terminalReason ? ` (${clean(latest.terminalReason)})` : "";
      lines.push(`- **Approval**: not ready — latest run cancelled${why} (\`approval: pr\`)`);
    } else {
      lines.push(`- **Approval**: not ready — latest run is \`${latest.status}\` (\`approval: pr\`)`);
    }
  } else if (latest?.status === "WAITING_HUMAN") {
    lines.push("- **Approval**: waiting for local human decision");
  }

  if (openBlocking.length > 0 || ruled.length > 0 || nonBlocking.length > 0) {
    lines.push("");
    lines.push("### Review Findings");
    lines.push("");
    if (openBlocking.length > 0) {
      lines.push(`- **Open blocking (${openBlocking.length})**:`);
      for (const item of openBlocking) {
        const loc = clean(formatFindingLocation(item));
        lines.push(`  - \`[${item.severity} ${item.fingerprint}]\`${loc ? ` \`${loc}\`` : ""} ${clean(item.summary)}`);
      }
    }
    if (ruled.length > 0) {
      lines.push(`- **Adjudicated (${ruled.length})**:`);
      for (const item of ruled) {
        const verdict = adjudications.get(item.fingerprint);
        const note = verdict?.note ? ` — ${clean(verdict.note)}` : "";
        lines.push(
          `  - \`[${item.severity} ${item.fingerprint}]\` ${verdict.action} by ${describeActor(verdict)}${note}: ${clean(item.summary)}`,
        );
      }
    }
    if (nonBlocking.length > 0) {
      lines.push(`- **Non-blocking notes (${nonBlocking.length})**:`);
      for (const item of nonBlocking.slice(0, MAX_NONBLOCKING)) {
        const loc = clean(formatFindingLocation(item));
        const tag = isPreExisting(item) ? " (pre-existing)" : "";
        lines.push(`  - \`[${item.severity}]\`${loc ? ` \`${loc}\`` : ""} ${clean(item.summary)}${tag}`);
      }
      if (nonBlocking.length > MAX_NONBLOCKING) {
        lines.push(`  - ...and ${nonBlocking.length - MAX_NONBLOCKING} more`);
      }
    }
  }

  const page = readResult(repoRoot, workId);
  if (page.exists && !page.draft) {
    lines.push("");
    lines.push("## Close-out");
    lines.push("");
    if (page.summary) {
      lines.push(clean(page.summary));
    }
    if (page.promotions.length > 0) {
      const checked = checkPromotions(repoRoot, workId, page.promotions);
      lines.push("");
      lines.push("Written into the project:");
      for (const item of checked) {
        lines.push(
          item.ok
            ? `- ✓ \`${item.path}\` @ \`${item.commit.slice(0, 7)}\``
            : `- ✗ ${clean(item.problem)}`,
        );
      }
    }
  }

  const humanChecks = humanChecksFrom(sections);
  if (humanChecks.length > 0) {
    lines.push("");
    lines.push("## Human Confirmation");
    lines.push("");
    for (const item of humanChecks) {
      lines.push(`- [ ] ${clean(item)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
