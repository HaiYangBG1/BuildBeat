// Tells a command that hangs from one that is only quiet (#207). A test that
// waits for something that never comes used to hold the review until the time
// limit, and sessions killed the whole review after a few minutes instead.
//
// It hangs when, for `stallMs`, it prints nothing, no process of it is seen to
// start or end, and together they use next to no CPU. A script that waits in
// silence and only starts checks too short to be seen looks the same: neither
// ps nor its CPU time tells them apart. Where the processes
// cannot be seen (Windows, a `ps` without these options) nothing is called
// hanging, and only the time limit counts.

import { execFile } from "node:child_process";
import { basename } from "node:path";

const LOOK_EVERY_MS = 10_000;
// An idle runtime still wakes up now and then: 3 s of CPU in 5 minutes.
const IDLE_CPU_SHARE = 0.01;

function ps(args) {
  return new Promise((resolvePs) => {
    execFile("ps", args, { encoding: "utf8", timeout: LOOK_EVERY_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolvePs(error ? null : stdout));
  });
}

// CPU time as ps prints it: [[days-]hours:]minutes:seconds[.hundredths].
export function cpuMs(text) {
  const [clock, days = "0"] = text.split("-").reverse();
  return Math.round((clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86_400) * 1000);
}

// The processes of the command: its group, and whatever descends from it in
// a group of its own (test runners start browsers that way). Null when there
// is no telling.
export function commandProcesses(table, leader) {
  const rows = table.trim().split("\n").map((line) => line.trim().split(/\s+/));
  if (rows.some((row) => row.length !== 4)) {
    return null;
  }
  const found = new Map();
  for (let before = -1; before !== found.size; ) {
    before = found.size;
    for (const [pid, parent, group, time] of rows) {
      if (pid === String(leader) || group === String(leader) || found.has(parent)) {
        found.set(pid, { parent, cpu: cpuMs(time) });
      }
    }
  }
  // Those that wait for no other one, and who started them: a test file may
  // itself wait for something it started.
  const parents = new Set([...found.values()].map((one) => one.parent));
  const last = [...found.keys()].filter((pid) => !parents.has(pid));
  const waiting = new Set([...last.map((pid) => found.get(pid).parent).filter((pid) => found.has(pid)), ...last]);
  const cpu = [...found.values()].reduce((sum, one) => sum + one.cpu, 0);
  return found.size === 0 || Number.isNaN(cpu)
    ? null
    : { ids: [...found.keys()].sort().join(" "), cpu, waiting: [...waiting] };
}

// A process by its program and the scripts it was given. The rest of a command
// line may hold a password or a host, and this text is shown.
const SCRIPT = /^[^-=:@][^=:@]*\.(?:[cm]?[jt]sx?|py|rb|sh|php|pl|lua|exs)$/;
export function describe(row) {
  const [, pid, line] = row.match(/^\s*(\d+)\s+(.*)$/) ?? [];
  if (!pid) {
    return null;
  }
  const [program, ...args] = line.trim().split(/\s+/);
  return `${[basename(program), ...args.filter((arg) => SCRIPT.test(arg))].join(" ")} (pid ${pid})`;
}

// Watches `child`, which leads a process group. `onStall` gets the lines that
// say so, once. Returns { printed, stop }: the caller reports output with the
// one and ends the watch with the other.
export function watchIdle(child, stallMs, onStall) {
  const every = Math.min(LOOK_EVERY_MS, Math.max(100, stallMs / 5));
  let output = false;
  let over = process.platform === "win32";
  let mark = null;
  let idle = 0;
  let last = Date.now();
  let timer = null;
  const look = async () => {
    const table = await ps(["-Ao", "pid=,ppid=,pgid=,time="]);
    const seen = table === null ? null : commandProcesses(table, child.pid);
    if (over) {
      return;
    }
    const now = Date.now();
    // A machine that slept, or was too busy to look, has seen less than the
    // clock says.
    const passed = Math.min(now - last, 2 * every);
    last = now;
    if (output || !seen || !mark || seen.ids !== mark.ids || seen.cpu - mark.cpu > stallMs * IDLE_CPU_SHARE) {
      output = false;
      mark = seen;
      idle = 0;
    } else {
      idle += passed;
    }
    if (idle < stallMs) {
      timer = setTimeout(look, every);
      return;
    }
    const named = await ps(["-ww", "-o", "pid=,args=", "-p", seen.waiting.join(",")]);
    if (output && !over) {
      idle = 0;
      timer = setTimeout(look, every);
    } else if (!over) {
      const rows = new Map((named ?? "").split("\n").map((row) => [row.trim().split(/\s/)[0], describe(row)]));
      over = true;
      onStall(
        [
          `buildbeat: stopped, nothing was printed and no CPU used for ${stallMs / 1000}s. Still running then:`,
          ...seen.waiting.map((pid) => `  ${rows.get(pid) ?? `pid ${pid}`}`),
          "",
        ].join("\n"),
      );
    }
  };
  if (!over) {
    timer = setTimeout(look, 0);
  }
  return {
    printed: () => {
      output = true;
    },
    stop: () => {
      over = true;
      clearTimeout(timer);
    },
  };
}
