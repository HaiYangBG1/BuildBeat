// A command that hangs is stopped long before its time is up (#207), and one
// that is only quiet is not.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createShellAdapter } from "../src/adapters/shell.js";
import { commandProcesses, cpuMs, describe } from "../src/review/idle.js";
import { start } from "../src/review/process.js";
import { EventLedger } from "../src/storage/event-ledger.js";
import { reviewerReports } from "../src/runtime/work-cost.js";
import { cli, commit, fixture, git, review, yaml } from "./support/review.js";
import { tempDir } from "./support/tmp.js";

const STALL_MS = 1500;
const skip = process.platform === "win32" ? "processes are not looked at on Windows" : false;

// Both ways a command is run: by the adapter of `review --work`, and by the
// self review.
const runners = {
  "review --work": async (dir, args, stallMs) => {
    const got = await createShellAdapter({ command: args[0], args: args.slice(1), timeoutMs: 30_000, stallMs })
      .start({ step: "verify", worker: "verifier", workspacePath: dir });
    return { hung: got.stalledMs === stallMs && stallMs > 0, timedOut: got.timedOut, code: got.exitCode, log: got.stdout + got.stderr };
  },
  "self review": async (dir, args, stallMs) => {
    const logPath = join(dir, "log.txt");
    const got = await start(args[0], args.slice(1), { cwd: dir, env: process.env, timeoutMs: 30_000, stallMs, logPath }).done;
    return { hung: got.ended === "stalled", timedOut: got.ended !== null, code: got.code, log: readFileSync(logPath, "utf8") };
  },
};

for (const [name, run] of Object.entries(runners)) {
  test(`${name}: a command that hangs is stopped, and what was still running is named`, { skip }, async () => {
    const dir = tempDir("bb-idle-");
    writeFileSync(join(dir, "stuck.test.mjs"), "console.log('begun'); setInterval(() => {}, 1e6);\n");
    const got = await run(dir, ["sh", "-c", "node stuck.test.mjs --password abc.secret --host internal.example.com; echo after"], STALL_MS);
    assert.equal(got.hung, true, got.log);
    assert.equal(got.timedOut, true);
    assert.match(got.log, /^begun\n/);
    assert.match(got.log, /nothing was printed and no CPU used for 1\.5s\. Still running then:\n(?:  .* \(pid \d+\)\n){2}$/);
    // In the order of their pids, which start over at some point.
    assert.match(got.log, /\n  sh stuck\.test\.mjs \(pid \d+\)\n/);
    assert.match(got.log, /\n  node stuck\.test\.mjs \(pid \d+\)\n/);
    assert.doesNotMatch(got.log, /secret|internal|after/);
  });

  test(`${name}: a command that computes, prints or starts processes is left alone`, { skip, concurrency: true }, async (t) => {
    const cases = {
      "uses the CPU without a word": `node -e "const end = Date.now() + ${STALL_MS * 3}; while (Date.now() < end);"`,
      "prints now and then": `for i in 1 2 3 4 5 6 7 8; do echo $i; sleep 0.6; done`,
      "polls for something to be ready": `for i in 1 2 3 4 5 6 7 8; do sleep 0.6; done`,
    };
    await Promise.all(Object.entries(cases).map(([label, script]) => t.test(label, async () => {
      const got = await run(tempDir("bb-idle-"), ["sh", "-c", script], STALL_MS);
      assert.deepEqual({ hung: got.hung, code: got.code }, { hung: false, code: 0 }, got.log);
    })));
  });

  test(`${name}: a test that waits for what it started is named too`, { skip }, async () => {
    const dir = tempDir("bb-idle-");
    writeFileSync(join(dir, "waits.test.mjs"), "import { spawnSync } from 'node:child_process'; spawnSync('sh', ['-c', 'sleep 600; echo done']);\n");
    const got = await run(dir, ["sh", "-c", "node waits.test.mjs; echo after"], STALL_MS);
    assert.match(got.log, /Still running then:\n[^]*  node waits\.test\.mjs \(pid \d+\)\n/);
    assert.match(got.log, /Still running then:\n[^]*  sleep \(pid \d+\)\n/);
  });

  test(`${name}: with 0 nothing is called hanging`, { skip }, async () => {
    const got = await run(tempDir("bb-idle-"), ["sh", "-c", "sleep 3"], 0);
    assert.deepEqual({ hung: got.hung, code: got.code }, { hung: false, code: 0 });
  });
}

