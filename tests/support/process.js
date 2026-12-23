// Watching the processes a test starts, or has something else start.

import { setTimeout as pause } from "node:timers/promises";

export function gone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

// Whether `check` came true within `ms`: long, for a busy machine.
export async function until(check, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(50)) {
    if (check()) {
      return true;
    }
  }
  return false;
}
