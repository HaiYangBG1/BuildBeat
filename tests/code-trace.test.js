// Code trace (WORK-CODE-TRACE): `history --path` names the works behind
// lines of code through three facts only (a recorded run's base..candidate
// range, a "Work: <ID>" trailer, a change under delivery/work/<ID>/; since
// WORK-COMMIT-TRAILERS also a subject naming exactly one work, when nothing
// else explains the commit), counts the rest as untraced, and accept /
// check warn when delivery/ is ignored by
// Git. Real cost behind it: in a pilot workspace run records alone traced
// 20% to 82% of two months of lines, and all five code repositories kept
// delivery/ out of Git.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { parsePathSpec } from "../src/runtime/code-trace.js";
import { recordGit } from "./support/record-git.js";
import { tempDir } from "./support/tmp.js";

const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "bin", "buildbeat.js");

function fixtureEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "commit.gpgSign", GIT_CONFIG_VALUE_1: "false", ...extra };
}
const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
let clock = 0;
// Every commit a second later than the last, so "most recent first" is
// decided by time, not by name.
const git = (root, ...args) => {
  clock += 1;
  const at = new Date(Date.UTC(2026, 9, 1, 0, 0, clock)).toISOString();
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8", env: fixtureEnv({ GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }),
  }).trim();
};

function repo(path = realpathSync(tempDir("bb-trace-"))) {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  git(path, ...IDENTITY, "commit", "-q", "--allow-empty", "-m", "fixture");
  return path;
}
function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
function commit(root, message, files, ...paragraphs) {
  for (const [path, text] of Object.entries(files)) {
    write(root, path, text);
    git(root, "add", "--", path);
  }
  git(root, ...IDENTITY, "commit", "-q", "-m", message, ...paragraphs.flatMap((paragraph) => ["-m", paragraph]));
  return git(root, "rev-parse", "HEAD");
}
function work(root, id, title) {
  write(root, `delivery/work/${id}/work.md`, `# ${title}\n`);
}
function record(root, id, run, base, candidate, status = "SUCCEEDED") {
  write(root, `delivery/work/${id}/runs/${run}/run-record.json`, JSON.stringify({
    startedAt: "2026-10-01T00:00:00Z",
    terminal: { status },
    workspaces: { [run]: { base, candidate } },
  }));
}
const call = (cwd, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: fixtureEnv() });
function cli(cwd, ...args) {
  const out = call(cwd, ...args);
  assert.equal(out.status, 0, out.stderr);
  return out.stdout;
}
// What `check` prints about work W; it exits 1 while W is not accepted.
const checked = (root) => call(root, "check", "--repo", ".", "--work", "W").stdout;
const PROJECT_CONFIG = [
  "workers:", "  verifier:", "    command: bash", "    args:", "      - -lc", "      - \"true\"",
  "  reviewer:", "    command: bash", "    args:", "      - -lc", "      - \"true\"", "",
].join("\n");
const WORK_CONFIG = "allowedPaths:\n  - src\n";
const traced = (cwd, spec) => JSON.parse(cli(cwd, "history", "--repo", ".", "--path", spec, "--json"));
const lines = (...items) => `${items.join("\n")}\n`;

// One file whose lines come from a run range, a trailer, a work folder, a
// subject that only mentions a work, and a trailer naming no known work.
function traceFixture() {
  const root = repo();
  const start = commit(root, "chore: start, see WORK-RUN and WORK-FOLDER", { "src/a.js": lines("one", "two") });
  const first = commit(root, "builder: RUN-A-01 attempt 1", { "src/a.js": lines("one", "two", "three") });
  const second = commit(root, "feat: four", { "src/a.js": lines("one", "two", "three", "four") }, "Work: WORK-TRAILER");
  const third = commit(root, "docs: five with notes", {
    "src/a.js": lines("one", "two", "three", "four", "five"),
    "delivery/work/WORK-FOLDER/notes.md": "notes\n",
  });
  const mention = commit(root, "fix: six, as WORK-TRAILER and WORK-FOLDER asked", { "src/a.js": lines("one", "two", "three", "four", "five", "six") });
  const gone = commit(root, "feat: seven", { "src/a.js": lines("one", "two", "three", "four", "five", "six", "seven") }, "Work: WORK-GONE");
  work(root, "WORK-RUN", "Run work");
  record(root, "WORK-RUN", "RUN-A-01", start, first);
  // An earlier, superseded run of the same work that also covered "four".
  record(root, "WORK-RUN", "RUN-A-02", start, second, "SUPERSEDED");
  work(root, "WORK-TRAILER", "Trailer work");
  work(root, "WORK-FOLDER", "Folder work");
  write(root, "delivery/work/WORK-FOLDER/result.md", "# WORK-FOLDER result\n\nFive lines and notes shipped.\n");
  write(root, "delivery/work/WORK-FOLDER/decisions.jsonl", `${JSON.stringify({
    ts: "2026-10-02T00:00:00Z", decision: "closed", transition: "close-work", subject: { result: "five shipped" }, by: "owner",
  })}\n`);
  return { root, start, first, second, third, mention, gone };
}

