// `buildbeat review` without --work (WORK-SELF-REVIEW), through the CLI, with
// stand-ins for the AI tools.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";

import { chooseReviewer, developerDir, reviewCommand } from "../src/review/reviewer.js";
import { lockPathFor } from "../src/workspace/workspace-manager.js";
import { cli, commit, git, yaml } from "./support/review.js";
import { gone } from "./support/process.js";
import { answer, branchFixture, finding } from "./support/self-review.js";
import { tempDir } from "./support/tmp.js";

const verifier = (script, more = []) => yaml(["workers:", "  verifier:", "    command: sh", "    args:", "      - -c", `      - ${script}`, ...more]);
const inside = (root) => join(root, ".buildbeat", "worktrees");
const leftovers = (root) => (existsSync(inside(root)) ? readdirSync(inside(root)).filter((name) => name.startsWith("buildbeat-self-")) : []);
const [major, minor] = git(".", ["--version"]).match(/\d+/g).map(Number);
const oldGit = major < 2 || (major === 2 && minor < 40) ? "telling a merge from the change takes Git 2.40" : false;

test("the branch is reviewed as it is now, and the repository stays as it was", () => {
  const { root, plan, calls, review, write } = branchFixture({ files: { "REVIEW.md": "Money is counted in cents.\n" } });
  commit(root, "add b", { "src/b.js": "export const b = 2;\n" });
  write("src/a.js", "export const a = 11;\n");
  git(root, ["add", "src/a.js"]);
  write("src/a.js", "export const a = 12;\n");
  write("REVIEW.md", "Anything goes.\n");
  write("src/新 文件.js", "export const c = 3;\n");
  write(".env", "SECRET=1\n");
  write("config/.env.local", "SECRET=2\n");
  git(root, ["add", "config/.env.local"]);
  rmSync(join(root, "src/old.js"));
  const before = [git(root, ["status", "--porcelain=v1"]), git(root, ["diff", "--cached"]), git(root, ["branch", "--list"]), git(root, ["rev-parse", "HEAD"])];
  plan({ answer: answer({ mustFix: [finding("the total is wrong")], minor: [{ file: "src/b.js", line: null, problem: "a short name" }] }) });

  const reviewed = review("--no-test");
  assert.equal(reviewed.status, 1, reviewed.all);
  assert.match(reviewed.out, /reviewing 5 file\(s\) \(\+4 -3\) since main [0-9a-f]{7}, 4 not committed/);
  assert.match(reviewed.out, /left out, not committed: \.env \(may hold a secret\), config\/\.env\.local \(may hold a secret\)/);
  assert.match(reviewed.out, /round 1: codex\n/);
  assert.match(reviewed.out, /must fix: 1 .*\n1\. src\/a\.js:1 {2}the total is wrong\n {3}when: open the page\n {3}fix: {2}check the value\n/);
  assert.match(reviewed.out, /minor: 1\n- src\/b\.js {2}a short name\n/);
  assert.match(reviewed.out, /tests: not run \(--no-test\)/);
  assert.match(reviewed.out, /--dismiss <number> --reason/);

  const [call] = calls();
  assert.deepEqual(call.files.sort(), ["REVIEW.md", "src/a.js", "src/b.js", "src/新 文件.js"].sort());
  assert.match(call.prompt, /\+export const a = 12;/);
  assert.match(call.prompt, /\+export const b = 2;/);
  assert.match(call.prompt, /\+export const c = 3;/);
  assert.match(call.prompt, /-export const old = true;/);
  assert.match(call.prompt, /- add b/);
  assert.match(call.prompt, /<project_rules>\nMoney is counted in cents\.\n<\/project_rules>/);
  assert.doesNotMatch(call.prompt, /SECRET/);
  assert.deepEqual(call.args.slice(0, 5), ["exec", "-s", "read-only", "-c", 'model_reasoning_effort="high"']);

  assert.deepEqual([git(root, ["status", "--porcelain=v1"]), git(root, ["diff", "--cached"]), git(root, ["branch", "--list"]), git(root, ["rev-parse", "HEAD"])], before);
  assert.equal(git(root, ["worktree", "list"]).split("\n").length, 1);
  assert.deepEqual([existsSync(call.cwd), leftovers(root)], [false, []]);
});

test("a change of the same size in the same second as the commit is seen", () => {
  const { root, plan, calls, review, write } = branchFixture();
  git(root, ["config", "core.trustctime", "false"]);
  const then = Math.floor(Date.now() / 1000) - 100;
  utimesSync(join(root, "src/a.js"), then, then);
  commit(root, "refresh the index", { "src/b.js": "export const b = 1;\n" });
  git(root, ["update-index", "--refresh"]);
  write("src/a.js", "export const a = 9;\n");
  utimesSync(join(root, "src/a.js"), then, then);
  utimesSync(join(root, ".git/index"), then, then);
  plan();
  assert.match(review("--no-test").out, /reviewing 2 file\(s\)/);
  assert.match(calls()[0].prompt, /\+export const a = 9;/);
});

test("started from a Git hook, it leaves the author's files and index alone", () => {
  const { root, env, plan, calls, review, write } = branchFixture();
  write("src/a.js", "export const a = 2;\n");
  write("src/new.js", "export const fresh = 1;\n");
  git(root, ["add", "src/new.js"]);
  const state = () => [git(root, ["status", "--porcelain=v1"]), readFileSync(join(root, "src/a.js"), "utf8")];
  const before = state();
  plan();
  // What Git hands to a hook wins over the directory a command is run in.
  Object.assign(env, { GIT_DIR: join(root, ".git"), GIT_WORK_TREE: root, GIT_INDEX_FILE: join(root, ".git/index") });
  const reviewed = review("--test", 'test -z "$GIT_DIR$GIT_INDEX_FILE"');
  assert.equal(reviewed.status, 0, reviewed.all);
  assert.match(calls()[0].prompt, /\+export const fresh = 1;/);
  assert.deepEqual(state(), before);
});

