// What a self review holds while it runs: checkouts, locks and commands. All
// of it is let go of in one place, whether the review ends, fails or is
// interrupted.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";

import { acquireLock, releaseLock, withRepoGitLock } from "../workspace/workspace-manager.js";
import { killAll } from "./process.js";

export const git = (repoRoot, args) =>
  execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

export function gitOr(repoRoot, args, otherwise) {
  try {
    return git(repoRoot, args);
  } catch {
    return otherwise;
  }
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
// Git keeps this with each checkout made here. Only a checkout that has it is
// ever deleted: a name could be somebody else's.
const OURS = "in use by buildbeat review";

export function openSession(repoRoot, { say }) {
  const checkouts = new Set();
  const locks = new Map();
  const homes = { inside: join(repoRoot, ".buildbeat", "worktrees"), outside: realpathSync(tmpdir()) };

  // The lock every worktree of the repository shares is held only to register
  // a checkout and to strike it off. Writing or deleting the files of a large
  // project takes far longer than another review would wait for it.
  const strikeOff = (path) => withRepoGitLock(repoRoot, () => gitOr(repoRoot, ["worktree", "remove", "--force", "--force", path], ""));
  const drop = (path) => {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
    strikeOff(path);
  };
  const unlock = (id) => {
    if (locks.has(id)) {
      releaseLock(repoRoot, id, locks.get(id));
      locks.delete(id);
    }
  };
  const close = () => {
    for (const signal of SIGNALS) {
      process.removeListener(signal, onSignal);
    }
    killAll();
    for (const path of checkouts) {
      try {
        drop(path);
      } catch (error) {
        say(`warning: a checkout could not be removed (${relative(repoRoot, path)}: ${error.message})`);
      }
    }
    checkouts.clear();
    for (const id of [...locks.keys()]) {
      unlock(id);
    }
  };
  function onSignal(signal) {
    close();
    process.exit(signal === "SIGINT" ? 130 : 143);
  }
  for (const signal of SIGNALS) {
    process.on(signal, onSignal);
  }

  return {
    close,
    unlock,
    // Throws what acquireLock throws when somebody else holds it.
    lock(id, options = {}) {
      acquireLock(repoRoot, id, options);
      locks.set(id, options);
    },
    // A checkout of one commit, on no branch and without the project's hooks.
    // Inside the project a command finds what is installed there; outside it,
    // tests that run in the author's directory do not pick up a second copy.
    checkout(commit, where) {
      mkdirSync(homes[where], { recursive: true });
      const path = mkdtempSync(join(homes[where], `buildbeat-self-${process.pid}-`));
      checkouts.add(path);
      withRepoGitLock(repoRoot, () => {
        git(repoRoot, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--quiet", "--no-checkout", "--detach", path, commit]);
        git(repoRoot, ["worktree", "lock", "--reason", OURS, path]);
      });
      // The one command here that overwrites files names its place itself.
      git(path, ["--git-dir=.git", "--work-tree=.", "reset", "--quiet", "--hard"]);
      return path;
    },
    // Checkouts left by a self review whose process was killed. Git deletes
    // these itself: it looks first whether the place still holds the checkout.
    removeAbandoned() {
      for (const entry of gitOr(repoRoot, ["worktree", "list", "--porcelain"], "").split("\n\n")) {
        const [first, ...facts] = entry.split("\n");
        const path = first.slice("worktree ".length);
        const pid = Number(/^buildbeat-self-(\d+)-[A-Za-z0-9]{6}$/.exec(basename(path))?.[1]);
        if (!pid || pid === process.pid || !facts.includes(`locked ${OURS}`)) {
          continue;
        }
        try {
          process.kill(pid, 0);
        } catch (error) {
          if (error.code === "ESRCH") {
            strikeOff(path);
          }
        }
      }
    },
  };
}
