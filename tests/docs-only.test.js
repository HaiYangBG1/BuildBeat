// CI leaves out the macOS job for a pull request that changes only release
// notes, docs pages and delivery records. A wrong "true" would merge code
// nobody ran on macOS, so everything in doubt has to say false or fail.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./support/tmp.js";

const SCRIPT = fileURLToPath(new URL("../.github/scripts/docs-only.sh", import.meta.url));

function repo() {
  const root = tempDir("buildbeat-docs-only-");
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (file, text = "text\n") => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "change");
    return git("rev-parse", "HEAD");
  };
  const run = (...args) => spawnSync("bash", [SCRIPT, ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q");
  write("src/moved.md", "a page that moves\n");
  const base = commit();
  return { root, git, write, commit, run, base };
}

// What the script says about a change to these files alone.
function verdict({ git, write, commit, run, base }, ...files) {
  git("reset", "-q", "--hard", base);
  for (const file of files) write(file);
  const result = run(base, commit());
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("release notes, docs pages and delivery records are documentation", () => {
  const work = repo();
  assert.equal(verdict(work, "CHANGELOG.md", "CHANGELOG-v1.md", "docs/RELEASING.md", "docs/guide/01-quickstart.md"), "true");
  assert.equal(verdict(work, "delivery/work/WORK-A/result.md", "delivery/work/WORK-A/runs/1/run-record.json", "delivery/work/WORK-A/events.jsonl"), "true");
  assert.equal(verdict(work, "docs/一页 $(touch x)\nsrc.md"), "true");
});

test("any other file runs everything, whatever else changed", () => {
  const work = repo();
  for (const file of [
    "README.md", "SKILL.md", "src/a.js", "templates/work.md", "example/docs/a.md",
    "delivery/envelope/prompt.md", "delivery/run-config.yaml", "delivery/work/WORK-A/check.sh",
    ".github/workflows/ci.yml", "docs/a.js", "docs/a.md.sh", "CHANGELOG/a.md", "CHANGELOG-x/docs/a.md",
    "x\ndocs/a.md",
  ]) {
    assert.equal(verdict(work, "CHANGELOG.md", file), "false", file);
    assert.equal(verdict(work, file, "docs/z.md"), "false", file);
  }
});

test("a file moved into docs/ counts with its old name too", () => {
  const { root, write, commit, run, base } = repo();
  write("docs/a.md");
  renameSync(path.join(root, "src/moved.md"), path.join(root, "docs/moved.md"));
  assert.equal(run(base, commit()).stdout.trim(), "false");
});

test("a removed file counts", () => {
  const { root, commit, run, base } = repo();
  rmSync(path.join(root, "src/moved.md"));
  assert.equal(run(base, commit()).stdout.trim(), "false");
});

test("no changed file is not documentation only", () => {
  const { commit, run, base } = repo();
  assert.equal(run(base, commit()).stdout.trim(), "false");
});

test("a comparison Git cannot make is an error and says nothing", () => {
  const { run, base } = repo();
  for (const args of [[base, "0".repeat(40)], [base], []]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
  }
});
