// What a self review looks at (WORK-SELF-REVIEW): everything the branch adds
// to the mainline, committed or not. The working tree is captured as a commit
// object through a temporary index, so the author's files, index and branch
// stay as they are. Nothing points at that object; Git drops it in time.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { mainlineOf } from "../runtime/work-start.js";

// A file that was never committed is left out when it looks like a secret
// (the change is sent to an AI tool) or is too big to be source.
const SECRET_NAME = /^(\.env(\..+)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519).*|credentials(\.(json|ya?ml|ini|csv|txt))?|.+\.(pem|key|p12|pfx|jks|keystore))$/i;
const SECRET_EXAMPLE = /\.(example|sample|template|dist|pub)$/i;
const MAX_NEW_FILE = 2 * 1024 * 1024;

// Lock files and bundles: not worth a reviewer's time beside other files.
const GENERATED = [
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|go\.sum|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock)$/,
  /\.min\.(js|css)$/,
  /\.map$/,
];
// BuildBeat's own records never are.
const RECORDS = /^delivery\/work\//;
// Shown last when a change is too big to show whole.
const SECONDARY = /(^|\/)(tests?|__tests__|spec|fixtures|e2e|docs)\/|\.(test|spec)\.[a-z]+$|_test\.[a-z]+$|\.(md|mdx|txt|snap)$/i;
const MAX_FILE_DIFF = 60 * 1024;
const MAX_DIFF = 200 * 1024;

function git(repoRoot, args, { env = {}, input } = {}) {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    maxBuffer: 512 * 1024 * 1024,
  });
}

function ask(repoRoot, args) {
  try {
    return git(repoRoot, args).trim();
  } catch {
    return null;
  }
}

const list = (text) => text.split("\0").filter(Boolean);

function whyLeftOut(repoRoot, path) {
  const name = basename(path);
  if (SECRET_NAME.test(name) && !SECRET_EXAMPLE.test(name)) {
    return "may hold a secret";
  }
  try {
    return statSync(join(repoRoot, path)).size > MAX_NEW_FILE ? "over 2 MB" : null;
  } catch {
    return "cannot be read";
  }
}

// The working tree as a commit on top of HEAD; HEAD itself when it is clean.
export function captureWorkingTree(repoRoot) {
  const head = git(repoRoot, ["rev-parse", "HEAD"]).trim();
  const differ = (...more) => list(git(repoRoot, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", ...more, "HEAD"]));
  // A directory entry is a repository of its own, not this change.
  const untracked = list(git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]))
    .filter((path) => !path.endsWith("/") && !path.startsWith(".buildbeat/"));
  // New files, staged or not: once committed, a file is in everyone's copy.
  const staged = differ("--diff-filter=A");
  const leftOut = [...untracked, ...staged].map((path) => ({ path, why: whyLeftOut(repoRoot, path) })).filter((item) => item.why);
  const isLeftOut = (path) => leftOut.some((item) => item.path === path);
  const added = untracked.filter((path) => !isLeftOut(path));
  const uncommitted = [...differ().filter((path) => !isLeftOut(path)), ...added];
  const treeOf = (commit) => git(repoRoot, ["rev-parse", `${commit}^{tree}`]).trim();
  if (uncommitted.length === 0) {
    return { head, commit: head, tree: treeOf(head), uncommitted, leftOut };
  }
  const dir = mkdtempSync(join(tmpdir(), "buildbeat-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index"), GIT_LITERAL_PATHSPECS: "1" };
    const index = resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-path", "index"]).trim());
    if (existsSync(index)) {
      copyFileSync(index, env.GIT_INDEX_FILE);
      // With its time: Git reads again the files written in the same second
      // as the index, and a younger copy would hide a change made in it.
      const { atime, mtime } = statSync(index);
      utimesSync(env.GIT_INDEX_FILE, atime, mtime);
    }
    git(repoRoot, ["add", "--update"], { env });
    const unstage = staged.filter(isLeftOut);
    if (unstage.length > 0) {
      git(repoRoot, ["update-index", "--force-remove", "-z", "--stdin"], { env, input: unstage.join("\0") });
    }
    if (added.length > 0) {
      git(repoRoot, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: added.join("\0") });
    }
    const tree = git(repoRoot, ["write-tree"], { env }).trim();
    const commit = tree === treeOf(head)
      ? head
      : git(repoRoot, [
          "-c", "user.name=buildbeat", "-c", "user.email=buildbeat@localhost",
          "commit-tree", tree, "-p", head, "-m", "the working tree under self review",
        ]).trim();
    return { head, commit, tree, uncommitted, leftOut };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Git hands these to a hook, and they win over -C: a command meant for a
// temporary checkout would then overwrite the author's files.
const REPOSITORY_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"];

// The checkout a path lies in, and the branch it is on (null: none). From
// here on the path alone says which repository is meant, for every command.
export function locate(repo) {
  for (const name of REPOSITORY_ENV) {
    delete process.env[name];
  }
  const repoRoot = ask(resolve(repo), ["rev-parse", "--show-toplevel"]);
  if (!repoRoot) {
    throw new Error("not inside a Git checkout; name one with --repo <path>");
  }
  return { repoRoot, branch: ask(repoRoot, ["symbolic-ref", "--short", "--quiet", "HEAD"]) };
}