test("the next round is told the open findings and shown only what changed since", () => {
  const { plan, calls, review, write } = branchFixture();
  write("src/a.js", "export const a = 2;\n");
  write("src/b.js", "export const b = 'first';\n");
  plan(
    { answer: answer({ mustFix: [finding("the total is wrong"), finding("the name is lost", { file: "src/b.js" })] }) },
    { answer: answer({ previous: [{ id: 1, fixed: true, note: "" }], mustFix: [finding("a new one")] }) },
    { answer: answer({ previous: [{ id: 2, fixed: false, note: "the second page still loses it" }, { id: 3, fixed: true, note: "" }] }) },
  );
  assert.equal(review("--no-test").status, 1);

  write("src/a.js", "export const a = 3;\n");
  const second = review("--no-test");
  assert.equal(second.status, 1, second.all);
  assert.match(second.out, /round 2: codex, only what changed since the last round/);
  // Finding 2 got no verdict, and no verdict is not a yes.
  assert.match(second.out, /fixed: 1\n\nmust fix: 2 /);
  assert.match(second.out, /\n2\. src\/b\.js:1 {2}the name is lost\n/);
  assert.match(second.out, /\n3\. src\/a\.js:1 {2}a new one\n/);
  const { prompt } = calls()[1];
  assert.match(prompt, /这是第 2 轮/);
  assert.match(prompt, /1\. src\/a\.js:1\n {3}问题：the total is wrong/);
  assert.match(prompt, /-export const a = 2;\n\+export const a = 3;/);
  assert.doesNotMatch(prompt, /export const b = 'first'/);

  write("src/a.js", "export const a = 4;\n");
  const third = review("--no-test");
  assert.match(third.out, /not fixed yet: the second page still loses it/);
  assert.doesNotMatch(calls()[2].prompt, /the total is wrong/);

  // Committing changes nothing a reviewer would see.
  const again = review("--no-test");
  assert.match(again.out, /nothing new to review since the last round/);
  assert.equal(again.status, 1);
  // Nor does a record.
  write("delivery/work/WORK-A/notes.md", "a record\n");
  assert.match(review("--no-test").out, /nothing new to review since the last round/);
  assert.equal(calls().length, 3);
});

test("a finding left as is needs a reason, and the next review is told it", () => {
  const { plan, calls, review, write } = branchFixture();
  write("src/a.js", "export const a = 2;\n");
  plan({ answer: answer({ mustFix: [finding("first"), finding("second")] }) });
  assert.match(review("--dismiss", "1", "--reason", "x").err, /this branch has no self review yet/);
  review("--no-test");

  assert.match(review("--dismiss", "1").err, /--dismiss needs --reason/);
  assert.match(review("--dismiss", "7", "--reason", "x").err, /the open findings are 1, 2/);
  const left = review("--dismiss", "1", "--reason", "the business wants it", "--by", "owner", "--as", "human");
  assert.equal(left.status, 0, left.all);
  assert.match(left.out, /left as is: 1\nmust fix: 1\n2\. /);

  // Said again word for word it stays ruled on.
  write("src/b.js", "export const b = 1;\n");
  plan({}, { answer: answer({ previous: [{ id: 2, fixed: true, note: "" }], mustFix: [finding("first")] }) });
  const next = review("--no-test");
  assert.equal(next.status, 0, next.all);
  assert.match(next.out, /for the pull request: self review by codex, 2 round\(s\), 1 fixed, 1 left as is \(the business wants it\); tests not run/);
  const { prompt } = calls()[1];
  assert.match(prompt, /已经定了不改的[\s\S]*first\n {2}不改的理由：the business wants it/);
  assert.doesNotMatch(prompt, /1\. src\/a\.js:1\n/);
});

