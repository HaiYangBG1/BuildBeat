// Workspace manager: every Run works in
// an isolated git worktree; the candidate is whatever git reads back, never
// what a worker claims. Locks are mkdir-atomic and record their owner, so a
// lock whose owner process is provably gone can be reclaimed. Run branches
// are never deleted here — the pinned candidate must stay reachable for
// evidence.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";

export class WorkspaceError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "WorkspaceError";
    Object.assign(this, details);
  }
}

function git(cwd, args) {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    // Preserve porcelain's fixed-width leading status columns. Trimming the
    // first leading space turns " M file" into "M file" and makes the
    // downstream slice(3) drop the first path character.
    }).trimEnd();
  } catch (error) {
    const stderr = error.stderr ? String(error.stderr).trim() : error.message;
    throw new WorkspaceError(`git ${args.join(" ")} failed: ${stderr}`);
  }
}

// Lock ownership. A driver killed by SIGKILL, a host-tool timeout or a
// reboot never reaches its finally block, so its locks outlive it. Real
// incident: a killed driver left active-run.lock and <RUN>.lock behind;
// resume answered "another run is active" and stop "already locked", and the
// only way out was deleting runtime directories by hand.
const OWNER_FILE = "owner.json";
const CLAIM_SLOTS = 16;

// A checkout's own locks (one per run) live in the checkout, beside its run
// ledgers. Locks for the whole repository (one review at a time, writes to
// the shared .git) live in the git directory every worktree of the
// repository shares (WORK-WORKTREE-LOCK): kept per checkout, several
// worktrees of one repository reviewed at once and overloaded the machine.
// Outside a git repository there is only the checkout.
const repositoryLockDirs = new Map();

