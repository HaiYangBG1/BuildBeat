// A worker that hangs or cannot start: the shell adapter says so, and the
// review ends CANCELLED, which is no verdict on the commit.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createShellAdapter } from "../src/adapters/shell.js";
import { commandEnv } from "../src/review/reviewer.js";
import { formatLimit, formatMs } from "../src/runtime/hints.js";
import { gone, until } from "./support/process.js";
import { commit, fixture, record, reviewWith, statusRow, worker } from "./support/review.js";
import { tempDir } from "./support/tmp.js";

const step = (workspacePath) => ({ step: "verify", worker: "verifier", workspacePath, input: {} });
const pidIn = (path) => (existsSync(path) ? Number(readFileSync(path, "utf8")) : 0);

test("the shell adapter returns the worker's exit code, stdout and stderr", () => {
  const root = tempDir("bb-live-");
  const adapter = createShellAdapter({ command: "bash", args: ["-lc", "echo plain; echo warn >&2; exit 3"] });
  const result = adapter.execute({ step: "verify", worker: "verifier", workspacePath: root, input: {} });
  assert.equal(result.exitCode, 3);
  assert.equal(result.stdout.trim(), "plain");
  assert.equal(result.stderr.trim(), "warn");
  assert.equal(result.timedOut, false);
  assert.equal(result.spawnError, null);
});

// Bash takes a -c command whose stdin is a socket (what Node calls a pipe)
// for one started by a remote login unless SHLVL says otherwise, and then
// reads ~/.bashrc. The worker here starts such a command and holds its stdin
// open: on its own the adapter closes it at once, and only some runs hit it.
test("a bash command in the allowlisted environment does not read ~/.bashrc", () => {
  const home = tempDir("bb-live-home-");
  writeFileSync(join(home, ".bashrc"), "echo bashrc was read\n");
  const script = join(home, "worker.mjs");
  writeFileSync(script, `import { spawn } from "node:child_process";
spawn("bash", ["-c", "echo done"], { stdio: ["pipe", "inherit", "inherit"] }).on("exit", () => process.exit(0));
`);
  const adapter = createShellAdapter({ command: process.execPath, args: [script], env: { HOME: home } });
  assert.equal(adapter.execute({ step: "verify", worker: "verifier", workspacePath: home, input: {} }).stdout, "done\n");
  // The self review builds the environment of a configured command itself.
  const own = spawnSync(process.execPath, [script], { encoding: "utf8", env: commandEnv({ env: { HOME: home } }) });
  assert.equal(own.stdout, "done\n");
});