test("each of the three facts traces lines to a work; a subject naming two works counts for neither", () => {
  const { root, start, mention } = traceFixture();
  const trace = traced(root, "src/a.js");
  assert.equal(trace.path, "src/a.js");
  assert.deepEqual(trace.lines, { from: 1, to: 7, total: 7 });
  const byWork = Object.fromEntries(trace.works.map((row) => [row.work, row]));
  assert.deepEqual(byWork["WORK-FOLDER"].via, [{ kind: "folder" }]);
  assert.equal(byWork["WORK-FOLDER"].lines, 1);
  assert.deepEqual(byWork["WORK-TRAILER"].via, [{ kind: "trailer" }]);
  // "three" lies in both runs' ranges, "four" only in the superseded one.
  assert.deepEqual(byWork["WORK-RUN"].via, [{ kind: "run", run: "RUN-A-01" }, { kind: "run", run: "RUN-A-02" }]);
  assert.equal(byWork["WORK-RUN"].lines, 2);
  // Lines one, two (the start) and six are untraced: their subjects each
  // name two works, and a subject counts only when it names exactly one
  // (WORK-COMMIT-TRAILERS, tests/commit-trailers.test.js); nothing is
  // guessed.
  assert.equal(trace.untraced.lines, 3);
  assert.deepEqual(trace.untraced.commits.map((item) => item.commit), [start, mention]);
  // A trailer naming a work with no folder in reach is listed, not dropped.
  assert.equal(byWork["WORK-GONE"].stage, null);
  assert.equal(byWork["WORK-GONE"].title, null);
});

test("works are listed most recent first, with stage, title, summary and where to read", () => {
  const { root } = traceFixture();
  const trace = traced(root, "src/a.js");
  // WORK-RUN's superseded run also covers "four", the commit WORK-TRAILER
  // wrote, so the two tie on time and the tie goes by name.
  assert.deepEqual(trace.works.map((row) => row.work), ["WORK-GONE", "WORK-FOLDER", "WORK-RUN", "WORK-TRAILER"]);
  const folder = trace.works.find((row) => row.work === "WORK-FOLDER");
  assert.equal(folder.stage, "CLOSED");
  assert.equal(folder.title, "Folder work");
  assert.equal(folder.summary, "Five lines and notes shipped.");
  assert.deepEqual(folder.read, ["delivery/work/WORK-FOLDER/work.md", "delivery/work/WORK-FOLDER/result.md"]);
  const run = trace.works.find((row) => row.work === "WORK-RUN");
  assert.equal(run.stage, "MERGED");
  assert.equal(run.summary, null);

  const text = cli(root, "history", "--repo", ".", "--path", "src/a.js");
  assert.match(text, /^src\/a\.js:1-7 — 7 lines, 4 works$/m);
  assert.match(text, /^ {2}WORK-FOLDER {2}CLOSED {2}Folder work \(1 line; via work folder\)$/m);
  assert.match(text, /^ {4}result: Five lines and notes shipped\.$/m);
  assert.match(text, /^ {4}read: delivery\/work\/WORK-FOLDER\/work\.md, delivery\/work\/WORK-FOLDER\/result\.md$/m);
  assert.match(text, /^ {2}WORK-RUN {2}MERGED {2}Run work \(2 lines; via run RUN-A-01, RUN-A-02\)$/m);
  assert.match(text, /^ {2}WORK-TRAILER {2}WORK_DRAFT {2}Trailer work \(1 line; via Work trailer\)$/m);
  assert.match(text, /^ {2}WORK-GONE {2}NOT_FOUND {2}\(no records in reach\) \(1 line; via Work trailer\)$/m);
  assert.match(text, /^ {2}not traced to a work: 3 lines in 2 commits$/m);
  assert.match(text, /^ {4}[0-9a-f]{7} chore: start, see WORK-RUN and WORK-FOLDER$/m);
});