// The commit a branch left the mainline at, or null.
export function mainlineBase(repoRoot) {
  const mainline = mainlineOf(repoRoot);
  return mainline ? ask(repoRoot, ["merge-base", mainline.ref, "HEAD"]) : null;
}

// The change under review, or an error that says what to do about it.
export function captureChange({ repoRoot, branch }, { base: named = null, name = named } = {}) {
  if (ask(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]) === null) {
    throw new Error("this repository has no commit yet");
  }
  const conflicts = new Set(list(git(repoRoot, ["diff", "--name-only", "--diff-filter=U", "-z"])));
  if (conflicts.size > 0) {
    throw new Error(`${conflicts.size} file(s) still have merge conflicts; resolve them first`);
  }
  if (named && (named.startsWith("-") || ask(repoRoot, ["rev-parse", "--verify", "--quiet", `${named}^{commit}`]) === null)) {
    throw new Error(`--base ${named} does not name a commit`);
  }
  const mainline = named ? { ref: named, name } : mainlineOf(repoRoot);
  if (!mainline) {
    throw new Error("cannot tell which branch this one started from; name it with --base <ref>");
  }
  const base = ask(repoRoot, ["merge-base", mainline.ref, "HEAD"]);
  if (!base) {
    throw new Error(`${mainline.name} and this branch have no commit in common; name the start with --base <ref>`);
  }
  return {
    repoRoot,
    branch,
    base,
    baseName: mainline.name,
    ...captureWorkingTree(repoRoot),
  };
}

// What was reviewed last, moved to where the branch starts now: what the
// mainline brought in between is not this branch's doing. A conflict stays in
// the text, so resolving it shows as the change it is. Git before 2.40 cannot
// do this, and the mainline's part of a shared file is shown along then.
export function carriedOver(repoRoot, { commit, base }, now) {
  if (base === now) {
    return commit;
  }
  const firstLine = (out) => out.split("\n")[0];
  try {
    return firstLine(git(repoRoot, ["merge-tree", "--write-tree", `--merge-base=${base}`, now, commit]));
  } catch (error) {
    return error.status === 1 && error.stdout ? firstLine(String(error.stdout)) : commit;
  }
}

// The difference between two commits as a reviewer should read it: every
// changed file by name, and the text of those worth reading, within a size
// one prompt can hold. `alone`: lock files and bundles are worth reading when
// nothing else changed.
export function readableDiff(repoRoot, from, to, { only = null, alone = false } = {}) {
  const args = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", from, to];
  const fields = git(repoRoot, ["diff", "--numstat", "-z", ...args]).split("\0");
  const files = [];
  for (let index = 0; index < fields.length; index += 1) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[index]);
    if (!match) {
      continue;
    }
    // A rename lists its two paths as the next two fields.
    const renamed = match[3] === "";
    const path = renamed ? fields[index + 2] : match[3];
    files.push({
      path,
      from: renamed ? fields[index + 1] : null,
      added: Number(match[1]) || 0,
      removed: Number(match[2]) || 0,
      binary: match[1] === "-",
    });
    index += renamed ? 2 : 0;
  }
  // No line inside a hunk starts with "diff --git": content lines carry a
  // leading space, plus, minus or backslash.
  const text = git(repoRoot, ["-c", "core.quotePath=false", "diff", "--src-prefix=a/", "--dst-prefix=b/", ...args]);
  const parts = [];
  for (const part of text.split(/^(?=diff --git )/m).filter(Boolean)) {
    // A file that became a link, or a link that became a file, takes two.
    const header = part.slice(0, part.indexOf("\n") + 1);
    if (parts.at(-1)?.startsWith(header)) {
      parts.push(parts.pop() + part);
    } else {
      parts.push(part);
    }
  }
  if (parts.length !== files.length) {
    throw new Error("git listed a different number of files than it showed");
  }
  let shown = files
    .map((file, index) => ({ ...file, index, text: parts[index], generated: GENERATED.some((pattern) => pattern.test(file.path)) }))
    .filter((file) => !only || only.has(file.path) || only.has(file.from));
  const onlyGenerated = alone && shown.length > 0 && shown.every((file) => file.generated || RECORDS.test(file.path));
  shown = shown
    .map(({ generated, ...file }) => ({
      ...file,
      why: RECORDS.test(file.path) || (generated && !onlyGenerated)
        ? "generated or records"
        : file.binary
          ? "binary"
          : Buffer.byteLength(file.text) > MAX_FILE_DIFF
            ? "too long to show"
            : null,
    }));
  let room = MAX_DIFF;
  const important = [...shown].sort((a, b) => SECONDARY.test(a.path) - SECONDARY.test(b.path) || a.index - b.index);
  for (const file of important) {
    if (file.why) {
      continue;
    }
    const size = Buffer.byteLength(file.text);
    if (size > room) {
      file.why = "too long to show";
    } else {
      room -= size;
    }
  }
  shown = shown.map(({ index, ...file }) => file);
  return {
    files: shown,
    onlyGenerated,
    reviewable: shown.filter((file) => file.why !== "generated or records"),
    added: shown.reduce((sum, file) => sum + file.added, 0),
    removed: shown.reduce((sum, file) => sum + file.removed, 0),
  };
}

// The subjects of the branch's own commits: what the author said they did.
export function commitSubjects(repoRoot, base, head) {
  return git(repoRoot, ["-c", "log.showSignature=false", "log", "--no-merges", "--format=%s", "-n", "30", `${base}..${head}`])
    .split("\n")
    .filter(Boolean);
}
