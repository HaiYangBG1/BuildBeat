// `buildbeat review` without --work (WORK-SELF-REVIEW): a self check of the
// current branch before its pull request. The reviewer and the project's own
// tests run at the same time, each in a checkout of its own; the review is
// reported as soon as it is in, and something to fix stops the tests, which
// would only judge code that is about to change. Nothing is written to the
// repository's files, index, branches or records, and the result approves
// nothing.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { loadReviewConfig, STALL_MS, TIME_LIMITS } from "../cli/review-config.js";
import { resolveActor } from "../runtime/actor.js";
import { checkRequires } from "../runtime/env-contract.js";
import { formatLimit, formatMs } from "../runtime/hints.js";
import { PROJECT_CONFIG } from "../runtime/overview-repos.js";
import { mainlineOf } from "../runtime/work-start.js";
import { verificationSlot } from "../runtime/verification-slots.js";
import { acquireLock, readback, releaseLock } from "../workspace/workspace-manager.js";
import { captureChange, captureWorkingTree, carriedOver, commitSubjects, locate, mainlineBase, readableDiff } from "./change.js";
import { readGoal } from "./goal.js";
import { start } from "./process.js";
import { buildPrompt, restOfDiff } from "./prompt.js";
import { sayItems, sayLeftOut, sayNext, sayReview, sayStart, sayTests } from "./report.js";
import { answerSchema, chooseReviewer, commandArgs, commandEnv, readAnswer, reviewCommand } from "./reviewer.js";
import { git, gitOr, openSession } from "./session.js";
import { blockedInARow, openItems, readState, readTests, stateDir, writeState, writeTests } from "./state.js";

const TEST_LOCK = "active-run";
const TEST_LOCK_WAIT_MS = 30 * 60 * 1000;
// After this many reviews in a row with something to fix, a person decides.
const ROUNDS_BEFORE_ASKING = 3;

const lockOf = (dir) => `self-review-${basename(dir)}`;
const busy = (error) => (error.lock ? new Error(`this branch is being reviewed already: ${error.lock.detail}`) : error);
const quoted = (word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);
// What was asked for this time and is only remembered once a review came back.
const givenAgain = (options) =>
  `${options.fresh ? " --fresh" : ""}${["issue", "base", "reviewer"].filter((name) => options[name]).map((name) => ` --${name} ${quoted(options[name])}`).join("")}`;
const commandFor = (repoLabel) => `buildbeat review${repoLabel === "." ? "" : ` --repo ${repoLabel}`}`;

function readConfig(repoRoot) {
  if (!existsSync(join(repoRoot, PROJECT_CONFIG))) {
    return null;
  }
  const config = loadReviewConfig(repoRoot, null, { workers: false });
  return {
    reviewer: config.adapterConfigs.reviewer ?? null,
    verifier: config.adapterConfigs.verifier ?? null,
    requires: config.requires,
    vars: config.envelope?.vars ?? null,
    verifierPrompt: config.envelope?.prompts?.verifier?.text ?? null,
    clean: (text) => config.redact.reduce((out, pattern) => out.replace(pattern, "<REDACTED>"), text),
  };
}

// The start named with --base, { name, commit, mainline }, holds for the
// rounds after it too, until the mainline has taken the branch past it (a
// branch stacked on another one, once that one is merged).
function rememberedStart(repoRoot, state) {
  if (!state?.named) {
    return null;
  }
  const now = mainlineBase(repoRoot);
  const passed = now && now !== state.named.mainline && gitOr(repoRoot, ["merge-base", "--is-ancestor", state.named.commit, now], null) !== null;
  return passed || gitOr(repoRoot, ["cat-file", "-t", state.named.commit], "").trim() !== "commit" ? null : state.named;
}

