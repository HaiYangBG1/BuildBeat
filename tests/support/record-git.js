// A git first on the PATH that notes each call and runs the real one, to
// check how many Git processes a command starts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tempDir } from "./tmp.js";

export function recordGit() {
  const bin = realpathSync(tempDir("bb-record-git-"));
  const log = join(bin, "calls");
  const real = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git");
  writeFileSync(join(bin, "git"), '#!/bin/sh\necho "$*" >> "$GIT_CALLS"\nexec "$REAL_GIT" "$@"\n', { mode: 0o755 });
  return {
    env: { PATH: `${bin}${delimiter}${process.env.PATH}`, GIT_CALLS: log, REAL_GIT: real },
    // Runs fn and returns the calls made meanwhile.
    during(fn) {
      writeFileSync(log, "");
      fn();
      const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
      assert.ok(calls.length > 0, "no Git call was recorded");
      return calls;
    },
  };
}