// WORK-POSITIONING-ALIGN: each work says who approved the version that
// reached main and who closed it. The latest merge approval here is for a
// candidate that never reached main, so only the bound one may show.
test("each work names who approved its merged candidate and who closed or cancelled it", () => {
  const root = repo();
  const base = commit(root, "chore: start", { "src/b.js": lines("one") });
  const stale = commit(root, "feat: two", { "src/b.js": lines("one", "two") });
  const merged = commit(root, "fix: two, quoted", { "src/b.js": lines("one", "two!") });
  const dropped = commit(root, "feat: three", { "src/b.js": lines("one", "two!", "three") }, "Work: WORK-DROPPED");
  git(root, "checkout", "-q", "-b", "side");
  const side = commit(root, "feat: side", { "src/b.js": lines("one", "two!", "three", "side") });
  git(root, "checkout", "-q", "main");
  work(root, "WORK-APPROVED", "Approved work");
  record(root, "WORK-APPROVED", "RUN-B-01", base, stale, "SUPERSEDED");
  record(root, "WORK-APPROVED", "RUN-B-02", stale, merged);
  record(root, "WORK-APPROVED", "RUN-B-03", merged, side, "SUPERSEDED");
  const human = { kind: "human", id: "owner", source: "flag" };
  const agent = { kind: "agent", id: "claude-code", source: "env" };
  const approval = (run, candidate, ts, actor) => JSON.stringify({
    ts, run, decisionRef: `D-${run}-1`, decision: "approved", transition: "enter-wait-merge",
    subject: { candidate }, by: actor.id, actor,
  });
  write(root, "delivery/work/WORK-APPROVED/decisions.jsonl", lines(
    approval("RUN-B-01", stale, "2026-10-03T00:00:00Z", human),
    approval("RUN-B-02", merged, "2026-10-04T00:00:00Z", human),
    approval("RUN-B-03", side, "2026-10-05T00:00:00Z", agent),
  ));
  work(root, "WORK-DROPPED", "Dropped work");
  write(root, "delivery/work/WORK-DROPPED/decisions.jsonl", lines(JSON.stringify({
    ts: "2026-10-06T00:00:00Z", decisionRef: "C-WORK-DROPPED-1", decision: "cancelled", transition: "close-work",
    subject: { result: "not needed" }, by: "claude-code", actor: agent,
  })));

  const trace = traced(root, "src/b.js");
  const byWork = Object.fromEntries(trace.works.map((row) => [row.work, row]));
  assert.deepEqual(byWork["WORK-APPROVED"].approved, {
    at: "2026-10-04T00:00:00Z", by: "owner", who: "owner (person)", run: "RUN-B-02", decisionRef: "D-RUN-B-02-1",
  });
  assert.equal(byWork["WORK-APPROVED"].closed, null);
  assert.equal(byWork["WORK-DROPPED"].approved, null);
  assert.deepEqual(byWork["WORK-DROPPED"].closed, {
    at: "2026-10-06T00:00:00Z", by: "claude-code", who: "claude-code (AI session)", decision: "cancelled", decisionRef: "C-WORK-DROPPED-1",
  });

  const text = cli(root, "history", "--repo", ".", "--path", "src/b.js");
  assert.match(text, /^ {2}WORK-APPROVED .*\n {4}approved: 2026-10-04T00:00:00Z by owner \(person\) \(RUN-B-02\)\n {4}read: /m);
  assert.doesNotMatch(text, /approved: .*(RUN-B-0[13]|2026-10-0[35])/);
  assert.match(text, /^ {2}WORK-DROPPED .*\n {4}cancelled: 2026-10-06T00:00:00Z by claude-code \(AI session\)\n {4}read: /m);

  // A closing row written before identities were recorded says so.
  const folder = traced(traceFixture().root, "src/a.js").works.find((row) => row.work === "WORK-FOLDER");
  assert.deepEqual(folder.closed, {
    at: "2026-10-02T00:00:00Z", by: "owner", who: "owner (identity not recorded)", decision: "closed", decisionRef: null,
  });
  assert.equal(folder.approved, null);
  const folderText = cli(traceFixture().root, "history", "--repo", ".", "--path", "src/a.js");
  assert.match(folderText, /^ {4}closed: 2026-10-02T00:00:00Z by owner \(identity not recorded\)\n {4}result: Five lines and notes shipped\.$/m);
  // Works with neither record keep their rows as before.
  const run = traced(traceFixture().root, "src/a.js").works.find((row) => row.work === "WORK-RUN");
  assert.equal(run.approved, null);
  assert.equal(run.closed, null);
  assert.match(folderText, /^ {2}WORK-RUN .*\n {4}read: delivery\/work\/WORK-RUN\/work\.md$/m);
});

