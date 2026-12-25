// Runs the reviewer and the tests next to each other. Each command leads a
// process group of its own, so stopping it (a finding that makes the tests
// moot, a timeout, a hang, Ctrl-C) also stops whatever it started.

import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";

import { watchIdle } from "./idle.js";

export const KILL_AFTER_MS = 3_000;
export const DRAIN_MS = 2_000;
// A longer timer would fire at once.
export const LONGEST_TIMER_MS = 2 ** 31 - 1;
const running = new Set();

export function signalGroup(child, signal) {
  try {
    if (process.platform === "win32") {
      child.kill(signal);
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    // already gone
  }
}

// Whether anything of the command's group is left.
export function groupAlive(child) {
  try {
    process.kill(process.platform === "win32" ? child.pid : -child.pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// Ends every command still running, for a process that is about to exit.
export function killAll() {
  for (const child of running) {
    signalGroup(child, "SIGKILL");
  }
  running.clear();
}

// Starts a command and returns { done, stop }. `done` never rejects: it says
// what happened. Output goes to `logPath`; `clean` rewrites it first. `keep`
// returns what it printed as `said` too, as it was. With `stallMs`, a command
// that hangs for that long is ended as "stalled".
export function start(command, args, { cwd, env, input = "", timeoutMs, stallMs = 0, logPath, clean = (text) => text, shell = false, keep = false }) {
  const log = openSync(logPath, "w");
  const startedAt = Date.now();
  let timer = null;
  let killer = null;
  let ended = null;
  let settled = false;
  let said = "";
  let idle = null;
  let hung = "";
  const child = spawn(command, args, {
    cwd,
    env,
    shell,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  const end = (why) => {
    if (ended || settled) {
      return;
    }
    ended = why;
    idle?.stop();
    signalGroup(child, "SIGTERM");
    killer = setTimeout(() => signalGroup(child, "SIGKILL"), KILL_AFTER_MS);
  };
  const done = new Promise((resolveDone) => {
    let error = null;
    let drain = null;
    const settle = (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(killer);
      clearTimeout(drain);
      idle?.stop();
      running.delete(child);
      // What it left running goes with it.
      signalGroup(child, "SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (hung) {
        writeSync(log, clean(`\n${hung}`));
      }
      closeSync(log);
      resolveDone({ code, signal, error, ended, ms: Date.now() - startedAt, logPath, said });
    };
    child.on("error", (problem) => {
      error = problem;
      settle(null, null);
    });
    // Something left running may still hold the output open.
    child.on("exit", (code, signal) => {
      drain = setTimeout(() => settle(code, signal), DRAIN_MS);
    });
    child.on("close", settle);
    // Whole lines, so `clean` never sees half of what it should remove.
    for (const stream of [child.stdout, child.stderr]) {
      let rest = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        idle?.printed();
        if (keep && stream === child.stdout) {
          said += chunk;
        }
        const at = (rest + chunk).lastIndexOf("\n") + 1;
        const text = rest + chunk;
        rest = text.slice(at);
        if (at > 0 && !settled) {
          writeSync(log, clean(text.slice(0, at)));
        }
      });
      stream.on("end", () => {
        if (rest && !settled) {
          writeSync(log, clean(rest));
        }
      });
    }
  });
  if (child.pid) {
    running.add(child);
    timer = setTimeout(() => end("timeout"), Math.min(timeoutMs, LONGEST_TIMER_MS));
    if (stallMs) {
      idle = watchIdle(child, stallMs, (lines) => {
        // It may have ended while the processes were being named.
        if (!ended && !settled && child.exitCode === null && child.signalCode === null) {
          hung = lines;
          end("stalled");
        }
      });
    }
    // A command that does not read its input closes the pipe early.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  }
  return { done, stop: () => end("stopped") };
}

// The end of a log, for telling why a command failed.
export function tail(logPath, lines) {
  try {
    return readFileSync(logPath, "utf8").trimEnd().split("\n").slice(-lines);
  } catch {
    return [];
  }
}
