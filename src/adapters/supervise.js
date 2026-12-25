// Runs the command of one step for the shell adapter (shell.js) and sees
// that nothing of it outlives the step. The adapter waits synchronously, so
// buildbeat itself could only end its direct child at the time limit, and
// Ctrl-C ends buildbeat alone. This process keeps the time and notices when
// the command hangs or buildbeat is gone; either way it stops the command with
// everything it started. Output passes through here, so that what is being
// stopped can still write, and nothing left running can keep the adapter
// waiting.
//
// The command comes as JSON on stdin (its environment may hold secrets); how
// it ended goes to descriptor 3.

import { spawn } from "node:child_process";
import { readFileSync, writeSync } from "node:fs";

import { watchIdle } from "../review/idle.js";
import { DRAIN_MS, groupAlive, KILL_AFTER_MS, LONGEST_TIMER_MS, signalGroup } from "../review/process.js";

const PARENT_CHECK_MS = 500;
const GROUP_CHECK_MS = 50;

let child = null;
let ended = null; // how the command itself ended, and when
let endedAt = 0;
let closed = false; // whether its output has ended as well
let timedOut = false;
let stopping = false;
let idle = null;
let hung = null; // what was still running when it was stopped for hanging

function passOn(fd, bytes) {
  for (let at = 0; at < bytes.length; ) {
    try {
      at += writeSync(fd, bytes, at);
    } catch (error) {
      if (error.code !== "EAGAIN") {
        return; // buildbeat is gone, or has had enough
      }
    }
  }
}

function finish(outcome) {
  passOn(3, Buffer.from(JSON.stringify(outcome)));
  process.exit(0);
}

// Nothing of the command is left. Something that left its process group may
// still hold the output open; that is waited for only so long.
const gone = () => ended && !groupAlive(child) && (closed || Date.now() - endedAt >= DRAIN_MS);

// Calls `then` once nothing is left, or after `ms`.
function whenGone(ms, then) {
  const until = Date.now() + ms;
  const look = () => (gone() || Date.now() >= until ? then() : setTimeout(look, GROUP_CHECK_MS));
  look();
}

function stop() {
  if (stopping) {
    return;
  }
  stopping = true;
  idle?.stop();
  // Stopped before it was done: what it exits with now is no result.
  const outcome = { ...(ended ?? { code: null, signal: "SIGTERM" }), timedOut, stalled: hung !== null };
  signalGroup(child, "SIGTERM");
  whenGone(KILL_AFTER_MS, () => {
    signalGroup(child, "SIGKILL");
    whenGone(KILL_AFTER_MS, () => {
      // Last, so that it is found at the end of the log.
      if (hung) {
        passOn(2, Buffer.from(`\n${hung}`));
      }
      finish(outcome);
    });
  });
}

// Before the command starts, so that there is no moment in which a signal
// ends this process and leaves the command behind. Handlers run once the
// lines below are through, when there is a child to stop.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, stop);
}
const { command, args, env, limitMs, stallMs, parent } = JSON.parse(readFileSync(0, "utf8"));
try {
  child = spawn(command, args, { env, stdio: "pipe", detached: process.platform !== "win32" });
} catch (error) {
  finish({ error: error.message });
}
child.on("error", (error) => finish({ error: error.message }));
child.stdin.on("error", () => {});
child.stdin.end();
for (const [fd, stream] of [[1, child.stdout], [2, child.stderr]]) {
  stream.on("data", (bytes) => {
    idle?.printed();
    passOn(fd, bytes);
  });
}
// What the command left running gets a moment to finish, then goes too.
child.on("exit", (code, signal) => {
  ended = { code, signal };
  endedAt = Date.now();
  idle?.stop();
  setTimeout(stop, DRAIN_MS);
});
child.on("close", () => {
  closed = true;
  whenGone(DRAIN_MS, stop);
});
if (limitMs !== null) {
  setTimeout(() => {
    if (!ended) {
      timedOut = true;
      stop();
    }
  }, Math.min(limitMs, LONGEST_TIMER_MS));
}
if (stallMs && child.pid) {
  idle = watchIdle(child, stallMs, (lines) => {
    if (!ended && !stopping) {
      timedOut = true;
      hung = lines;
      stop();
    }
  });
}
setInterval(() => {
  if (process.ppid !== parent) {
    stop();
  }
}, PARENT_CHECK_MS);