test("a line or a range narrows the trace; bad ranges and untracked files are refused", () => {
  const { root } = traceFixture();
  const one = traced(root, "src/a.js:4");
  assert.deepEqual(one.lines, { from: 4, to: 4, total: 1 });
  assert.deepEqual(one.works.map((row) => row.work).sort(), ["WORK-RUN", "WORK-TRAILER"]);
  const range = traced(root, "src/a.js:1-2");
  assert.deepEqual(range.works, []);
  assert.equal(range.untraced.lines, 2);
  assert.match(cli(root, "history", "--repo", ".", "--path", "src/a.js:3"), /^src\/a\.js:3 — 1 line, 1 work$/m);

  const out = call(root, "history", "--repo", ".", "--path", "src/a.js:6-9");
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /src\/a\.js has 7 lines at HEAD; 6-9 is out of range/);
  write(root, "src/new.js", "draft\n");
  assert.match(call(root, "history", "--repo", ".", "--path", "src/new.js").stderr, /src\/new\.js is not a file tracked by Git at HEAD/);
  assert.match(call(root, "history", "--repo", ".", "--path", "src/missing.js").stderr, /src\/missing\.js is not a file tracked by Git at HEAD/);
  assert.match(call(root, "history", "--repo", ".", "--path", "src").stderr, /src is not a file tracked by Git at HEAD/);
  assert.deepEqual(parsePathSpec("src/a.js:3-4"), { file: "src/a.js", from: 3, to: 4 });
  assert.deepEqual(parsePathSpec("src/a.js"), { file: "src/a.js", from: null, to: null });
});

test("a rebased commit keeps its trailer though its recorded run range no longer covers it", () => {
  const root = repo();
  const base = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "-b", "feature");
  const before = commit(root, "builder: RUN-R-01 attempt 1", { "src/r.js": lines("rebased") }, "Work: WORK-R");
  git(root, "checkout", "-q", "main");
  commit(root, "chore: elsewhere", { "other.txt": "x\n" });
  git(root, ...IDENTITY, "rebase", "-q", "main", "feature");
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--ff-only", "feature");
  work(root, "WORK-R", "Rebased work");
  record(root, "WORK-R", "RUN-R-01", base, before);
  const [row] = traced(root, "src/r.js").works;
  assert.equal(row.work, "WORK-R");
  assert.deepEqual(row.via, [{ kind: "trailer" }]);
  assert.notEqual(row.commits[0], before);
});

test("a Work: line counts only inside Git's trailer block", () => {
  const root = repo();
  commit(root, "Work: WORK-SUBJECT", { "src/t.js": lines("one") });
  commit(root, "feat: two", { "src/t.js": lines("one", "two") }, "Work: WORK-BODY", "a closing paragraph, so the line above is body text");
  commit(root, "feat: three", { "src/t.js": lines("one", "two", "three") }, "body", "Work: WORK-A\nCo-Authored-By: someone\nwork: WORK-B");
  const trace = traced(root, "src/t.js");
  assert.deepEqual(trace.works.map((row) => row.work).sort(), ["WORK-A", "WORK-B"]);
  for (const row of trace.works) assert.deepEqual(row.via, [{ kind: "trailer" }]);
  assert.equal(trace.untraced.lines, 2);
  assert.deepEqual(trace.untraced.commits.map((item) => item.subject).sort(), ["Work: WORK-SUBJECT", "feat: two"]);
});