test("a verify that hangs is tool trouble; the review stands and the rerun only verifies", { skip }, () => {
  const { root } = fixture({
    workConfig: yaml(["workers:", "  verifier:", "    command: sh", "    args:", "      - -c", "      - if [ -f \"$HOME/ready\" ]; then exit 0; fi; sleep 600", "    env:", `      HOME: ${tempDir("bb-idle-home-")}`, `    stallMs: ${STALL_MS}`,
      "  reviewer:", "    command: sh", "    args:", "      - -c", "      - printf '{\"findings\":[]}' > \"$BUILDBEAT_OUTPUT\""]),
  });
  const sha = commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  const hung = review(root);
  assert.equal(hung.status, 1, hung.all);
  assert.match(hung.out, /terminal: CANCELLED \(worker infrastructure failure at verify: it hung: no output and no CPU use for 1\.5s \(workers\.verifier\.stallMs sets this\); not a candidate defect\)/);
  assert.match(hung.out, /\| +sleep \(pid \d+\)/);
  assert.match(hung.out, new RegExp(`next: find out what the tests wait for, then run them again: .*--commit ${sha}   # the review stands, only verify runs`));

  const home = readFileSync(join(root, "delivery/work/WORK-A/run-config.yaml"), "utf8").match(/HOME: (\S+)/)[1];
  writeFileSync(join(home, "ready"), "");
  const again = cli(["review", "--repo", root, "--work", "WORK-A", "--commit", sha]);
  assert.match(again.out, /status: WAITING_HUMAN/, again.all);
  assert.match(again.out, /verified and reviewed with no blocking finding/);
  assert.equal(reviewerReports(EventLedger.open(join(root, ".buildbeat/runtime/runs/RUN-A-02/events.jsonl")).state.evidence).at(-1).reused?.run, "RUN-A-01");
});

test("the limit is 5 minutes unless the config says otherwise, and only the verifier has one", () => {
  const { root } = fixture();
  assert.match(cli(["check", "--repo", root]).out, /verifier: .*\(timeout 1h; stopped after 5m without output or CPU use\)\n[^]*reviewer: .*\(timeout 20m\)\n/);
  for (const [worker, value, problem] of [
    ["verifier", "soon", /workers\.verifier\.stallMs: must be a number of milliseconds, or 0 to turn it off/],
    ["reviewer", 1000, /workers\.reviewer\.stallMs/],
  ]) {
    const { root: other } = fixture({ workConfig: yaml(["workers:", `  ${worker}:`, "    command: sh", `    stallMs: ${value}`]) });
    const checked = cli(["check", "--repo", other, "--work", "WORK-A"]);
    assert.notEqual(checked.status, 0);
    assert.match(checked.all, problem);
  }
});

test("where the processes cannot be read, only the time limit ends a command", { skip }, async () => {
  const dir = tempDir("bb-idle-");
  const path = process.env.PATH;
  process.env.PATH = dir; // no ps here
  try {
    const got = await start("/bin/sleep", ["600"], { cwd: dir, env: { PATH: path }, timeoutMs: 4000, stallMs: 1000, logPath: join(dir, "log.txt") }).done;
    assert.equal(got.ended, "timeout");
  } finally {
    process.env.PATH = path;
  }
});

test("the self review tells how long it waited and where the log is", { skip }, () => {
  const { root } = fixture({ projectConfig: yaml(["workers:", "  verifier:", "    command: sh", "    args:", "      - -c", "      - sleep 600", `    stallMs: ${STALL_MS}`]) });
  git(root, ["switch", "-q", "-c", "topic"]);
  commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  const reviewer = "printf '{\"mustFix\":[],\"minor\":[]}' > \"$BUILDBEAT_OUTPUT\"";
  writeFileSync(join(root, "delivery/run-config.yaml"), `${readFileSync(join(root, "delivery/run-config.yaml"), "utf8")}  reviewer:\n    command: sh\n    args:\n      - -c\n      - ${reviewer}\n`);
  const { tests } = JSON.parse(cli(["review", "--repo", root, "--json"]).out);
  assert.equal(tests.status, "no-result");
  assert.equal(tests.reason, "they hung: no output and no CPU use for 1.5s");
  assert.match(readFileSync(tests.log, "utf8"), /Still running then:\n[^]*sleep \(pid \d+\)\n$/);
});

test("processes are read the way each system prints them", () => {
  assert.deepEqual(["0:01.23", "12:34", "01:02:03", "2-03:04:05"].map(cpuMs), [1230, 754_000, 3_723_000, 183_845_000]);
  // 20 leads the group, 21 is in it, 30 left it, 40 is somebody else's.
  const table = "   1    0    1 0:09.00\n  20    1   20 0:01.00\n  21   20   20 0:02.00\n  30   21   30 0:03.00\n  40    1   40 0:50.00\n";
  assert.deepEqual(commandProcesses(table, 20), { ids: ["20", "21", "30"], cpu: 6000 });
  assert.equal(commandProcesses(table, 99), null);
  assert.equal(commandProcesses("PID USER COMMAND\n1 root init", 1), null);
  assert.equal(describe("  8 python3 -m pytest tests/test_a.py db.example.com abc.def"), "python3 tests/test_a.py (pid 8)");
  assert.equal(describe("  7 /usr/bin/node --test-reporter=spec 测试/a.test.mjs token=x.yz a@b.co s3cret"), "node 测试/a.test.mjs (pid 7)");
  assert.equal(describe(""), null);
});