test("the shell adapter reports a worker that outlives its timeout, and one that cannot start", () => {
  const root = tempDir("bb-live-");
  const slow = createShellAdapter({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 20000)"], timeoutMs: 300 });
  const hung = slow.execute({ step: "verify", worker: "verifier", workspacePath: root, input: {} });
  assert.equal(hung.timedOut, true);
  assert.equal(hung.spawnError, null);
  const missing = createShellAdapter({ command: "no-such-command-bb-test" });
  const failed = missing.execute({ step: "verify", worker: "verifier", workspacePath: root, input: {} });
  assert.equal(failed.timedOut, false);
  assert.match(failed.spawnError, /ENOENT/);
});

test("a command stopped at its time limit takes along everything it started", () => {
  // One of its processes cleans up when asked to stop; the other never listens.
  const script = [
    `sh -c 'trap "echo bye > bye; exit" TERM; echo $$ > polite; while :; do sleep 0.1; done' &`,
    `sh -c 'trap "" TERM; echo $$ > deaf; while :; do sleep 0.1; done'`,
  ].join("\n");
  let root;
  let result;
  // A machine too busy to have both up in time gets a longer limit.
  for (let timeoutMs = 1000; timeoutMs <= 32_000 && !(root && pidIn(join(root, "polite")) && pidIn(join(root, "deaf"))); timeoutMs *= 2) {
    root = tempDir("bb-live-");
    result = createShellAdapter({ command: "sh", args: ["-c", script], timeoutMs }).execute(step(root));
  }
  assert.deepEqual([result.timedOut, result.exitCode, result.spawnError], [true, null, null]);
  assert.equal(readFileSync(join(root, "bye"), "utf8"), "bye\n");
  assert.deepEqual(["polite", "deaf"].map((name) => gone(pidIn(join(root, name)))), [true, true]);
});

test("a command stopped from outside has no result, however it exits", () => {
  const root = tempDir("bb-live-");
  // It ends the process that runs it, and exits 0 when asked to stop.
  const script = 'trap "exit 0" TERM; kill -TERM $PPID; while :; do sleep 0.1; done';
  const result = createShellAdapter({ command: "sh", args: ["-c", script], timeoutMs: 60_000 }).execute(step(root));
  assert.deepEqual([result.timedOut, result.exitCode, result.signal], [false, null, "SIGTERM"]);
});

test("what a finished command leaves running is stopped, and the step does not wait for it", () => {
  // Both hold the command's output open.
  const left = tempDir("bb-live-");
  const result = createShellAdapter({ command: "sh", args: ["-c", "sleep 600 & echo $! > left; echo done"], timeoutMs: 60_000 }).execute(step(left));
  assert.deepEqual([result.timedOut, result.exitCode, result.stdout], [false, 0, "done\n"]);
  assert.equal(gone(pidIn(join(left, "left"))), true);

  // A daemon in a session of its own is out of reach, and not waited for.
  const daemon = tempDir("bb-live-");
  const start = 'const c = require("node:child_process").spawn("sleep", ["600"], { detached: true, stdio: "inherit" }); require("node:fs").writeFileSync("left", String(c.pid)); c.unref(); console.log("done");';
  const besides = createShellAdapter({ command: process.execPath, args: ["-e", start], timeoutMs: 60_000 }).execute(step(daemon));
  process.kill(pidIn(join(daemon, "left")));
  assert.deepEqual([besides.timedOut, besides.exitCode, besides.stdout], [false, 0, "done\n"]);
});

test("a command does not outlive the buildbeat process that waits for it", async () => {
  const root = tempDir("bb-live-");
  const script = join(root, "wait.mjs");
  writeFileSync(script, [
    `import { createShellAdapter } from ${JSON.stringify(new URL("../src/adapters/shell.js", import.meta.url).href)};`,
    `createShellAdapter({ command: "sh", args: ["-c", "sleep 600 & echo $! > left; wait"] }).execute(${JSON.stringify(step(root))});`,
  ].join("\n"));
  const waiting = spawn(process.execPath, [script], { detached: true, stdio: "ignore" });
  assert.equal(await until(() => pidIn(join(root, "left")) > 0), true);
  // Its whole process group at once, as some hosts do at their own limit.
  process.kill(-waiting.pid, "SIGKILL");
  assert.equal(await until(() => gone(pidIn(join(root, "left")))), true);
});

test("a worker that times out or crashes ends the review CANCELLED, not FAILED", async (t) => {
  const cases = {
    "the verifier times out": {
      workers: { verifier: worker({ exitCode: null, signal: "SIGTERM", timedOut: true }) },
      reason: /worker infrastructure failure at verify: timeout; not a candidate defect/,
    },
    "the verifier cannot be started": {
      workers: { verifier: worker({ exitCode: null, spawnError: "spawn nope ENOENT" }) },
      reason: /worker infrastructure failure at verify: crashed; not a candidate defect/,
    },
    "the verifier is killed by a signal": {
      workers: { verifier: worker({ exitCode: null, signal: "SIGKILL" }) },
      reason: /worker infrastructure failure at verify: crashed; not a candidate defect/,
    },
    "the reviewer times out": {
      workers: { reviewer: worker({ exitCode: null, signal: "SIGTERM", timedOut: true }) },
      reason: /worker infrastructure failure at review: timeout; not a candidate defect/,
    },
    "the reviewer changes files and then times out": {
      workers: {
        reviewer: worker(({ workspacePath }) => {
          writeFileSync(join(workspacePath, "note.txt"), "scribble\n");
          return { exitCode: null, signal: "SIGTERM", timedOut: true, limitMs: 90_000 };
        }),
      },
      reason: /read-only step review modified the workspace; timeout after 1m30s \(workers\.reviewer\.timeoutMs sets the limit\); its report is not a verdict on the commit/,
    },
  };
  for (const [name, { workers, reason }] of Object.entries(cases)) {
    await t.test(name, async () => {
      const { root, work } = fixture();
      commit(root, "add the feature", { "src/feature.txt": "hello\n" });
      const result = await reviewWith(root, work, workers);
      assert.equal(result.state.terminal.status, "CANCELLED");
      assert.match(result.state.terminal.reason, reason);
      assert.equal(result.state.pendingHuman, null);
      assert.equal(record(root, work, result.runId).terminal.status, "CANCELLED");
      assert.equal(existsSync(join(root, ".buildbeat", "worktrees", result.runId)), false);
    });
  }
});

test("a plain non-zero verify is a failure of the commit, not tool trouble", async () => {
  const { root, work } = fixture();
  commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  const result = await reviewWith(root, work, { verifier: worker({ exitCode: 1, stderr: "1 test failed" }) });
  assert.equal(result.state.terminal.status, "FAILED");
  assert.equal(result.state.terminal.reason, "verify failed (exit 1)");
});

test("after a timed-out review the same commit can be reviewed again", async () => {
  const { root, work } = fixture();
  commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  const first = await reviewWith(root, work, { verifier: worker({ exitCode: null, signal: "SIGTERM", timedOut: true }) });
  assert.equal(first.state.terminal.status, "CANCELLED");
  const second = await reviewWith(root, work);
  assert.notEqual(second.runId, first.runId);
  assert.equal(second.state.run.status, "WAITING_HUMAN");
  const row = statusRow(root, work);
  assert.equal(row.latest.id, second.runId);
  assert.equal(row.stage, "MERGE_DECISION");
});

test("formatMs renders human durations", () => {
  assert.equal(formatMs(0), "0s");
  assert.equal(formatMs(59_000), "59s");
  assert.equal(formatMs(61_000), "1m");
  assert.equal(formatMs(3_600_000), "1h");
  assert.equal(formatMs(3_900_000), "1h05m");
  assert.equal(formatMs(null), "?");
  // A limit is given back as it was configured, not rounded.
  assert.deepEqual([3_600_000, 5_400_000, 90_000, 1500, 300].map(formatLimit), ["1h", "1h30m", "1m30s", "1.5s", "0.3s"]);
});