test("a line written in a merge commit traces through what the merge changed", () => {
  const root = repo();
  commit(root, "base", { "src/m.js": lines("start") });
  git(root, "checkout", "-q", "-b", "side");
  commit(root, "side change", { "src/m.js": lines("side") });
  git(root, "checkout", "-q", "main");
  commit(root, "main change", { "src/m.js": lines("main") });
  // The merge conflicts; the person resolves it by hand and records the
  // resolution in the work's notes in the same merge commit.
  assert.throws(() => git(root, ...IDENTITY, "merge", "-q", "side"));
  write(root, "src/m.js", lines("resolved"));
  write(root, "delivery/work/WORK-M/notes.md", "resolved the conflict\n");
  git(root, "add", "--", "src/m.js", "delivery/work/WORK-M/notes.md");
  git(root, ...IDENTITY, "commit", "-q", "--no-edit");
  work(root, "WORK-M", "Merge work");
  const [row] = traced(root, "src/m.js").works;
  assert.equal(row.work, "WORK-M");
  assert.deepEqual(row.via, [{ kind: "folder" }]);
});

test("records kept in the checkout around a code repository still trace its lines", () => {
  const main = repo();
  const code = repo(join(main, "code"));
  const base = git(code, "rev-parse", "HEAD");
  const change = commit(code, "builder: RUN-L-01 attempt 1", { "src/l.js": lines("legacy") });
  work(main, "WORK-L", "Legacy work");
  record(main, "WORK-L", "RUN-L-01", base, change);
  const [row] = traced(code, "src/l.js").works;
  assert.equal(row.work, "WORK-L");
  assert.deepEqual(row.via, [{ kind: "run", run: "RUN-L-01" }]);
  assert.equal(row.title, "Legacy work");
  assert.deepEqual(row.read, ["../delivery/work/WORK-L/work.md"]);
  // From the main repository, a relative path is read in the repository
  // given with --repo, and the files to read are named from the caller.
  const fromMain = JSON.parse(cli(main, "history", "--repo", "code", "--path", "src/l.js", "--json"));
  assert.equal(fromMain.works[0].work, "WORK-L");
  assert.deepEqual(fromMain.works[0].read, ["delivery/work/WORK-L/work.md"]);
});

test("accept and check warn when delivery/ is ignored by Git, and stay quiet otherwise", () => {
  const root = repo();
  work(root, "W", "Ignored work");
  write(root, "delivery/run-config.yaml", PROJECT_CONFIG);
  write(root, "delivery/work/W/run-config.yaml", WORK_CONFIG);
  const warning = /^warning: delivery\/work\/W\/ is ignored by Git here \(\.gitignore or \.git\/info\/exclude\); its records will not travel with the code$/m;
  assert.doesNotMatch(checked(root), warning);
  appendFileSync(join(root, ".git", "info", "exclude"), "/delivery/\n");
  assert.match(cli(root, "accept", "--repo", ".", "--work", "W", "--by", "owner"), warning);
  assert.match(checked(root), warning);
  writeFileSync(join(root, ".git", "info", "exclude"), "");
  write(root, ".gitignore", "delivery/\n");
  assert.match(checked(root), warning);
  writeFileSync(join(root, ".gitignore"), "");
  assert.doesNotMatch(checked(root), warning);
  assert.match(readFileSync(join(root, "delivery/work/W/decisions.jsonl"), "utf8"), /accept-work/);
});

// WORK-DELIVERY-BINARIES: screenshots, archives, logs and big files grow Git
// history for good. Real cost behind it: in a pilot workspace the main
// repository's history reached 36 MB in two months, nearly all evidence
// screenshots, while five code repositories' text records came to 0.85 MB.
function heavyFixture() {
  const root = repo();
  work(root, "W", "Heavy work");
  write(root, "delivery/run-config.yaml", PROJECT_CONFIG);
  write(root, "delivery/work/W/run-config.yaml", WORK_CONFIG);
  write(root, "delivery/work/W/notes.md", "small notes\n");
  return root;
}
const heavyLine = (text) => text.split("\n").find((line) => line.startsWith("warning: delivery/work/W/ has ")) ?? null;
const HEAVY_TAIL = "; keep screenshots, archives and logs on this machine (see templates/gitignore.template)";