function repositoryLockDir(repoRoot) {
  if (!repositoryLockDirs.has(repoRoot)) {
    let dir;
    try {
      const common = execFileSync("git", ["-C", repoRoot, "rev-parse", "--git-common-dir"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      // One spelling for every worktree: /var and /private/var are one place.
      dir = join(realpathSync(resolve(repoRoot, common)), "buildbeat", "locks");
    } catch {
      dir = join(repoRoot, ".buildbeat", "runtime", "locks");
    }
    repositoryLockDirs.set(repoRoot, dir);
  }
  return repositoryLockDirs.get(repoRoot);
}

export function lockPathFor(repoRoot, id, { repository = false } = {}) {
  const dir = repository ? repositoryLockDir(repoRoot) : join(repoRoot, ".buildbeat", "runtime", "locks");
  return join(dir, `${id}.lock`);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error.code === "EPERM";
  }
}

function readOwner(lockPath) {
  try {
    const owner = JSON.parse(readFileSync(join(lockPath, OWNER_FILE), "utf8"));
    if (owner && Number.isInteger(owner.pid) && owner.pid > 0 && typeof owner.host === "string") {
      return owner;
    }
  } catch {
    // missing or unreadable: no owner record
  }
  return null;
}

function sameOwner(a, b) {
  return a.pid === b.pid && a.host === b.host && a.acquiredAt === b.acquiredAt;
}

export function describeLockOwner(owner) {
  return `pid ${owner.pid} on ${owner.host}, acquired ${owner.acquiredAt}${owner.command ? `, command ${owner.command}` : ""}`;
}

// alive | dead | foreign-host | unknown. Only "dead" is ever reclaimed: a
// foreign host cannot be probed, and a lock with no owner record may belong
// to an older buildbeat that is still running.
export function inspectLock(lockPath, { host = hostname(), isAlive = pidAlive } = {}) {
  const owner = readOwner(lockPath);
  if (!owner) {
    return { state: "unknown", owner: null };
  }
  if (owner.host !== host) {
    return { state: "foreign-host", owner };
  }
  return { state: isAlive(owner.pid) ? "alive" : "dead", owner };
}

// Whether the process that runs a run is known to be gone: killed, or the
// host was shut down. Such a run stays RUNNING until the next review of its
// work ends it.
export function runnerGone(repoRoot, runId) {
  return inspectLock(lockPathFor(repoRoot, runId)).state === "dead";
}

function ownerRecord() {
  return {
    pid: process.pid,
    host: hostname(),
    acquiredAt: new Date().toISOString(),
    command: process.argv[2] ?? null,
  };
}

// Readers never see a half-written owner: write aside, then rename over.
function writeOwner(lockPath) {
  const temp = join(lockPath, `.${OWNER_FILE}.${process.pid}-${randomBytes(4).toString("hex")}`);
  writeFileSync(temp, `${JSON.stringify(ownerRecord())}\n`);
  renameSync(temp, join(lockPath, OWNER_FILE));
}

function takeLock(lockPath) {
  mkdirSync(lockPath);
  try {
    writeOwner(lockPath);
  } catch (error) {
    rmSync(lockPath, { recursive: true, force: true });
    throw error;
  }
}

function ownerGeneration(owner) {
  return createHash("sha256").update(`${owner.pid}|${owner.host}|${owner.acquiredAt}`).digest("hex").slice(0, 16);
}

// A claim is abandoned only when its claimer is provably gone (this host,
// pid no longer exists). Never by age: a claimer paused by the scheduler or
// SIGSTOP is still alive and may still finish (review of the second version).
function claimAbandoned(claimPath, isAlive) {
  try {
    const claimer = JSON.parse(readFileSync(claimPath, "utf8"));
    return claimer.host === hostname() && !isAlive(claimer.pid);
  } catch {
    return false;
  }
}

// Creates the claim with its content already in place: the claimer is
// written aside and hard-linked to the claim name, and link() fails if the
// name exists. There is no instant in which a claim exists but is empty.
function createClaim(lockPath, claimPath) {
  const temp = join(lockPath, `.claim.${process.pid}-${randomBytes(4).toString("hex")}`);
  writeFileSync(temp, JSON.stringify({ pid: process.pid, host: hostname() }));
  try {
    linkSync(temp, claimPath);
  } finally {
    unlinkSync(temp);
  }
}

// Wins the right to take over a lock whose owner was judged dead, or
// returns false. The lock directory never disappears during a takeover, so
// a plain acquire always sees it held and cannot slip in between (the
// review of the first version found exactly that window: renaming the lock
// aside let a third process take a fresh one). Reclaimers race on a claim
// file created by link() and named after the dead owner's generation:
// exactly one wins per generation. A winner that died before finishing
// leaves its claim behind; the next slot is tried once that claimer is
// provably gone. After winning, the owner record is re-read: if it is no
// longer the dead owner, nothing is taken over.
export function reclaimStaleLock(lockPath, expectedOwner, { isAlive = pidAlive } = {}) {
  const generation = ownerGeneration(expectedOwner);
  for (let slot = 1; slot <= CLAIM_SLOTS; slot += 1) {
    const claimPath = join(lockPath, `claim-${generation}-${slot}`);
    try {
      createClaim(lockPath, claimPath);
    } catch (error) {
      if (error.code === "ENOENT") {
        return false;
      }
      if (error.code !== "EEXIST") {
        throw error;
      }
      if (claimAbandoned(claimPath, isAlive)) {
        continue;
      }
      return false;
    }
    const current = readOwner(lockPath);
    return Boolean(current && sameOwner(current, expectedOwner));
  }
  return false;
}

function heldError(id, seen, where) {
  let detail;
  if (seen.state === "alive") {
    detail = `held by ${describeLockOwner(seen.owner)}; that process is still running: wait for it, or end it once you are sure it is stuck`;
  } else if (seen.state === "dead") {
    detail = `held by ${describeLockOwner(seen.owner)}, whose process is gone; another process is taking it over right now: retry in a moment`;
  } else if (seen.state === "foreign-host") {
    detail = `held by ${describeLockOwner(seen.owner)}, another host; release it there`;
  } else {
    detail = `no owner record in ${where} (a lock from an older buildbeat, or a crash while taking it); check that no buildbeat process is still running, then remove that directory`;
  }
  return new WorkspaceError(`run ${id} is already locked: ${detail}`, { lock: { id, ...seen, detail } });
}

// Host slots can stall unrelated projects if a driver dies between mkdir
// and writeOwner. Publish the already populated directory in one rename.
// A held slot is never empty, including while it is being released.
function publishLock(path) {
  const pending = path + ".pending-" + randomBytes(12).toString("hex");
  takeLock(pending);
  try {
    renameSync(pending, path);
  } catch (error) {
    rmSync(pending, { recursive: true, force: true });
    if (error.code === "ENOTEMPTY" || (error.code === "EPERM" && existsSync(path))) error.code = "EEXIST";
    throw error;
  }
}

export function acquireLock(repoRoot, runId, { repository = false, publishReady = false } = {}) {
  const lockPath = lockPathFor(repoRoot, runId, { repository });
  mkdirSync(dirname(lockPath), { recursive: true });
  try {
    if (publishReady) publishLock(lockPath);
    else takeLock(lockPath);
    return lockPath;
  } catch (error) {
    if (error.code !== "EEXIST") {
      throw error;
    }
  }
  const seen = inspectLock(lockPath);
  if (seen.state !== "dead" || !reclaimStaleLock(lockPath, seen.owner)) {
    const where = repository ? lockPath : `.buildbeat/runtime/locks/${runId}.lock`;
    throw heldError(runId, seen.state === "dead" ? inspectLock(lockPath) : seen, where);
  }
  writeOwner(lockPath);
  process.stderr.write(`reclaimed stale lock ${runId} (owner ${describeLockOwner(seen.owner)} is gone)\n`);
  return lockPath;
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Writes to the repository's shared git state (worktree add/remove, branch
// create/delete, .git/config) are serialised across all its worktrees: with parallel runs two drivers
// could otherwise race on .git/config.lock or index.lock. Held for
// milliseconds, so a busy lock is waited for (bounded), not reported.
export function withRepoGitLock(repoRoot, fn, { waitMs = 10_000 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      acquireLock(repoRoot, "@repo-git", { repository: true });
      break;
    } catch (error) {
      if (!error.lock || Date.now() >= deadline) {
        throw error;
      }
      pause(100);
    }
  }
  try {
    return fn();
  } finally {
    releaseLock(repoRoot, "@repo-git", { repository: true });
  }
}

export function releaseLock(repoRoot, runId, { repository = false, publishReady = false } = {}) {
  const path = lockPathFor(repoRoot, runId, { repository });
  const retired = publishReady ? path + ".done-" + randomBytes(12).toString("hex") : path;
  if (publishReady) renameSync(path, retired);
  rmSync(retired, { recursive: true, force: true });
}

// Protected Actions (B WP4.4): the reliable form of "workers must not
// push" is capability removal, not a prompt. Worktree-scoped pushurl
// overrides make any push from inside the workspace fail while the main
// checkout keeps its remotes untouched.
function blockPushes(repoRoot, worktreePath) {
  const remotes = git(repoRoot, ["remote"]).split("\n").filter(Boolean);
  if (remotes.length > 0) {
    git(repoRoot, ["config", "extensions.worktreeConfig", "true"]);
    for (const remote of remotes) {
      git(worktreePath, [
        "config",
        "--worktree",
        `remote.${remote}.pushurl`,
        "protected://push-blocked-by-buildbeat",
      ]);
    }
  }
  return remotes;
}

// `at` checks the workspace out at an existing commit instead of at base (a
// run that reviews one commit): the commit must come after base, so that
// base..commit is the change under review.
export function createWorkspace({ repoRoot, runId, base, branch, protectPush = true, at = null }) {
  const resolvedBase = git(repoRoot, ["rev-parse", "--verify", `${base}^{commit}`]);
  let start = resolvedBase;
  if (at !== null) {
    start = git(repoRoot, ["rev-parse", "--verify", `${at}^{commit}`]);
    if (start === resolvedBase) {
      throw new WorkspaceError(`nothing to review: ${start.slice(0, 7)} is the base itself`);
    }
    try {
      git(repoRoot, ["merge-base", "--is-ancestor", resolvedBase, start]);
    } catch {
      throw new WorkspaceError(
        `commit ${start.slice(0, 7)} does not come after base ${resolvedBase.slice(0, 7)}`,
      );
    }
  }
  const worktreePath = join(repoRoot, ".buildbeat", "worktrees", runId);
  if (existsSync(worktreePath)) {
    throw new WorkspaceError(`worktree already exists: ${worktreePath}`);
  }
  const branchName = branch ?? `run/${runId}`;
  const branches = git(repoRoot, ["branch", "--list", branchName]);
  if (branches !== "") {
    throw new WorkspaceError(`branch already exists: ${branchName}`);
  }
  git(repoRoot, ["worktree", "add", "-b", branchName, worktreePath, start]);

  const protectedRemotes = protectPush ? blockPushes(repoRoot, worktreePath) : [];
  return {
    workspaceId: runId,
    repoRoot,
    worktreePath,
    branch: branchName,
    base: resolvedBase,
    protectedRemotes,
  };
}

export function readback(worktreePath) {
  const head = git(worktreePath, ["rev-parse", "HEAD"]);
  // --untracked-files=normal: a user's status.showUntrackedFiles=no would
  // otherwise hide new files and call a changed tree clean.
  const status = git(worktreePath, ["status", "--porcelain", "--untracked-files=normal"]);
  return { head, dirty: status !== "" };
}

// Paths changed relative to base: committed diff plus anything dirty in the
// tree. A move counts on both sides (--no-renames): its old path is deleted,
// so moving a file in from outside allowedPaths is out of scope
// (WORK-SCOPE-RENAMES). --no-renames on the command line wins over
// diff.renames and status.renames.
export function listChangedPaths(worktreePath, base) {
  // -z: paths come back as they are. Without it git quotes and escapes
  // names, which defeats the allowedPaths prefix check (real incident: a
  // Chinese board filename was reported as out of scope; quotes, tabs and
  // " -> " in a name are quoted even with core.quotepath=off). Colour and
  // external diff tools do not touch --name-only or --porcelain, so they are
  // not pinned.
  const committed = git(worktreePath, ["diff", "--name-only", "--no-renames", "-z", `${base}..HEAD`])
    .split("\0")
    .filter(Boolean);
  // --untracked-files=all lists each new file, whatever
  // status.showUntrackedFiles says; a new directory is not one opaque entry.
  const dirty = git(worktreePath, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"])
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3));
  return [...new Set([...committed, ...dirty])];
}

// A second checkout of the commit a run reviews, on no branch: the reviewer
// reads there while verify writes in the first one.
const reviewCheckoutPath = (repoRoot, runId) => join(repoRoot, ".buildbeat", "worktrees", `${runId}-review`);

export function createReviewCheckout({ repoRoot, runId, commit }) {
  const path = reviewCheckoutPath(repoRoot, runId);
  // git refuses a path that is taken; what is there is not this run's.
  git(repoRoot, ["worktree", "add", "--detach", path, commit]);
  try {
    blockPushes(repoRoot, path);
  } catch (error) {
    discardReviewCheckout({ repoRoot, runId });
    throw error;
  }
  return path;
}

export function discardReviewCheckout({ repoRoot, runId }) {
  const path = reviewCheckoutPath(repoRoot, runId);
  if (existsSync(path)) {
    git(repoRoot, ["worktree", "remove", "--force", path]);
  }
}

// Undoes createWorkspace for a run that never started (nothing was written
// to its ledger): the worktree and its branch both go, so the same run id
// can be created again.
export function discardWorkspace(workspace) {
  git(workspace.repoRoot, ["worktree", "remove", "--force", workspace.worktreePath]);
  git(workspace.repoRoot, ["branch", "-D", workspace.branch]);
}
