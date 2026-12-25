// What a self review says, in the order it finds out.

import { formatMs } from "../runtime/hints.js";
import { tail } from "./process.js";

const place = (item) => (item.file ? `${item.file}${item.line ? `:${item.line}` : ""}` : "");
const oneLine = (item) => [place(item), item.problem].filter(Boolean).join("  ");

export function sayItems(say, items) {
  for (const item of items) {
    say(`${item.id}. ${oneLine(item)}`);
    if (item.when) {
      say(`   when: ${item.when}`);
    }
    if (item.fix) {
      say(`   fix:  ${item.fix}`);
    }
    if (item.note) {
      say(`   not fixed yet: ${item.note}`);
    }
  }
}

function sayLog(say, logPath, lines) {
  for (const row of logPath ? tail(logPath, lines) : []) {
    say(`  | ${row.slice(0, 300)}`);
  }
}

export function sayLeftOut(say, { leftOut }) {
  if (leftOut.length > 0) {
    say(`left out, not committed: ${leftOut.map((item) => `${item.path} (${item.why})`).join(", ")}`);
  }
}

export function sayStart(say, { change, whole, round, reviewer, delta, goal, problem, why }) {
  const loose = change.uncommitted.length;
  say(`reviewing ${whole.files.length} file(s) (+${whole.added} -${whole.removed}) since ${change.baseName} ${change.base.slice(0, 7)}${loose > 0 ? `, ${loose} not committed` : ""}`);
  sayLeftOut(say, change);
  if (!reviewer) {
    return;
  }
  say(`round ${round}: ${reviewer.name}${reviewer.sameAsAuthor ? " (the tool that writes the code, in a session of its own)" : ""}${why ? `, everything again: ${why}` : delta ? ", only what changed since the last round" : ""}`);
  say(goal
    ? `requirement: ${[goal.name, goal.title].filter(Boolean).join(" ")}${goal.cut ? " (too long: only its first 24,576 characters are given to the reviewer)" : ""}${problem ? ` (as last read; ${problem})` : ""}`
    : `requirement: none given${problem ? ` (${problem})` : ""}; --issue <issue or file> has it checked`);
}

export function sayReview(say, { review, reviewer, toReview, nothingNew, state, open }) {
  if (review?.failed) {
    say(`\nnot reviewed: ${review.failed}. This is the tool, not the code.`);
    sayLog(say, review.logPath, 6);
    return;
  }
  if (toReview && !reviewer) {
    say("\nnot reviewed: neither codex nor claude is installed here; any other tool can be configured as workers.reviewer in delivery/run-config.yaml");
    return;
  }
  if (!toReview && !nothingNew) {
    say("\nnothing to review: only the records under delivery/work changed");
    return;
  }
  if (nothingNew) {
    say("\nnothing new to review since the last round");
  }
  const fixed = review ? state.items.filter((item) => item.status === "fixed" && item.fixedIn === state.rounds.length) : [];
  if (fixed.length > 0) {
    say(`\nfixed: ${fixed.map((item) => item.id).join(", ")}`);
  }
  say(`\nmust fix: ${open.length}${review ? ` (reviewed in ${formatMs(review.ms)})` : ""}`);
  sayItems(say, open);
  // Said again while there is something to fix anyway.
  if ((review || open.length > 0) && state.minor?.length > 0) {
    say(`minor: ${state.minor.length}`);
    for (const item of state.minor) {
      say(`- ${oneLine(item)}`);
    }
  }
}

export function sayTests(say, { plan, tests, blocked }) {
  if (!tests) {
    say(`tests: ${plan.skip}`);
    return;
  }
  if (tests.stopped && blocked) {
    say("tests: stopped, the code is about to change");
    return;
  }
  const took = tests.ms === undefined ? "" : ` in ${formatMs(tests.ms)}`;
  const moved = tests.moved ? `; ${tests.moved}, so this says nothing about the code under review` : "";
  if (tests.status === "passed") {
    say(`tests: passed${took} (${plan.label})${moved}`);
    return;
  }
  say(`tests: ${tests.status === "failed" ? "failed" : "no result"}${took}, ${tests.reason} (${plan.label})${moved}`);
  sayLog(say, tests.logPath, 30);
}

export function sayNext(say, { status, stop, rounds, again, given, state, tests, testsPassed }) {
  say("");
  if (stop) {
    say(`stop: ${rounds} rounds in a row found something to fix. Ask the user before fixing again: make the change smaller, leave some as they are (${again} --dismiss <number> --reason "<why>"), or go on.`);
    return;
  }
  if (status === "must-fix") {
    say(`next: fix them${state.minor?.length > 0 ? ", with the minor ones worth it," : ""} and run ${again}; it looks only at what changed. To leave one as it is: ${again} --dismiss <number> --reason "<why>"`);
    return;
  }
  if (status === "tests") {
    say(`next: ${tests?.moved ? "keep or undo what changed" : tests?.status === "failed" ? "fix the tests" : "get the tests to run"}, then run ${again}`);
    return;
  }
  if (status === "not-reviewed") {
    say(`next: once the tool works, run ${again}${given}`);
    return;
  }
  say("next: nothing has to be fixed; small fixes need no other review. This is a self check, not an approval.");
  if (state) {
    const fixed = state.items.filter((item) => item.status === "fixed").length;
    const left = state.items.filter((item) => item.status === "dismissed");
    const by = [...new Set(state.rounds.map((round) => round.reviewer))].join(", ");
    say(`for the pull request: self review by ${by}, ${state.rounds.length} round(s), ${fixed} fixed${left.length > 0 ? `, ${left.length} left as is (${left.map((item) => item.reason).join("; ")})` : ""}; tests ${testsPassed ? "passed" : "not run"}`);
  }
}