// Earlier rounds speak about this branch until what they saw has reached the
// mainline, or the change starts further back than they looked.
function stillApplies(state, change) {
  const { repoRoot, base } = change;
  if (gitOr(repoRoot, ["cat-file", "-t", state.commit], "").trim() !== "commit") {
    return false;
  }
  if (base !== state.base && gitOr(repoRoot, ["merge-base", "--is-ancestor", base, state.base], null) !== null) {
    return false;
  }
  const differs = new Set(git(repoRoot, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", state.commit, base]).split("\0"));
  return state.files.some((path) => differs.has(path));
}

// What makes the earlier rounds answer another question than this one asks.
// The whole change is reviewed again then; what was ruled on stays ruled on.
function whyEverythingAgain({ state, change, goal, options }) {
  if (options.base && options.base !== state.named?.name && change.base !== state.base) {
    return "another start";
  }
  if (goal && goal.ref !== state.goal?.ref) {
    return "another requirement";
  }
  if (goal && goal.digest !== state.goal.digest) {
    return "the requirement changed";
  }
  return options.reviewer && options.reviewer !== state.rounds.at(-1).reviewer ? "another reviewer" : null;
}

function planTests({ options, config, known, change, waiting }) {
  if (options.noTest) {
    return { skip: "not run (--no-test)" };
  }
  const spec = config?.verifier ?? null;
  // A command given before stands in only where the project names none.
  const command = options.test ?? (spec ? null : known?.command ?? null);
  if (!command && !spec) {
    return { skip: 'not run: no test command known; pass --test "<command>"' };
  }
  const label = command ?? "the project's verifier";
  if (known?.tree === change.tree && known.base === change.base && known.label === label) {
    return { skip: `passed before on the same code (${label})`, passed: true };
  }
  if (waiting) {
    return { skip: "not run: there is something to fix first" };
  }
  // A command given here goes by the default; the project's own by its config.
  return { label, command, spec, stallMs: command ? STALL_MS : spec.stallMs };
}

// One test run in a repository at a time, whoever started it: several at
// once have overloaded a machine before.
async function takeTestLock(session, stopped, say) {
  const deadline = Date.now() + TEST_LOCK_WAIT_MS;
  for (let told = false; ; told = true) {
    try {
      session.lock(TEST_LOCK, { repository: true });
      return true;
    } catch (error) {
      if (!error.lock) {
        throw error;
      }
      if (!told) {
        say("tests: waiting for another test run in this repository");
      }
      if (stopped() || Date.now() > deadline) {
        return false;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
    }
  }
}

function startTests({ plan, change, config, dir, session, say }) {
  const { repoRoot } = change;
  const logPath = join(dir, "tests.log");
  let running = null;
  const controller = new AbortController();
  const { signal } = controller;

  // The author's own command runs where the author runs it: a fresh checkout
  // has none of the installed dependencies.
  const inPlace = () =>
    start(plan.command, [], { cwd: repoRoot, env: process.env, shell: true, timeoutMs: TIME_LIMITS.verifier, stallMs: plan.stallMs, logPath, clean: config?.clean });
  let checkout = null;
  const inCheckout = () => {
    checkout = session.checkout(change.commit, "inside");
    const shots = join(dir, "screenshots");
    rmSync(shots, { recursive: true, force: true });
    mkdirSync(shots, { recursive: true });
    const promptPath = config.verifierPrompt ? join(dir, "tests-prompt.md") : null;
    if (promptPath) {
      writeFileSync(promptPath, config.verifierPrompt, "utf8");
    }
    return start(plan.spec.command, commandArgs(plan.spec.args, { step: "verify", worker: "verifier", workspacePath: checkout, promptPath, vars: config.vars }), {
      cwd: checkout,
      env: commandEnv(plan.spec, {
        BUILDBEAT_INPUT: JSON.stringify({ step: "verify", base: change.base, commit: change.commit }),
        BUILDBEAT_OUTPUT: join(dir, "tests-output.json"),
        BUILDBEAT_SCREENSHOT_DIR: shots,
        ...(promptPath ? { BUILDBEAT_PROMPT: promptPath } : {}),
      }),
      timeoutMs: plan.spec.timeoutMs,
      stallMs: plan.stallMs,
      logPath,
      clean: config.clean,
    });
  };
  // Whether the code the tests ended on is still the code under review. New
  // files do not count: tests leave reports and caches behind.
  const whatMoved = () => {
    const now = captureWorkingTree(checkout ?? repoRoot).commit;
    const changed = git(repoRoot, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "--diff-filter=MDT", change.commit, now]) !== "";
    return !changed ? null : checkout ? "the tests changed files of the project" : "the code changed meanwhile";
  };

  const run = async () => {
    const notRun = (reason, more = {}) => ({ status: "no-result", reason, ...more });
    let waited = false;
    const onWait = (line) => {
      waited = true;
      say(line);
    };
    if (!(await takeTestLock(session, () => signal.aborted, onWait))) {
      return signal.aborted ? notRun("stopped", { stopped: true }) : notRun("another test run is still going");
    }
    let slot;
    try {
      slot = await verificationSlot({ signal, say: onWait });
      if (signal.aborted) return notRun("stopped", { stopped: true });
      if (slot.reason) return notRun(slot.reason);
      const missing = plan.command ? [] : checkRequires(config.requires).problems;
      if (missing.length > 0) {
        return notRun(missing.join("; "));
      }
      // An untracked file added while waiting can change the result of
      // --test. After starting we cannot tell such a file from test output.
      if (plan.command && waited && captureWorkingTree(repoRoot).tree !== change.tree) {
        return notRun("the code changed while waiting", { moved: "the code changed while waiting" });
      }
      running = plan.command ? inPlace() : inCheckout();
      const result = await running.done;
      if (result.ended === "stopped") {
        return notRun("stopped", { stopped: true });
      }
      const facts = { ms: result.ms, logPath };
      if (result.error) {
        return notRun(result.error.message, facts);
      }
      if (result.code === 75) {
        return notRun("this machine is not set up for them (exit 75)", facts);
      }
      if (result.ended === "stalled") {
        return notRun(`they hung: no output and no CPU use for ${formatLimit(plan.stallMs)}`, facts);
      }
      if (result.ended || result.code === null) {
        return notRun(result.ended ? "timed out" : `ended by ${result.signal}`, facts);
      }
      // What a shell answers for a command it cannot run or cannot find.
      if (result.code === 126 || result.code === 127) {
        return notRun(`the command could not be run (exit ${result.code})`, facts);
      }
      return { ...facts, status: result.code === 0 ? "passed" : "failed", reason: `exit ${result.code}`, moved: whatMoved() };
    } finally {
      slot?.release?.();
      session.unlock(TEST_LOCK);
    }
  };
  return {
    done: run(),
    stop: () => {
      controller.abort();
      running?.stop();
    },
  };
}

// REVIEW.md as the mainline has it now: a change does not set its own bar.
function projectRules(repoRoot, base) {
  const mainline = mainlineOf(repoRoot);
  const current = mainline ? gitOr(repoRoot, ["show", `${mainline.ref}:REVIEW.md`], "") : "";
  return (current || gitOr(repoRoot, ["show", `${base}:REVIEW.md`], "")).trim();
}

async function runReview({ reviewer, change, whole, delta, state, dismissed, round, goal, config, dir, session }) {
  const { repoRoot } = change;
  const again = delta !== null;
  const file = (name) => join(dir, `${round}-${name}`);
  const paths = { dir, promptPath: file("prompt.md"), answerPath: file("answer.json"), schemaPath: file("schema.json"), logPath: file("review.log"), restPath: file("change.diff") };
  const schema = answerSchema({ again });
  const prompt = buildPrompt({
    round,
    goal,
    rules: projectRules(repoRoot, change.base),
    subjects: commitSubjects(repoRoot, change.base, change.head),
    change: whole,
    delta,
    open: state ? openItems(state) : [],
    dismissed,
    restPath: paths.restPath,
    spellOutFormat: !reviewer.known,
  });
  rmSync(paths.answerPath, { force: true });
  writeFileSync(paths.promptPath, prompt, "utf8");
  writeFileSync(paths.schemaPath, JSON.stringify(schema), "utf8");
  writeFileSync(paths.restPath, restOfDiff(delta ?? whole), "utf8");

  // A command of the project's own may need what is installed there.
  const cwd = session.checkout(change.commit, reviewer.known ? "outside" : "inside");
  const before = readback(cwd);
  const { args, env, input } = reviewCommand(reviewer, { ...paths, change, schema, prompt, workspacePath: cwd, vars: config?.vars });
  const result = await start(reviewer.command, args, {
    cwd,
    env,
    input,
    timeoutMs: reviewer.spec.timeoutMs ?? TIME_LIMITS.reviewer,
    logPath: paths.logPath,
    clean: config?.clean,
    keep: Boolean(reviewer.known),
  }).done;
  const failed = (reason) => ({ ms: result.ms, failed: reason, logPath: paths.logPath });
  if (result.error) {
    return failed(result.error.message);
  }
  if (result.ended) {
    return failed(`no answer after ${formatMs(result.ms)}`);
  }
  if (result.code !== 0) {
    return failed(result.code === null ? `ended by ${result.signal}` : `exit ${result.code}`);
  }
  const after = readback(cwd);
  if (after.head !== before.head || after.dirty !== before.dirty) {
    return failed("the reviewer changed files in its checkout, so its answer does not count");
  }
  try {
    const answer = readAnswer(reviewer, { answerPath: paths.answerPath, said: result.said, again, root: cwd, clean: config?.clean });
    return { ms: result.ms, answer: { ...answer, mustFix: answer.mustFix.map((found) => ({ ...found, about: lineOf(change, found) })) } };
  } catch (error) {
    return failed(error.message);
  }
}

// The line a finding points at, by what it says: its number changes with
// every line added above it.
function lineOf({ repoRoot, commit }, { file, line }) {
  const lines = line === null ? [] : gitOr(repoRoot, ["show", `${commit}:${file}`], "").split("\n");
  return createHash("sha256").update((lines[line - 1] ?? "").trim()).digest("hex");
}

// Folds an answer into what is known about the branch.
function settle({ state, dismissed, round, change, whole, reviewer, review, goal, named }) {
  const { answer, ms } = review;
  const earlier = state?.items ?? dismissed;
  const last = earlier.reduce((max, item) => Math.max(max, item.id), 0);
  // Without verdicts the answer lists everything wrong now: that list takes
  // the place of the last one, and nobody can say which findings were fixed.
  const items = earlier.filter((item) => item.status !== "open" || answer.previous).map((item) => {
    if (item.status !== "open") {
      return item;
    }
    // No verdict is not a yes.
    const verdict = answer.previous.get(item.id);
    return verdict?.fixed ? { ...item, status: "fixed", fixedIn: round } : { ...item, note: verdict?.note ?? "" };
  });
  // What was ruled on stays ruled on when the answer repeats it: one ruling
  // for one finding. The same words about another line are another finding.
  const rulings = earlier.filter((item) => item.status === "dismissed");
  const ruledOn = (found) => {
    const at = rulings.findIndex((item) => ["file", "about", "problem"].every((field) => item[field] === found[field]));
    return at !== -1 && rulings.splice(at, 1).length > 0;
  };
  items.push(...answer.mustFix.filter((found) => !ruledOn(found)).map((found, index) => ({ id: last + index + 1, round, status: "open", ...found })));
  const open = items.filter((item) => item.status === "open").length;
  return {
    branch: change.branch,
    named,
    ...reviewedNow(change, whole),
    goal,
    minor: answer.minor,
    items,
    rounds: [...(state?.rounds ?? []), { at: new Date().toISOString(), commit: change.commit, reviewer: reviewer.name, ms, open }],
  };
}

const reviewedNow = (change, whole) => ({
  base: change.base,
  commit: change.commit,
  tree: change.tree,
  files: whole.reviewable.map((file) => file.path),
});

export async function selfReview(options, { say, onWait = say, repoLabel }) {
  const where = locate(options.repo);
  const { repoRoot } = where;
  const again = commandFor(repoLabel);
  const dir = stateDir(repoRoot, where.branch);
  const session = openSession(repoRoot, { say });
  let testing;
  try {
    try {
      session.lock(lockOf(dir));
    } catch (error) {
      throw busy(error);
    }
    session.removeAbandoned();
    const config = readConfig(repoRoot);
    const earlier = options.fresh ? null : readState(dir);
    const kept = options.base ? null : rememberedStart(repoRoot, earlier);
    const change = captureChange(where, { base: options.base ?? kept?.commit, name: options.base ?? kept?.name });
    const named = options.base ? { name: options.base, commit: change.base, mainline: mainlineBase(repoRoot) } : kept;
    const whole = readableDiff(repoRoot, change.base, change.commit);
    if (whole.files.length === 0) {
      say(`nothing to review: this branch changes nothing since ${change.baseName} ${change.base.slice(0, 7)}; to count from an earlier commit: ${again} --base <ref>`);
      sayLeftOut(say, change);
      return { status: "nothing", exitCode: 0, leftOut: change.leftOut };
    }
    const reviewable = whole.reviewable.length > 0;
    let state = earlier && reviewable && stillApplies(earlier, change) ? earlier : null;
    const { goal = null, problem = null } = reviewable
      ? readGoal({ repoRoot, issue: options.issue, remembered: state?.goal, branch: change.branch })
      : {};
    const dismissed = (state?.items ?? []).filter((item) => item.status === "dismissed");
    let why = state ? whyEverythingAgain({ state, change, goal, options }) : null;
    if (why) {
      state = null;
    }

    // What there is for a reviewer to do. The same code on another start can
    // be another change: a merge may have thrown the mainline's part away.
    const sameCode = state?.tree === change.tree && state.base === change.base;
    const seen = state && !sameCode ? carriedOver(repoRoot, state, change.base) : null;
    if (state && !sameCode && !seen) {
      // The rounds go on, with the whole change to look at.
      why = "the mainline moved, and Git before 2.40 cannot tell its part from yours";
    }
    const delta = state && !sameCode
      ? readableDiff(repoRoot, seen ?? change.base, change.commit)
      : null;
    // What the mainline brought may have settled what is still open.
    const nothingNew = sameCode || (delta?.reviewable.length === 0 && (state.base === change.base || openItems(state).length === 0));
    const toReview = !nothingNew && reviewable;
    const reviewer = toReview
      ? chooseReviewer({ repoRoot, asked: options.reviewer, spec: config?.reviewer ?? null })
      : null;
    const round = (state?.rounds.length ?? 0) + 1;
    const known = readTests(dir);
    const plan = planTests({ options, config, known, change, waiting: nothingNew && openItems(state).length > 0 });
    if (options.test) {
      writeTests(dir, { ...known, command: options.test });
    }
    sayStart(say, { change, whole, round, reviewer, delta, goal, problem, why });

    // The reviewer starts first; the tests need a checkout and maybe a wait.
    const reviewing = reviewer ? runReview({ reviewer, change, whole, delta, state, dismissed, round, goal, config, dir, session }) : null;
    testing = plan.skip ? null : startTests({ plan, change, config, dir, session, say: onWait });
    testing?.done.catch(() => {});

    const review = await reviewing;
    if (review?.answer) {
      state = settle({ state, dismissed, round, change, whole, reviewer, review, goal, named });
      writeState(dir, state);
    } else if (nothingNew && !sameCode) {
      state = { ...state, ...reviewedNow(change, whole) };
      writeState(dir, state);
    }
    const open = state ? openItems(state) : [];
    const blocked = open.length > 0 && !review?.failed;
    sayReview(say, { review, reviewer, toReview, nothingNew, state, open });
    if (blocked) {
      testing?.stop();
    }
    const tests = testing ? await testing.done : null;
    testing = null;
    if (tests?.status === "passed" && !tests.moved) {
      writeTests(dir, { command: plan.command, label: plan.label, base: change.base, tree: change.tree, ms: tests.ms });
    }
    sayTests(say, { plan, tests, blocked });

    // A pass on other code than was reviewed is no pass.
    const testsPassed = tests ? tests.status === "passed" && !tests.moved : plan.passed === true;
    const testsBad = tests !== null && !testsPassed;
    const reviewed = Boolean(review?.answer) || nothingNew || !reviewable;
    const status = !reviewed ? "not-reviewed" : blocked ? "must-fix" : testsBad ? "tests" : "clean";
    const rounds = state ? blockedInARow(state) : 0;
    const stop = status === "must-fix" && rounds % ROUNDS_BEFORE_ASKING === 0;
    sayNext(say, { status, stop, rounds, again, given: givenAgain(options), state, tests, testsPassed });
    return {
      status,
      exitCode: status === "clean" ? 0 : 1,
      stop,
      round: state?.rounds.length ?? 0,
      reviewer: reviewer?.name ?? null,
      base: change.base,
      commit: change.commit,
      requirement: goal?.name ?? null,
      requirementCut: goal?.cut ?? false,
      leftOut: change.leftOut,
      review: review ? { ms: review.ms, problem: review.failed ?? null } : null,
      mustFix: open,
      minor: review?.answer ? state.minor : [],
      fixed: (state?.items ?? []).filter((item) => item.status === "fixed"),
      dismissed: (state?.items ?? []).filter((item) => item.status === "dismissed"),
      tests: tests ? { status: testsPassed ? "passed" : tests.moved ? "code-moved" : tests.status, reason: tests.moved ?? tests.reason, ms: tests.ms ?? null, log: tests.logPath ?? null } : { status: plan.passed ? "passed" : "not-run", reason: plan.skip, ms: null, log: null },
    };
  } finally {
    // An exception while reading the review must not let a queued test
    // start after the session has gone away.
    if (testing) {
      testing.stop();
      await testing.done.catch(() => {});
    }
    session.close();
  }
}

// Records why a finding is left as it is. The next review is told.
export function dismissItems(options, { say, repoLabel }) {
  if (!options.reason?.trim()) {
    throw new Error("--dismiss needs --reason: the next review is told why and does not bring the point up again");
  }
  const { repoRoot, branch } = locate(options.repo);
  const dir = stateDir(repoRoot, branch);
  try {
    acquireLock(repoRoot, lockOf(dir));
  } catch (error) {
    throw busy(error);
  }
  try {
    const state = readState(dir);
    if (!state) {
      throw new Error("this branch has no self review yet");
    }
    const waiting = openItems(state).map((item) => item.id);
    const ids = String(options.dismiss).split(",").map((id) => Number(id.trim()));
    if (ids.some((id) => !waiting.includes(id))) {
      throw new Error(`--dismiss ${options.dismiss}: the open findings are ${waiting.join(", ") || "none"}`);
    }
    const by = resolveActor({ by: options.by, as: options.as, repoRoot });
    const items = state.items.map((item) => (ids.includes(item.id) ? { ...item, status: "dismissed", reason: options.reason.trim(), by } : item));
    const open = items.filter((item) => item.status === "open");
    const rounds = state.rounds.map((round, index) => (index === state.rounds.length - 1 ? { ...round, open: open.length } : round));
    writeState(dir, { ...state, items, rounds });
    say(`left as is: ${ids.join(", ")}`);
    say(`must fix: ${open.length}`);
    sayItems(say, open);
    say(`next: ${open.length > 0 ? "fix the rest and run" : "for the tests, run"} ${commandFor(repoLabel)}`);
    return { exitCode: 0, dismissed: ids, mustFix: open };
  } finally {
    releaseLock(repoRoot, lockOf(dir));
  }
}