test("accept and check warn about screenshots, archives, logs and big files that would go into Git", () => {
  const root = heavyFixture();
  assert.equal(heavyLine(checked(root)), null);
  write(root, "delivery/work/W/evidence/shot.png", "png-bytes");
  write(root, "delivery/work/W/evidence/big.json", `${"x".repeat(300 * 1024 - 1)}\n`);
  const expected = "warning: delivery/work/W/ has 2 file(s) that would go into Git and stay in its history for good: "
    + `evidence/big.json (300 KB), evidence/shot.png (1 KB)${HEAVY_TAIL}`;
  assert.equal(heavyLine(checked(root)), expected);
  assert.equal(heavyLine(cli(root, "accept", "--repo", ".", "--work", "W", "--by", "owner")), expected);

  // With the template's rules the screenshot stays on this machine; the big
  // file still would go into Git.
  writeFileSync(join(root, ".gitignore"), readFileSync(join(ROOT, "templates", "gitignore.template"), "utf8"));
  assert.equal(heavyLine(checked(root)),
    `warning: delivery/work/W/ has 1 file(s) that would go into Git and stay in its history for good: evidence/big.json (300 KB)${HEAVY_TAIL}`);

  // Once committed it is history already; deleting it would not shrink Git.
  git(root, "add", "--", "delivery/work/W/evidence/big.json");
  git(root, ...IDENTITY, "commit", "-q", "-m", "records");
  assert.equal(heavyLine(checked(root)), null);
});

test("the heavy-file warning names five files, sizes past 1024 KB in MB, and counts the rest", () => {
  const root = heavyFixture();
  for (let i = 1; i <= 6; i += 1) write(root, `delivery/work/W/logs/run-${i}.log`, "line\n");
  write(root, "delivery/work/W/bundle.tgz", "x".repeat(1536 * 1024));
  assert.equal(heavyLine(checked(root)),
    "warning: delivery/work/W/ has 7 file(s) that would go into Git and stay in its history for good: "
    + `bundle.tgz (1.5 MB), logs/run-1.log (1 KB), logs/run-2.log (1 KB), logs/run-3.log (1 KB), logs/run-4.log (1 KB), and 2 more${HEAVY_TAIL}`);
});

test("both gitignore templates keep delivery/ in Git and its screenshots, archives and logs out", () => {
  for (const template of ["templates/gitignore.template", "example/gitignore.template"]) {
    const root = repo();
    writeFileSync(join(root, ".gitignore"), readFileSync(join(ROOT, template), "utf8"));
    const ignored = (path) => spawnSync("git", ["-C", root, "check-ignore", "-q", "--no-index", path], { env: fixtureEnv() }).status === 0;
    for (const path of ["delivery/work/W/work.md", "delivery/work/W/runs/RUN-W-01/run-record.json", "delivery/work/W/decisions.jsonl"]) {
      assert.equal(ignored(path), false, `${template} ignores ${path}`);
    }
    for (const path of ["delivery/work/W/a.png", "delivery/work/W/evidence/b.jpg", "delivery/work/W/c.zip", "delivery/work/W/d.tgz", "delivery/work/W/e.log"]) {
      assert.equal(ignored(path), true, `${template} keeps ${path} in Git`);
    }
  }
});

// WORK-FOLDER-EXTRAS: a work's folder holds its records, not the process
// material around them. Real cost behind it: in a pilot workspace's main
// repository 55 of 93 works held more than 10 files besides their records
// (one held 699), mostly command output, readback results and one-off
// scripts, while four code repositories' 46 works held 3 at most.
function extrasFixture() {
  const root = repo();
  work(root, "W", "Busy work");
  write(root, "delivery/run-config.yaml", PROJECT_CONFIG);
  write(root, "delivery/work/W/run-config.yaml", WORK_CONFIG);
  write(root, "delivery/work/W/run-config-staging.yml", WORK_CONFIG);
  for (const path of ["result.md", "env-facts.md"]) write(root, `delivery/work/W/${path}`, "# record\n");
  for (const path of ["decisions.jsonl", "review-findings.jsonl", "releases.jsonl"]) write(root, `delivery/work/W/${path}`, "");
  write(root, "delivery/work/W/runs/RUN-W-01/run-record.json", "{}\n");
  for (let i = 1; i <= 10; i += 1) write(root, `delivery/work/W/out/f${String(i).padStart(2, "0")}.txt`, "output\n");
  return root;
}
const extrasLine = (text) => text.split("\n").find((line) => line.startsWith("warning: delivery/work/W/ holds ")) ?? null;
const EXTRAS_TAIL = "; keep command output, readback results and one-off scripts out of it "
  + "(the runtime keeps verify, review and readback output on this machine) and write the conclusions into result.md";

