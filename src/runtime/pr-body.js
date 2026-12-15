// Pure-local pull-request body generator (`status --work <ID> --pr-body`):
// summarizes a work's goal, external references, verification/review evidence,
// finding adjudications, close-out promotions, and human-confirmed acceptance
// items into Markdown that can be piped into `gh pr create --body-file -`,
// `glab mr create`, or any other Git host. Reads local Git and BuildBeat
// records only — zero network calls, zero platform tokens, zero local paths.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { VERIFY_ONLY_NAME } from "../engine/workflow.js";
import { describeActor } from "./actor.js";
import { checkPromotions, readResult, textLines } from "./closeout.js";
import {
  formatFindingLocation,
  isPreExisting,
  latestAdjudications,
  readFindingsAccount,
} from "./findings.js";
import { computeOverview, readJsonl, runsFor } from "./overview.js";
import { parseLinks } from "./threads.js";
import { computeWorkCost } from "./work-cost.js";

const GOAL_HEADINGS = /^(?:goal|目标|目的)$/i;
const ACCEPTANCE_HEADINGS = /^(?:acceptance|验收|验收标准)$/i;
const HUMAN_ACCEPTANCE_LEAD = /^(?:confirmed by a person|human(?:-confirmed)?|只有人或线上能确认|人工确认|人或线上确认)\s*[:：]\s*(.*)$/i;
const MACHINE_ACCEPTANCE_LEAD = /^(?:checked by machine|机器检查|机器可查)\s*[:：]/i;
const MAX_NONBLOCKING = 10;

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
    const human = HUMAN_ACCEPTANCE_LEAD.exec(trimmed);
    if (human) {
      capturing = true;
      if (human[1].trim()) out.push(human[1].trim());
      continue;
    }
    if (MACHINE_ACCEPTANCE_LEAD.test(trimmed)) {
      capturing = false;
      continue;
    }
    if (capturing) {
      out.push(trimmed.replace(/^[-*+]\s+/, ""));
    }
  }
  return out;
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
      base: space.base ?? latest.state.run?.base ?? null,
      candidate: latest.candidate ?? space.candidate ?? null,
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
      base: null,
      candidate: latest.candidate ?? null,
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
    base: space.base ?? null,
    candidate: latest.candidate ?? space.candidate ?? null,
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
  const workText = readFileSync(workPath, "utf8");
  const { title, sections } = parseSections(workText);
  const { links, refs } = parseLinks(workText);
  const row = computeOverview(repoRoot, { work: workId })[0];
  const runs = runsFor(repoRoot, workId);
  const latest = latestRunDetails(repoRoot, workId, runs);
  const cost = runs.length > 0 ? computeWorkCost(repoRoot, workId) : null;
  const decisions = readJsonl(join(workDir, "decisions.jsonl"));
  const findingRows = readFindingsAccount(repoRoot, workId);
  const adjudications = latestAdjudications(findingRows);

  const lines = [];
  lines.push("## Summary");
  lines.push("");
  if (title) {
    lines.push(`**${workId}**: ${title}`);
  } else {
    lines.push(`**${workId}**`);
  }
  const goal = sectionBody(sections, GOAL_HEADINGS);
  if (goal.length > 0) {
    lines.push("");
    lines.push(...goal);
  }

  if (refs.length > 0 || links.length > 0) {
    lines.push("");
    lines.push("## References");
    lines.push("");
    for (const ref of refs) {
      lines.push(`- Ref: ${ref}`);
    }
    for (const link of links) {
      lines.push(`- ${link.kind}: \`${link.to}\``);
    }
  }

  lines.push("");
  lines.push("## BuildBeat Evidence");
  lines.push("");
  lines.push(`- **Work**: \`${workId}\` (\`${row?.stage ?? "UNKNOWN"}\`)`);
  if (latest) {
    const range =
      latest.base && latest.candidate
        ? ` (\`${latest.base.slice(0, 7)}..${latest.candidate.slice(0, 7)}\`)`
        : "";
    const candidate = latest.candidate ? `\`${latest.candidate}\`${range}` : "(none)";
    lines.push(`- **Latest run**: \`${latest.id}\` — \`${latest.status}\` on ${candidate}`);
    const verify = [...latest.evidence]
      .reverse()
      .find(
        (item) =>
          item.kind === "command" &&
          (!latest.candidate || item.subject === latest.candidate) &&
          /(?:^|\/)verify-[0-9]+\.log$/.test(item.ref ?? ""),
      );
    lines.push(
      `- **Verification**: ${verify ? `${verify.status} (${verify.grade ?? "?"})` : "not recorded"}`,
    );
    const screenshots = verify
      ? latest.evidence.filter(
          (item) =>
            item.kind === "screenshot" &&
            item.status === "passed" &&
            item.source === verify.ref &&
            (!latest.candidate || item.subject === latest.candidate),
        )
      : [];
    if (screenshots.length > 0) {
      lines.push(`- **Screenshots**: ${screenshots.length} verified PNG(s)`);
    }
    if (latest.workflow === VERIFY_ONLY_NAME) {
      lines.push("- **Independent review**: verified, not reviewed (`verify-only`)");
    } else {
      const reviewEvidence = [...latest.evidence]
        .reverse()
        .find(
          (item) =>
            item.kind === "review" &&
            (!latest.candidate || item.subject === latest.candidate),
        );
      const rounds = cost ? ` (${cost.reviewRounds} round${cost.reviewRounds === 1 ? "" : "s"})` : "";
      lines.push(
        `- **Independent review**: ${reviewEvidence ? `${reviewEvidence.status}${rounds}` : "not recorded"}`,
      );
    }
  } else {
    lines.push("- **Latest run**: none (not reviewed)");
  }

  const mergeApproval = decisions
    .filter(
      (item) =>
        item.transition === "enter-wait-merge" &&
        item.decision === "approved" &&
        item.adopted === undefined,
    )
    .at(-1);
  if (mergeApproval && (!latest || mergeApproval.run === latest.id)) {
    lines.push(
      `- **Approval**: locally approved by ${describeActor(mergeApproval)} (\`${mergeApproval.decisionRef ?? "-"}\`)`,
    );
  } else if (latest?.approval === "pr") {
    lines.push(
      latest.status === "SUCCEEDED"
        ? "- **Approval**: delegated to pull request review (`approval: pr`)"
        : "- **Approval**: waiting for blocking findings to be resolved (`approval: pr`)",
    );
  } else if (latest?.status === "WAITING_HUMAN") {
    lines.push("- **Approval**: waiting for local human decision");
  }

  // Findings: open blocking, ruled findings (dismiss/accept), and non-blocking notes.
  const findings = row?.findings ?? [];
  const openBlocking = findings.filter(
    (item) =>
      (item.severity === "P0" || item.severity === "P1") &&
      item.adjudication === "open" &&
      !isPreExisting(item),
  );
  const ruled = findings.filter((item) => adjudications.has(item.fingerprint));
  const nonBlocking = findings.filter(
    (item) =>
      !adjudications.has(item.fingerprint) &&
      item.adjudication === "open" &&
      (isPreExisting(item) || (item.severity !== "P0" && item.severity !== "P1")),
  );

  if (openBlocking.length > 0 || ruled.length > 0 || nonBlocking.length > 0) {
    lines.push("");
    lines.push("### Review Findings");
    lines.push("");
    if (openBlocking.length > 0) {
      lines.push(`- **Open blocking (${openBlocking.length})**:`);
      for (const item of openBlocking) {
        const loc = formatFindingLocation(item);
        lines.push(`  - \`[${item.severity} ${item.fingerprint}]\`${loc ? ` \`${loc}\`` : ""} ${item.summary}`);
      }
    }
    if (ruled.length > 0) {
      lines.push(`- **Adjudicated (${ruled.length})**:`);
      for (const item of ruled) {
        const verdict = adjudications.get(item.fingerprint);
        const note = verdict?.note ? ` — ${verdict.note}` : "";
        lines.push(
          `  - \`[${item.severity} ${item.fingerprint}]\` ${verdict.action} by ${describeActor(verdict)}${note}: ${item.summary}`,
        );
      }
    }
    if (nonBlocking.length > 0) {
      lines.push(`- **Non-blocking notes (${nonBlocking.length})**:`);
      for (const item of nonBlocking.slice(0, MAX_NONBLOCKING)) {
        const loc = formatFindingLocation(item);
        const tag = isPreExisting(item) ? " (pre-existing)" : "";
        lines.push(`  - \`[${item.severity}]\`${loc ? ` \`${loc}\`` : ""} ${item.summary}${tag}`);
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
      lines.push(page.summary);
    }
    if (page.promotions.length > 0) {
      const checked = checkPromotions(repoRoot, workId, page.promotions);
      lines.push("");
      lines.push("Written into the project:");
      for (const item of checked) {
        lines.push(
          item.ok
            ? `- ✓ \`${item.path}\` @ \`${item.commit.slice(0, 7)}\``
            : `- ✗ ${item.problem}`,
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
      lines.push(`- [ ] ${item}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
