// A verifier may itself start several processes. Admit the command as one
// unit, across worktrees and projects, without changing its test selection.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { freemem, homedir, hostname, totalmem } from "node:os";
import { setTimeout as pause } from "node:timers/promises";

import { acquireLock, inspectLock, lockPathFor, releaseLock } from "../workspace/workspace-manager.js";

const GiB = 1024 ** 3;
const host = createHash("sha256").update(hostname()).digest("hex").slice(0, 16);
const maxSlots = 4;
const slotId = index => `verify-${host}-${index}`;
const waitLimit = 30 * 60 * 1000;

// Free pages alone do not include reclaimable cache. On macOS, even a
// large free percentage can coincide with a kernel pressure warning.
export function memorySample({
  platform = process.platform,
  total = totalmem(),
  constrained = process.constrainedMemory?.(),
  available = () => process.availableMemory?.(),
  command = (file, args) => execFileSync(file, args, { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }),
  meminfo = () => readFileSync("/proc/meminfo", "utf8"),
} = {}) {
  const size = constrained > 0 ? Math.min(total, constrained) : total;
  try {
    if (platform === "darwin") {
      const level = command("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]).trim();
      if (level === "2" || level === "4") return { size, pressure: true };
      if (level !== "1") return { size };
      const percent = /free percentage:\s*(\d+)%/i.exec(command("/usr/bin/memory_pressure", ["-Q"]));
      if (percent && Number(percent[1]) <= 100) return { size, free: size * Number(percent[1]) / 100 };
    } else if (platform === "linux") {
      const match = /^MemAvailable:\s*(\d+) kB$/m.exec(meminfo());
      const limit = constrained > 0 ? available() : undefined;
      if (match) return { size, free: Math.min(Number(match[1]) * 1024, limit ?? size) };
    } else {
      return { size, free: available() ?? freemem() };
    }
  } catch {
    // An unavailable probe must not prevent a project from running tests.
  }
  return { size };
}

export function capacity({ size, free, pressure }) {
  if (pressure) return 0;
  if (!Number.isFinite(free) || !Number.isFinite(size) || size <= 0) return 1;
  if (free < Math.min(2 * GiB, size / 8)) return 0;
  return Math.max(1, Math.min(maxSlots, Math.floor(size / (16 * GiB))));
}

// Use the same atomic claims and dead-owner recovery as repository locks.
// A shared home directory may be mounted on more than one host.
function claim(home, slots) {
  // Count existing owners even in slots above a newly reduced limit.
  // Contenders try the same first vacancy. After losing a race, recount
  // rather than taking a second slot based on a stale availability check.
  let used = 0;
  let id;
  for (let index = 0; index < maxSlots; index++) {
    const name = slotId(index);
    const path = lockPathFor(home, name);
    if (existsSync(path) && inspectLock(path).state !== "dead") {
      if (++used >= slots) return null;
    } else {
      id ??= name;
    }
  }
  try {
    acquireLock(home, id, { publishReady: true });
  } catch (error) {
    if (error.lock) return null;
    throw error;
  }
  let held = true;
  return () => {
    if (held) {
      releaseLock(home, id, { publishReady: true });
      held = false;
    }
  };
}

export async function verificationSlot({
  signal, say, home = homedir(), sample = memorySample, waitMs = waitLimit,
  intervalMs = 2000, scheduler = process.env.BUILDBEAT_VERIFY_SCHEDULER,
} = {}) {
  if (scheduler === "external") return { release() {} };
  const deadline = performance.now() + waitMs;
  let waiting;
  while (!signal?.aborted) {
    if (waiting && performance.now() >= deadline) {
      return { reason: `tests did not start: timed out waiting for ${waiting}` };
    }
    const slots = capacity(sample());
    if (slots) {
      try {
        const release = claim(home, slots);
        if (release) return { release };
      } catch (error) {
        return { reason: `tests did not start: cannot take a verification slot (${error.code ?? "I/O error"})` };
      }
    }
    const why = slots ? "another verification on this machine" : "memory pressure to ease";
    if (waiting !== why) say?.(`tests: waiting for ${why} (up to 30 minutes total)`);
    waiting = why;
    try {
      await pause(Math.min(intervalMs, deadline - performance.now()), undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  }
  return { reason: "stopped" };
}