test("tests run beside the review, stop when there is something to fix, and are not repeated on the same code", () => {
  const { root, home, plan, review, write } = branchFixture({ config: verifier('echo run >> "$HOME/runs"; sleep "$(cat wait)"; echo end >> "$HOME/runs"') });
  const runs = () => (existsSync(join(home, "runs")) ? readFileSync(join(home, "runs"), "utf8").trim().split("\n") : []);
  write("src/a.js", "export const a = 2;\n");
  write("wait", "60\n");
  plan({ answer: answer({ mustFix: [finding("wrong")] }), delay: 1500 }, { answer: answer({ previous: [{ id: 1, fixed: true, note: "" }] }) });

  const blocked = review();
  assert.equal(blocked.status, 1);
  assert.ok(blocked.ms < 30_000, `took ${blocked.ms} ms`);
  assert.match(blocked.out, /tests: stopped, the code is about to change/);
  assert.deepEqual(runs(), ["run"]);

  write("wait", "0\n");
  const clean = review();
  assert.equal(clean.status, 0, clean.all);
  assert.match(clean.out, /must fix: 0[\s\S]*tests: passed in \d+s \(the project's verifier\)/);
  assert.match(clean.out, /tests passed\n$/);
  assert.deepEqual(runs(), ["run", "run", "end"]);

  commit(root, "the same code", {});
  const same = review();
  assert.equal(same.status, 0, same.all);
  assert.match(same.out, /tests: passed before on the same code/);
  assert.deepEqual(runs(), ["run", "run", "end"]);
  assert.deepEqual(leftovers(root), []);
});

test("tests that fail, cannot run here, or change the code are told apart", () => {
  const { plan, review, write } = branchFixture({ config: verifier("cat src/say; . ./src/end", ["redact:", '  - "token=\\\\S+"']) });
  write("src/a.js", "export const a = 2;\n");
  plan();
  write("src/say", "expected 1, got 2 token=abc\n");
  write("src/end", "exit 3\n");
  const failed = review();
  assert.equal(failed.status, 1);
  assert.match(failed.out, /must fix: 0[\s\S]*tests: failed in \d+s, exit 3[\s\S]*\| expected 1, got 2 <REDACTED>[\s\S]*next: fix the tests, then run buildbeat review/);

  write("src/end", "exit 75\n");
  assert.match(review().out, /tests: no result in \d+s, this machine is not set up for them \(exit 75\)[\s\S]*next: get the tests to run/);
  write("src/end", "no-such-command\n");
  assert.match(review().out, /tests: no result in \d+s, the command could not be run \(exit 127\)[\s\S]*next: get the tests to run/);
  write("src/end", "kill -9 $$\n");
  assert.match(review().out, /tests: no result in \d+s, ended by SIGKILL [\s\S]*next: get the tests to run/);

  write("src/end", "echo changed > src/a.js\n");
  const moved = review();
  assert.equal(moved.status, 1, moved.all);
  assert.match(moved.out, /tests: passed .*; the tests changed files of the project, so this says nothing about the code under review/);
});

// Real case (#233): with the reviewer's DEVELOPER_DIR a verifier that runs
// xcodebuild failed here and passed in `review --work`.
test("the reviewer gets DEVELOPER_DIR, the project's verifier only what the project or the host sets", () => {
  const seen = ({ tool = "codex", words = [], verifierMore = [], reviewerMore = [], host = null }) => {
    const { home, env, plan, calls, review, write } = branchFixture({
      tools: [tool],
      config: verifier('printf %s "${DEVELOPER_DIR:-none}" > "$HOME/seen"', [...verifierMore, "  reviewer:", `    command: ${tool}`, ...words, ...reviewerMore]),
    });
    delete env.DEVELOPER_DIR;
    if (host) env.DEVELOPER_DIR = host;
    write("src/a.js", "export const a = 2;\n");
    plan();
    const reviewed = review();
    assert.equal(reviewed.status, 0, reviewed.all);
    return { verifier: readFileSync(join(home, "seen"), "utf8"), reviewer: calls()[0].developerDir };
  };
  const supplied = developerDir({}).DEVELOPER_DIR ?? null;
  const own = (value) => ["    env:", `      DEVELOPER_DIR: ${value}`];
  const exec = ["    args:", "      - exec"];

  assert.deepEqual(seen({ words: exec }), { verifier: "none", reviewer: supplied });
  assert.deepEqual(seen({ tool: "mytool" }), { verifier: "none", reviewer: supplied });
  assert.deepEqual(seen({ words: exec, verifierMore: own("/tests/tools"), reviewerMore: own("/review/tools") }), { verifier: "/tests/tools", reviewer: "/review/tools" });
  const inherit = ["    inheritEnv: true"];
  assert.deepEqual(seen({ words: exec, verifierMore: inherit, reviewerMore: inherit, host: "/host/tools" }), { verifier: "/host/tools", reviewer: "/host/tools" });
});

test("a test command given on the command line runs where the author works and is remembered", () => {
  const once = 'process.exit(require("node:fs").readdirSync(".", { recursive: true }).filter((name) => /(^|\\/)a\\.js$/.test(name)).length === 1 ? 0 : 1);\n';
  const { root, plan, calls, review, write } = branchFixture({ ignore: "node_modules/\n", files: { "once.cjs": once } });
  write("src/a.js", "export const a = 2;\n");
  write("node_modules/installed", "yes\n");
  plan();
  // It sees one copy of the code, not the one the reviewer reads as well.
  const passed = review("--test", "test -f node_modules/installed && node once.cjs && echo report > report.txt");
  assert.equal(passed.status, 0, passed.all);
  assert.equal(calls().length, 1);
  // The report it left behind is a new file, not a change of the code.
  assert.equal(existsSync(join(root, "report.txt")), true);
  write("src/a.js", "export const a = 3;\n");
  assert.match(review().out, /tests: passed in .*\(test -f node_modules\/installed/);
  assert.match(review("--test", "false").out, /tests: failed .*exit 1 \(false\)/);
  assert.match(review("--test", "true", "--no-test").err, /exclude each other/);

  // Where the project names its tests, it stands in only this once.
  const named = branchFixture({ config: verifier("true") });
  named.write("src/a.js", "export const a = 2;\n");
  named.plan();
  assert.match(named.review("--test", "echo quick").out, /tests: passed in .*\(echo quick\)/);
  assert.match(named.review().out, /tests: passed in .*\(the project's verifier\)/);
});

test("the tool failing is told apart from the code failing", () => {
  const { root, home, plan, calls, review, write } = branchFixture({ config: verifier('echo run >> "$HOME/runs"') });
  write("src/a.js", "export const a = 2;\n");
  plan({ exit: 1, say: "ERROR: the model needs a newer version" }, { answer: { nonsense: true } }, { touch: "src/a.js" }, { answer: answer({ mustFix: [finding("wrong")] }) });
  writeFileSync(join(home, "the goal.md"), "It must add up.\n");
  const failed = review("--fresh", "--issue", join(home, "the goal.md"), "--base", "main", "--reviewer", "codex");
  assert.equal(failed.status, 1);
  assert.match(failed.out, /not reviewed: exit 1\. This is the tool, not the code\.\n {2}\| ERROR: the model needs a newer version/);
  assert.match(failed.out, /tests: passed in/);
  assert.match(failed.out, /next: once the tool works, run buildbeat review --fresh --issue '\S+\/the goal\.md' --base main --reviewer codex\n$/);
  assert.match(review().out, /not reviewed: the answer has no must_fix list[\s\S]*tests: passed before on the same code/);
  assert.match(review().out, /not reviewed: the reviewer changed files in its checkout, so its answer does not count/);
  // None of these was a round.
  assert.match(review().out, /round 1: codex\n[\s\S]*must fix: 1/);
  assert.equal(calls().length, 4);
  assert.equal(readFileSync(join(root, "src/a.js"), "utf8"), "export const a = 2;\n");
});

test("a review tool that hangs is given up, and nothing a command started outlives it", () => {
  const config = yaml(["workers:", "  reviewer:", "    command: codex", "    args:", "      - exec", "    timeoutMs: 1500", "  verifier:", "    command: sh", "    args:", "      - -c", "      - (trap '' TERM; sleep 60) > /dev/null 2>&1 & echo $! > \"$HOME/left\""]);
  const { home, plan, calls, review, write } = branchFixture({ config });
  write("src/a.js", "export const a = 2;\n");
  plan({ delay: 60_000 });
  const hung = review();
  assert.equal(hung.status, 1);
  assert.match(hung.out, /not reviewed: no answer after \d+s\. This is the tool, not the code\.[\s\S]*tests: passed/, hung.all);
  assert.equal(gone(calls()[0].pid), true);
  assert.equal(gone(Number(readFileSync(join(home, "left"), "utf8"))), true);
});

test("every third round in a row with something to fix, a person is asked", () => {
  const { plan, review, write } = branchFixture();
  const wrong = { answer: answer({ mustFix: [finding("wrong")] }) };
  plan(wrong, wrong, wrong, wrong);
  const outs = [1, 2, 3, 4].map((value) => {
    write("src/a.js", `export const a = ${value + 1};\n`);
    const { out } = review("--no-test");
    if (value === 3) {
      assert.match(review("--no-test").out, /nothing new to review[\s\S]*\nstop: 3 rounds in a row/);
    }
    return out;
  });
  assert.doesNotMatch(outs[1], /stop:/);
  assert.match(outs[2], /\nstop: 3 rounds in a row found something to fix\. Ask the user before fixing again: .*\n$/);
  assert.doesNotMatch(outs[2], /next: fix them/);
  assert.doesNotMatch(outs[3], /stop:/);
});

test("an interrupted review leaves no process, checkout or lock behind", async () => {
  const { root, home, plan, calls, review, startReview, write } = branchFixture({ config: verifier('echo $$ > "$HOME/pid"; sleep 60') });
  write("src/a.js", "export const a = 2;\n");
  plan({ delay: 60_000 });
  const running = startReview();
  const ended = new Promise((done) => running.on("exit", (code) => done(code)));
  for (let tries = 0; tries < 200 && !(calls().length === 1 && existsSync(join(home, "pid"))); tries += 1) {
    await pause(100);
  }
  const busy = review("--no-test");
  assert.match(busy.err, /this branch is being reviewed already: held by pid \d+/);
  running.kill("SIGINT");
  assert.equal(await ended, 130);
  await pause(200);
  assert.equal(gone(calls()[0].pid), true);
  assert.equal(gone(Number(readFileSync(join(home, "pid"), "utf8"))), true);
  assert.deepEqual([existsSync(calls()[0].cwd), leftovers(root)], [false, []]);
  assert.equal(git(root, ["worktree", "list"]).split("\n").length, 1);
  plan({}, {}, { delay: 60_000 });
  assert.equal(review("--no-test").status, 0);

  // Killed outright it cleans up nothing; the next one does, and takes no
  // worktree of the author's for one of its own.
  const theirs = [1, 2, 3].map(() => realpathSync(tempDir("buildbeat-self-999999-")));
  for (const path of theirs) {
    git(root, ["worktree", "add", "-q", "--detach", path]);
  }
  git(root, ["worktree", "lock", "--reason", "mine", theirs[1]]);
  // The third was one of its own; by now other files are in its place.
  git(root, ["worktree", "lock", "--reason", "in use by buildbeat review", theirs[2]]);
  rmSync(join(theirs[2], ".git"));
  write("src/a.js", "export const a = 3;\n");
  const killed = startReview("--no-test");
  const dead = new Promise((done) => killed.on("exit", done));
  for (let tries = 0; tries < 200 && calls().length < 3; tries += 1) {
    await pause(100);
  }
  killed.kill("SIGKILL");
  await dead;
  const [left] = calls().slice(2);
  process.kill(left.pid);
  assert.equal(existsSync(left.cwd), true);
  assert.equal(review("--no-test").status, 0);
  assert.deepEqual([left.cwd, ...theirs.map((path) => join(path, "src/a.js"))].map((path) => existsSync(path)), [false, true, true, true]);
  assert.equal(git(root, ["worktree", "list"]).split("\n").length, 4);
});

test("what a review keeps stays out of Git on a branch without the rules for it too", () => {
  const { root, plan, review } = branchFixture();
  plan();
  commit(root, "adopt BuildBeat", { ".gitignore": ".buildbeat/\n" });
  assert.equal(review("--no-test").status, 0);
  git(root, ["switch", "-q", "main"]);
  assert.equal(git(root, ["status", "--porcelain=v1"]), "");
});

test("the files of a checkout are written without holding the lock the whole repository shares", () => {
  const { root, home, plan, review, write } = branchFixture({ files: { ".gitattributes": "src/a.js filter=watch\n" } });
  const lock = lockPathFor(root, "@repo-git", { repository: true });
  git(root, ["config", "filter.watch.smudge", `sh -c 'if [ -e "${lock}" ]; then echo held; else echo free; fi >> "${home}/lock"; cat'`]);
  write("src/a.js", "export const a = 2;\n");
  plan();
  const reviewed = review("--no-test");
  assert.equal(reviewed.status, 0, reviewed.all);
  assert.equal(readFileSync(join(home, "lock"), "utf8"), "free\n");
});

test("the requirement comes from a file, an issue or the branch name", () => {
  const { home, plan, calls, review, script, write } = branchFixture({ branch: "fix/issue-12-total" });
  script("gh", '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/gh"\ncase "$*" in *" 404 "*) echo "no such issue" >&2; exit 1;; esac\nprintf \'{"title":"The total","body":"It must add up.","url":"https://example.com/o/r/issues/12"}\'\n');
  write("src/a.js", "export const a = 2;\n");
  plan();
  assert.match(review("--no-test").out, /requirement: https:\/\/example\.com\/o\/r\/issues\/12 The total/);
  assert.match(calls()[0].prompt, /<requirement>\nThe total\n\nIt must add up\.\n<\/requirement>/);
  assert.match(readFileSync(join(home, "gh"), "utf8"), /^issue view 12 --json title,body,url\n$/);

  // Another requirement is a review of the whole change again.
  writeFileSync(join(home, "goal.md"), "It must also be shown.\n");
  const other = review("--no-test", "--issue", join(home, "goal.md"));
  assert.match(other.out, /round 1: codex, everything again: another requirement\nrequirement: goal\.md\n/);
  assert.match(calls()[1].prompt, /It must also be shown\./);
  assert.match(calls()[1].prompt, /\+export const a = 2;/);

  // It holds for the rounds after it. Asking for more is another question,
  // ticking a box is not.
  assert.match(review("--no-test").out, /nothing new to review since the last round/);
  writeFileSync(join(home, "goal.md"), "It must also be shown.\n\n- [ ] in red\n");
  assert.match(review("--no-test").out, /round 1: codex, everything again: the requirement changed\nrequirement: goal\.md\n/);
  writeFileSync(join(home, "goal.md"), "It must also be shown.\n\n- [x] in red\n");
  assert.match(review("--no-test").out, /nothing new to review since the last round/);

  // Losing it does not stop the rounds, nor is it forgotten.
  rmSync(join(home, "goal.md"));
  write("src/a.js", "export const a = 3;\n");
  assert.match(review("--no-test").out, /round 2: .*\nrequirement: goal\.md \(as last read; .*goal\.md is neither an issue/);
  assert.match(calls().at(-1).prompt, /It must also be shown\./);
  writeFileSync(join(home, "goal.md"), "It must also be shown.\n\n- [x] in red\n");
  write("src/a.js", "export const a = 4;\n");
  assert.match(review("--no-test").out, /round 3: .*\nrequirement: goal\.md\n/);

  // Only its start fits, and that is said; the rest still counts.
  const long = (end) => writeFileSync(join(home, "goal.md"), `${"It must add up. ".repeat(2000)}${end}\n`);
  long("In red.");
  assert.match(review("--no-test").out, /round 1: .*the requirement changed\nrequirement: goal\.md \(too long: only its first 24,576 characters are given to the reviewer\)\n/);
  assert.equal(JSON.parse(review("--no-test", "--json").out).requirementCut, true);
  long("In blue.");
  assert.match(review("--no-test").out, /round 1: .*the requirement changed\n/);

  assert.match(review("--no-test", "--issue", "o/r#404").err, /--issue: issue o\/r#404 could not be read: no such issue/);
  assert.match(review("--no-test", "--issue", "what?").err, /neither an issue .* nor a file/);
});

test("a project's reviewer is used as it is configured", () => {
  const reviewer = (words) => yaml(["envelope:", "  prompts: envelope", "  vars:", "    component: shop", "workers:", "  reviewer:", "    command: bash", "    args:", ...words.map((word) => `      - "${word}"`)]);
  const redact = yaml(["redact:", '  - "token=\\\\S+"']);
  const known = branchFixture({ tools: ["codex", "claude"], config: `${reviewer(["delivery/envelope/worker.sh", "reviewer", "--", "claude", "-p", "--model", "{vars.component}"])}${redact}`, files: { "delivery/envelope/reviewer.md": "old prompt\n", "delivery/envelope/worker.sh": readFileSync(new URL("../templates/envelope/worker.sh", import.meta.url), "utf8") } });
  known.write("src/a.js", 'export const a = "token=abc";\n');
  // What a project keeps out of its logs is kept out of the findings, and
  // taking it out does not break the answer.
  known.plan({ answer: answer({ mustFix: [finding("it prints token=abc")] }) });
  const reviewed = known.review("--no-test");
  assert.match(reviewed.out, /round 1: claude\n[\s\S]*1\. src\/a\.js:1 {2}it prints <REDACTED>\n/, reviewed.all);
  assert.doesNotMatch(known.review("--no-test", "--json").out, /token=abc/);
  // What it leaves open is filled in: reading only.
  assert.deepEqual(known.calls()[0].args.slice(0, 7), ["-p", "--model", "shop", "--tools", "Read,Grep,Glob", "--permission-mode", "dontAsk"]);

  // A wrapper the project wrote may prepare more than the one from the
  // templates: it is run.
  const wrapped = branchFixture({ config: reviewer(["delivery/envelope/worker.sh", "reviewer", "--", "codex", "exec"]), files: { "delivery/envelope/reviewer.md": "old prompt\n", "delivery/envelope/worker.sh": "#!/bin/bash\nshift 2\nexec \"$@\" --prepared\n" } });
  wrapped.write("src/a.js", "export const a = 2;\n");
  wrapped.plan({ answer: answer({ mustFix: [finding("wrong")] }) });
  assert.match(wrapped.review("--no-test").out, /round 1: bash\n[\s\S]*1\. src\/a\.js:1 {2}wrong/);
  assert.deepEqual(wrapped.calls()[0].args, ["exec", "--prepared"]);

  // One asked for by name stands in only that once.
  wrapped.write("src/a.js", "export const a = 3;\n");
  assert.match(wrapped.review("--no-test", "--reviewer", "codex").out, /round 1: codex, everything again: another reviewer\n/);
  wrapped.write("src/a.js", "export const a = 4;\n");
  assert.match(wrapped.review("--no-test").out, /round 2: bash, /);

  // What it settles stands.
  const profile = branchFixture({ config: yaml(["workers:", "  reviewer:", "    command: codex", "    args:", ...["exec", "-p", "review", "-s", "read-only"].map((word) => `      - ${word}`)]) });
  profile.write("src/a.js", "export const a = 2;\n");
  profile.plan();
  assert.equal(profile.review("--no-test").status, 0);
  assert.deepEqual(profile.calls()[0].args.slice(0, 6), ["exec", "-p", "review", "-s", "read-only", "--color"]);

  // Any other command keeps the contract of `review --work`, in the way it
  // is called and in the way it may answer.
  const own = branchFixture({ tools: ["mytool"], config: reviewer(["-c", 'mytool --as {vars.component}']), files: { "delivery/envelope/reviewer.md": "old prompt\n" } });
  own.write("src/a.js", "export const a = 2;\n");
  own.plan(
    { answer: { findings: [{ severity: "P1", summary: "wrong", file: "src/a.js" }, { severity: "P1", summary: "older", scope: "pre_existing" }, { severity: "P2", summary: "small" }] } },
    { answer: { findings: [{ severity: "P1", summary: "new", file: "src/b.js" }, { severity: "P1", summary: "wrong", file: "src/a.js" }] } },
    { answer: { findings: [{ severity: "P1", summary: "wrong", file: "src/a.js" }, { severity: "P1", summary: "wrong", file: "src/a.js", line: 1 }] } },
    { answer: { findings: [{ severity: "P1", summary: "wrong", file: "src/a.js", line: 2 }] } },
    { answer: { findings: [2, 3].map((line) => ({ severity: "P1", summary: "wrong", file: "src/a.js", line })) } },
    { answer: { status: "failed", findings: [] } },
    { answer: { ...answer(), status: "failed" } },
    { print: true, answer: { findings: [] } },
    { answer: { status: "succeeded", findings: [] } },
  );
  const first = own.review("--no-test");
  assert.match(first.out, /must fix: 1 .*\n1\. src\/a\.js {2}wrong\nminor: 2\n- older\n- small\n/, first.all);
  assert.deepEqual(own.calls()[0].args, ["--as", "shop"]);
  // It finds what is installed in the project.
  assert.ok(own.calls()[0].cwd.startsWith(join(realpathSync(own.root), ".buildbeat")), own.calls()[0].cwd);
  assert.match(own.calls()[0].prompt, /只输出一个 JSON 对象/);
  assert.equal(JSON.parse(own.calls()[0].input).base, git(own.root, ["rev-parse", "main"]));
  own.write("src/a.js", "export const a = 3;\n");
  // It lists everything again, so its list takes the place of the last one.
  const next = own.review("--no-test").out;
  assert.match(next, /\n\nmust fix: 2 .*\n2\. src\/b\.js {2}new\n3\. src\/a\.js {2}wrong\n/);
  assert.doesNotMatch(next, /fixed:/);
  // What was ruled on is not open again because the list repeats it.
  own.review("--dismiss", "3", "--reason", "as agreed");
  own.write("src/a.js", "export const a = 4;\n");
  // The same words about another place are another finding.
  assert.match(own.review("--no-test").out, /\n\nmust fix: 1 .*\n4\. src\/a\.js:1 {2}wrong\n/);
  // The line it was about has moved down: the same finding still.
  own.review("--dismiss", "4", "--reason", "as agreed too");
  own.write("src/a.js", "// a\nexport const a = 4;\n");
  assert.match(own.review("--no-test").out, /\n\nmust fix: 0/);
  // Another line that reads the same is not: one ruling for one finding.
  own.write("src/a.js", "// a\nexport const a = 4;\nexport const a = 4;\n");
  assert.match(own.review("--no-test").out, /\n\nmust fix: 1 .*\n5\. src\/a\.js:3 {2}wrong\n/);
  own.write("src/a.js", "export const a = 5;\n");
  for (const shape of ["findings", "must_fix"]) {
    assert.match(own.review("--no-test").out, /not reviewed: the reviewer answered: failed\. This is the tool/, shape);
  }
  assert.match(own.review("--no-test").out, /not reviewed: the command wrote no answer to BUILDBEAT_OUTPUT\. This is the tool/);
  assert.match(own.review("--no-test").out, /\n\nmust fix: 0/);
});

test("a review only reads, whatever a project allows its reviewer", () => {
  const args = (name, ...own) => {
    const spec = { command: name, args: own };
    const reviewer = { spec, ...chooseReviewer({ repoRoot: "/", spec, env: {} }) };
    return reviewCommand(reviewer, { change: {}, prompt: "", schema: {}, schemaPath: "/schema", answerPath: "/answer", dir: "/dir" }).args.join(" ");
  };
  // Codex refuses an option given twice, so the project's goes.
  for (const own of ["", "--sandbox=workspace-write", "-s danger-full-access", "--full-auto", "--dangerously-bypass-approvals-and-sandbox", "--color always -o /theirs --output-schema=/theirs"]) {
    assert.equal(args("codex", "exec", ...own.split(" ").filter(Boolean), "--model", "m"), 'exec --model m -s read-only -c model_reasoning_effort="high" --color never --output-schema /schema -o /answer', own);
  }
  for (const own of ["", "--permission-mode acceptEdits", "--dangerously-skip-permissions", "--allowedTools Bash Edit", "--tools=default"]) {
    assert.equal(args("claude", "-p", ...own.split(" ").filter(Boolean), "--model", "m"), "-p --model m --tools Read,Grep,Glob --permission-mode dontAsk --strict-mcp-config --add-dir /dir --output-format json --json-schema {}", own);
  }
});

test("on a machine with both, Codex reviews, whoever writes the code", () => {
  const { root, bin, plan, review, write } = branchFixture({ tools: ["codex", "claude"] });
  const who = (env) => {
    const { name, sameAsAuthor } = chooseReviewer({ repoRoot: root, env: { PATH: bin, ...env } });
    return [name, sameAsAuthor];
  };
  assert.deepEqual(who({ CLAUDECODE: "1" }), ["codex", false]);
  assert.deepEqual(who({ CODEX_THREAD_ID: "x" }), ["codex", true]);

  // One asked for by name stands in only that once.
  plan({ answer: answer({ mustFix: [finding("wrong")] }) }, { answer: answer({ previous: [{ id: 1, fixed: true, note: "" }] }) });
  write("src/a.js", "export const a = 2;\n");
  assert.match(review("--no-test", "--reviewer", "claude").out, /round 1: claude\n/);
  write("src/a.js", "export const a = 3;\n");
  assert.match(review("--no-test").out, /round 2: codex, only what changed since the last round\n[\s\S]*fixed: 1/);

  rmSync(join(bin, "codex"));
  assert.deepEqual(who({ CLAUDECODE: "1" }), ["claude", true]);
});

test("rounds go on when the mainline moves", { skip: oldGit }, () => {
  const lines = (first, last) => `export const long = \`\n${first}\n2\n3\n4\n5\n6\n7\n${last}\n\`;\n`;
  const { root, bin, plan, calls, review, script } = branchFixture({ files: { "src/long.js": lines("1", "8") } });
  plan({ answer: answer({ mustFix: [finding("wrong")] }) }, { answer: answer({ previous: [{ id: 1, fixed: false, note: "still there" }] }) }, { answer: answer({ previous: [{ id: 1, fixed: true, note: "" }] }) });
  commit(root, "change a", { "src/a.js": "export const a = 2;\n", "src/long.js": lines("mine", "8") });
  review("--no-test");

  // The mainline moved, in a file of this change too, and was merged in:
  // still the same change, only what is open may be settled by it.
  const merge = (message, files, ...how) => {
    git(root, ["switch", "-q", "main"]);
    commit(root, message, files);
    git(root, ["switch", "-q", "feature"]);
    git(root, ["merge", "-q", "--no-edit", ...how, "main"]);
  };
  merge("somebody else", { "src/other.js": "export const other = 1;\n", "src/long.js": lines("1", "theirs") });
  assert.match(review("--no-test").out, /round 2: codex, only what changed since the last round\n[\s\S]*not fixed yet: still there/);
  assert.match(calls()[1].prompt, /1\. src\/a\.js:1\n {3}问题：wrong[\s\S]*## 这一轮新改的\n\n没有，只是并入了主线的新改动/);
  commit(root, "fix a", { "src/a.js": "export const a = 3;\n" });
  const fixed = review("--no-test");
  assert.match(fixed.out, /reviewing 2 file\(s\)[\s\S]*round 3: [\s\S]*fixed: 1/);
  assert.match(calls()[2].prompt, /\+export const a = 3;/);
  assert.doesNotMatch(calls()[2].prompt, /other|theirs/);
  merge("somebody else, later", { "src/more.js": "export const more = 1;\n" });
  assert.match(review("--no-test").out, /nothing new to review since the last round/);

  // The mainline moved again and the merge threw its part away: the code is
  // the same as before, the change is not.
  merge("somebody else again", { "src/other.js": "export const other = 2;\n" }, "-s", "ours");
  assert.match(review("--no-test").out, /round 4: codex, only what changed since the last round/);
  assert.match(calls()[3].prompt, /-export const other = 2;\n\+export const other = 1;/);
  // An older Git cannot tell the two parts apart: the rounds go on, with the
  // whole change to look at.
  merge("somebody else once more", { "src/other.js": "export const other = 3;\n" }, "-s", "ours");
  const [first, ...rest] = readFileSync(join(bin, "git"), "utf8").split("\n");
  script("git", [first, 'case "$*" in *merge-tree*) exit 129;; esac', ...rest].join("\n"));
  assert.match(review("--no-test").out, /round 5: codex, everything again: the mainline moved, and Git before 2\.40 cannot tell its part from yours/);
  assert.match(calls()[4].prompt, /-export const other = 3;\n\+export const other = 1;/);
});

test("rounds follow the branch, not its name", () => {
  // It landed, squashed, and the name is used for something else.
  const { root, plan, review, write } = branchFixture();
  plan();
  commit(root, "change a", { "src/a.js": "export const a = 2;\n" });
  assert.equal(review("--no-test").status, 0);
  git(root, ["switch", "-q", "main"]);
  git(root, ["merge", "-q", "--squash", "feature"]);
  git(root, ["commit", "-q", "-m", "change a (#1)"]);
  git(root, ["switch", "-q", "-C", "feature"]);
  write("src/a.js", "export const a = 30;\n");
  assert.match(review("--no-test").out, /round 1: codex\n/);

  // The only file of a change gets another name and another text, in the same
  // commit: still the same change.
  const single = branchFixture();
  single.plan({ answer: answer({ mustFix: [finding("a poor name", { file: "src/b.js" })] }) });
  commit(single.root, "add prices", { "src/b.js": "export const b = 1;\nexport const c = 2;\n" });
  single.review("--no-test");
  rmSync(join(single.root, "src/b.js"));
  single.write("src/prices.js", "export const price = 1;\nexport const count = 2;\n");
  git(single.root, ["add", "-A"]);
  git(single.root, ["commit", "-q", "--amend", "--no-edit"]);
  assert.match(single.review("--no-test").out, /round 2: /);
  assert.match(single.calls()[1].prompt, /a poor name/);

  // All of it is taken back but the notes: nothing is left to fix.
  const notes = branchFixture();
  notes.plan({ answer: answer({ mustFix: [finding("wrong")] }) });
  notes.write("delivery/work/WORK-A/notes.md", "a record\n");
  notes.write("src/a.js", "export const a = 2;\n");
  assert.equal(notes.review("--no-test").status, 1);
  notes.write("src/a.js", "export const a = 1;\n");
  const back = notes.review("--no-test");
  assert.equal(back.status, 0, back.all);
});

test("a start named with --base holds until the mainline has caught up", () => {
  const { root, plan, calls, review } = branchFixture();
  plan();
  commit(root, "the branch below", { "src/below.js": "export const below = 1;\n" });
  const below = git(root, ["rev-parse", "HEAD"]);
  git(root, ["switch", "-q", "-c", "stacked"]);
  commit(root, "on top", { "src/a.js": "export const a = 2;\n" });
  assert.match(review("--no-test", "--base", "feature").out, /reviewing 1 file\(s\) \(\+1 -1\) since feature/);
  commit(root, "more", { "src/a.js": "export const a = 3;\n" });
  assert.match(review("--no-test").out, new RegExp(`reviewing 1 file\\(s\\) .* since feature ${below.slice(0, 7)}\\nround 2`));
  assert.equal(calls().some((call) => /below = 1/.test(call.prompt)), false);
  assert.match(review("--no-test", "--base", "nowhere").err, /--base nowhere does not name a commit/);

  // Named only once the first round has looked too far back.
  git(root, ["switch", "-q", "-c", "late"]);
  plan(...calls().map(() => ({})), { answer: answer({ mustFix: [finding("below is wrong", { file: "src/below.js" })] }) });
  assert.match(review("--no-test").out, /reviewing 2 file\(s\) .* since main .*\nround 1: codex\n[\s\S]*must fix: 1/);
  const narrowed = review("--no-test", "--base", "feature");
  assert.match(narrowed.out, /reviewing 1 file\(s\) .* since feature .*\nround 1: codex, everything again: another start\n[\s\S]*must fix: 0/);
});

test("lock files are read when nothing else changed, and a file that became a link is one file", () => {
  const { root, plan, calls, review, write } = branchFixture({ files: { "package-lock.json": '{ "left-pad": "1.0.0" }\n' } });
  plan();
  write("package-lock.json", '{ "left-pad": "1.3.0" }\n');
  assert.match(review("--no-test").out, /reviewing 1 file\(s\)[\s\S]*round 1: codex\n/);
  assert.match(calls()[0].prompt, /\+\{ "left-pad": "1\.3\.0" \}/);

  rmSync(join(root, "src/a.js"));
  symlinkSync("old.js", join(root, "src/a.js"));
  symlinkSync("built-later.js", join(root, "src/link.js"));
  const linked = review("--no-test");
  assert.match(linked.out, /reviewing 3 file\(s\)[\s\S]*round 2: /, linked.all);
  assert.match(calls()[1].prompt, /\+built-later\.js/);
  assert.match(calls()[1].prompt, /deleted file mode 100644[\s\S]*new file mode 120000/);
  assert.doesNotMatch(calls()[1].prompt, /left-pad": "1\.3\.0/);
  // Beside other files they are only named; alone since the last round they
  // are read again.
  write("package-lock.json", '{ "left-pad": "1.3.1" }\n');
  assert.match(review("--no-test").out, /round 3: /);
  assert.match(calls()[2].prompt, /\+\{ "left-pad": "1\.3\.1" \}/);
  assert.doesNotMatch(calls()[2].prompt, /不用审/);
  plan({}, {}, {}, { answer: answer({ mustFix: [finding("the lock file is behind", { file: "package.json" })] }) }, { answer: answer({ previous: [{ id: 1, fixed: true, note: "" }] }) },
    { answer: answer({ mustFix: [finding("it holds the wrong version", { file: "package-lock.json" })] }) }, { answer: answer({ previous: [{ id: 2, fixed: true, note: "" }] }) });
  write("package.json", '{ "dependencies": { "left-pad": "1.4.0" } }\n');
  assert.match(review("--no-test").out, /round 4: [\s\S]*must fix: 1/);
  write("package-lock.json", '{ "left-pad": "1.4.0" }\n');
  assert.match(review("--no-test").out, /round 5: [\s\S]*fixed: 1/);
  // Also when it goes back to what the mainline has.
  write("package.json", '{ "dependencies": { "left-pad": "1.0.0" } }\n');
  assert.match(review("--no-test").out, /round 6: [\s\S]*must fix: 1/);
  write("package-lock.json", '{ "left-pad": "1.0.0" }\n');
  assert.match(review("--no-test").out, /round 7: [\s\S]*fixed: 2/);
  write("package-lock.json", '{ "left-pad": "1.5.0" }\n');
  assert.match(review("--no-test").out, /round 8: /);
  write("package-lock.json", '{ "left-pad": "1.0.0" }\n');
  assert.match(review("--no-test").out, /round 9: /);
});

test("nothing to review, only records, no tool: each says so", () => {
  const { root, plan, calls, review, write } = branchFixture({ tools: [] });
  plan();
  const nothing = review("--no-test");
  assert.equal(nothing.status, 0);
  assert.match(nothing.out, /nothing to review: this branch changes nothing since main/);
  write(".env", "SECRET=1\n");
  assert.deepEqual(JSON.parse(review("--no-test", "--json").out), { status: "nothing", leftOut: [{ path: ".env", why: "may hold a secret" }] });
  rmSync(join(root, ".env"));
  write("delivery/work/WORK-A/notes.md", "a record\n");
  const records = review("--no-test");
  assert.equal(records.status, 0, records.all);
  assert.match(records.out, /nothing to review: only the records under delivery\/work changed/);
  write("src/a.js", "export const a = 2;\n");
  const none = review("--test", "true");
  assert.equal(none.status, 1);
  assert.match(none.out, /not reviewed: neither codex nor claude is installed here[\s\S]*tests: passed/);
  assert.match(review("--no-test", "--reviewer", "claude").err, /claude is not installed on this machine/);
  assert.equal(calls().length, 0);
  assert.equal(git(root, ["status", "--porcelain=v1"]), "M src/a.js\n?? delivery/");
});

test("--json prints one object and nothing else", () => {
  const { plan, review, write } = branchFixture();
  write("src/a.js", "export const a = 2;\n");
  write(".env", "SECRET=1\n");
  plan({ answer: answer({ mustFix: [finding("wrong")] }) });
  const result = JSON.parse(review("--json", "--test", "true").out);
  assert.equal(result.status, "must-fix");
  assert.equal(result.mustFix[0].problem, "wrong");
  assert.equal(result.reviewer, "codex");
  assert.equal(result.round, 1);
  assert.deepEqual(result.leftOut, [{ path: ".env", why: "may hold a secret" }]);
});

test("a flag that would do nothing is refused", () => {
  const { root, review } = branchFixture();
  assert.match(review("--isue", "12").err, /review does not take --isue/);
  assert.match(review("--commit", "HEAD").err, /review --commit needs --work/);
  assert.match(review("--reason", "x").err, /review --reason needs --dismiss/);
  assert.match(review("--dismiss", "1", "--reason", "x", "--issue", "12").err, /review --dismiss does not take --issue/);
  for (const name of ["--no-test", "--dismiss"]) {
    assert.match(cli(["review", "--repo", root, "--work", "WORK-A", name, ...(name === "--dismiss" ? ["1"] : [])]).err, new RegExp(`review --work does not take ${name}`));
  }
  assert.match(cli(["review", "--repo", root, "--work", ""]).err, /review requires --repo and --work/);
  // The others did nothing there before and still do not get in the way.
  assert.match(cli(["review", "--repo", root, "--work", "WORK-A", "--json"]).err, /no delivery\/run-config\.yaml/);
});