test("accept and check warn when a work's folder holds more than 10 files besides its records", () => {
  const root = extrasFixture();
  assert.equal(extrasLine(checked(root)), null);
  assert.equal(extrasLine(cli(root, "accept", "--repo", ".", "--work", "W", "--by", "owner")), null);

  write(root, "delivery/work/W/runs/RUN-W-01/dump.txt", "output\n");
  const expected = "warning: delivery/work/W/ holds 11 files besides its records: "
    + `out/f01.txt, out/f02.txt, out/f03.txt, out/f04.txt, out/f05.txt, and 6 more${EXTRAS_TAIL}`;
  assert.equal(extrasLine(checked(root)), expected);
  assert.equal(extrasLine(cli(root, "accept", "--repo", ".", "--work", "W", "--by", "owner")), expected);
});

test("files already in Git count toward the folder warning, ignored and deleted ones do not", () => {
  const root = extrasFixture();
  write(root, "delivery/work/W/out/f11.txt", "output\n");
  git(root, "add", "--", "delivery");
  git(root, ...IDENTITY, "commit", "-q", "-m", "records and output");
  assert.match(extrasLine(checked(root)) ?? "", /holds 11 files besides its records/);

  // A screenshot the template keeps on this machine is not in the folder Git shows.
  writeFileSync(join(root, ".gitignore"), readFileSync(join(ROOT, "templates", "gitignore.template"), "utf8"));
  write(root, "delivery/work/W/out/shot.png", "png-bytes");
  assert.match(extrasLine(checked(root)) ?? "", /holds 11 files besides its records/);

  // Deleting one from the folder brings it back to 10, before the deletion is committed.
  git(root, "rm", "-q", "--cached", "--", "delivery/work/W/out/f11.txt");
  execFileSync("rm", [join(root, "delivery/work/W/out/f11.txt")]);
  assert.equal(extrasLine(checked(root)), null);
  write(root, "delivery/work/W/out/f11.txt", "output\n");
  execFileSync("rm", [join(root, "delivery/work/W/out/f10.txt")]);
  assert.equal(extrasLine(checked(root)), null);
});

// WORK-SCOPE-RENAMES: history --path reads the same on every machine.
test("history --path reads the same whatever the user's blame and log settings", () => {
  const { root } = traceFixture();
  const config = join(realpathSync(tempDir("bb-trace-cfg-")), "config");
  writeFileSync(config, "[blame]\n\tignoreRevsFile = .git-blame-ignore-revs\n[log]\n\tshowSignature = true\n");
  for (const args of [["--json"], []]) {
    const plain = cli(root, "history", "--repo", ".", "--path", "src/a.js", ...args);
    const out = spawnSync(process.execPath, [CLI, "history", "--repo", ".", "--path", "src/a.js", ...args], {
      cwd: root, encoding: "utf8", env: fixtureEnv({ GIT_CONFIG_GLOBAL: config }),
    });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout, plain);
  }
});

test("a commit that moves a file out of a work's folder still traces to that work", () => {
  const root = repo();
  commit(root, "docs: notes", { "delivery/work/WORK-MOVED/notes.md": "notes kept for a while\n", "src/b.js": lines("one") });
  write(root, "src/b.js", lines("one", "two"));
  mkdirSync(join(root, "docs"), { recursive: true });
  git(root, "add", "--", "src/b.js");
  git(root, "mv", "delivery/work/WORK-MOVED/notes.md", "docs/moved-notes.md");
  git(root, ...IDENTITY, "commit", "-q", "-m", "chore: two, notes moved out");
  work(root, "WORK-MOVED", "Moved work");
  const trace = traced(root, "src/b.js:2");
  assert.deepEqual(trace.works.map((row) => [row.work, row.via]), [["WORK-MOVED", [{ kind: "folder" }]]]);
  assert.equal(trace.untraced.lines, 0);
});

test("history --path reads paths holding any byte but NUL, including Git's own field marks", () => {
  const root = repo();
  // \x1d, \x1e and \x1f are legal in file names; with -z Git prints them as
  // they are, so only NUL may separate what the log prints.
  const odd = "delivery/work/WORK-ODD/a\x1db\x1ec\x1fd\n.md";
  commit(root, "docs: odd notes and one", { [odd]: "notes\n", "src/c.js": lines("one") });
  commit(root, "\x1fsubject with a mark", { "src/c.js": lines("one", "two"), "\x1ftop.txt": "top\n" }, "Work: WORK-ODD");
  work(root, "WORK-ODD", "Odd work");
  const trace = traced(root, "src/c.js");
  assert.deepEqual(trace.works.map((row) => [row.work, row.lines, row.via]), [["WORK-ODD", 2, [{ kind: "folder" }, { kind: "trailer" }]]]);
  assert.equal(trace.untraced.lines, 0);
});

// The works behind a file are looked up together. In this repository a trace
// of one file started 554 Git processes, most of them for the promotion
// lines of result.md, which history does not show.
test("history --path starts no more Git processes for more works, and keeps two checkouts apart", () => {
  const main = repo();
  const code = repo(join(main, "code"));
  git(code, "checkout", "-q", "-b", "release");
  // In each checkout one work is on the branch it has checked out, and one
  // only on a branch named like the other checkout's.
  const made = [];
  for (const [root, here, elsewhere, name] of [[code, "release", "main", "CODE"], [main, "main", "release", "MAIN"]]) {
    const start = git(root, "rev-parse", "HEAD");
    const doc = commit(root, "docs: promoted", { "docs/a.md": "a\n", "docs/b.md": "b\n" });
    git(root, "checkout", "-q", "-B", elsewhere, start);
    const aside = commit(root, "feat: aside", { "aside.txt": "aside\n" });
    git(root, "checkout", "-q", here);
    made.push({ root, id: `WORK-${name}-ON`, start, doc, candidate: doc }, { root, id: `WORK-${name}-OFF`, start, doc, candidate: aside });
  }
  made.forEach(({ root, id, start, doc, candidate }, index) => {
    commit(code, `feat: line ${index + 1}`, { "src/l.js": lines(...made.slice(0, index + 1).map((item) => item.id)) }, `Work: ${id}`);
    work(root, id, id);
    record(root, id, `RUN-${id}`, start, candidate);
    write(root, `delivery/work/${id}/result.md`, lines("# Result", "", `- docs/a.md @ ${doc} — added`, `- docs/b.md @ ${doc} — added`));
  });
  const recorder = recordGit();
  const history = (spec) => {
    let works;
    const calls = recorder.during(() => {
      const out = spawnSync(process.execPath, [CLI, "history", "--repo", ".", "--path", spec, "--json"], {
        cwd: code, encoding: "utf8", env: fixtureEnv(recorder.env),
      });
      assert.equal(out.status, 0, out.stderr);
      works = JSON.parse(out.stdout).works.map((row) => [row.work, row.stage]);
    });
    return { works, calls };
  };
  const all = history("src/l.js");
  assert.deepEqual(all.works, [
    ["WORK-MAIN-OFF", "MERGE_READY"],
    ["WORK-MAIN-ON", "MERGED"],
    ["WORK-CODE-OFF", "MERGE_READY"],
    ["WORK-CODE-ON", "MERGED"],
  ]);
  // Lines 2 and 3 are one work of each checkout.
  const two = history("src/l.js:2-3");
  assert.deepEqual(two.works, [["WORK-MAIN-ON", "MERGED"], ["WORK-CODE-OFF", "MERGE_READY"]]);
  assert.equal(all.calls.length, two.calls.length, all.calls.join("\n"));
  // Nor do the promotion lines cost any.
  for (const { root, id } of made) rmSync(join(root, "delivery", "work", id, "result.md"));
  assert.equal(history("src/l.js").calls.length, all.calls.length, all.calls.join("\n"));
});
