// A repository with a branch to review and stand-ins for the AI tools. The
// stand-in answers what the test queued and keeps what it was given.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { CLI, commit, emptyRepo, git, write } from "./review.js";
import { tempDir } from "./tmp.js";

// Reads the next entry of $HOME/plan.json: { answer, delay, exit, print, say, touch }.
const TOOL = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.HOME;
const n = fs.readdirSync(home).filter((name) => name.startsWith("call-")).length;
const args = process.argv.slice(2);
const prompt = process.env.BUILDBEAT_PROMPT ? fs.readFileSync(process.env.BUILDBEAT_PROMPT, "utf8") : fs.readFileSync(0, "utf8");
const list = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.name === ".git" ? [] : entry.isDirectory() ? list(path.join(dir, entry.name)) : [path.relative(process.cwd(), path.join(dir, entry.name))]);
fs.writeFileSync(path.join(home, "call-" + n + ".json"), JSON.stringify({ tool: path.basename(process.argv[1]), args, prompt, pid: process.pid, cwd: process.cwd(), files: list(process.cwd()), input: process.env.BUILDBEAT_INPUT, developerDir: process.env.DEVELOPER_DIR ?? null }));
const step = JSON.parse(fs.readFileSync(path.join(home, "plan.json"), "utf8"))[n] ?? {};
const answer = step.answer ?? { previous: [], must_fix: [], minor: [] };
setTimeout(() => {
  if (step.touch) fs.writeFileSync(step.touch, "written by the reviewer");
  if (step.say) console.error(step.say);
  if (step.exit) process.exit(step.exit);
  if (step.print) return console.log(JSON.stringify(answer));
  if (path.basename(process.argv[1]) === "claude") console.log(JSON.stringify({ type: "result", is_error: false, structured_output: answer }));
  else fs.writeFileSync(args.includes("-o") ? args[args.indexOf("-o") + 1] : process.env.BUILDBEAT_OUTPUT, JSON.stringify(answer));
}, step.delay ?? 0);
`;

const GIT = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git");

export const finding = (problem, more = {}) => ({ file: "src/a.js", line: 1, problem, when: "open the page", fix: "check the value", ...more });
export const answer = ({ previous = [], mustFix = [], minor = [] } = {}) => ({ previous, must_fix: mustFix, minor });

export function branchFixture({ branch = "feature", config = null, tools = ["codex"], files = {}, ignore = null } = {}) {
  const root = emptyRepo("bb-self-");
  const home = tempDir("bb-self-home-");
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const name of tools) {
    writeFileSync(join(bin, name), TOOL);
    chmodSync(join(bin, name), 0o755);
  }
  commit(root, "baseline", {
    "src/a.js": "export const a = 1;\n",
    "src/old.js": "export const old = true;\n",
    ...(ignore === null ? {} : { ".gitignore": ignore }),
    ...(config === null ? {} : { "delivery/run-config.yaml": config }),
    ...files,
  });
  git(root, ["switch", "-q", "-c", branch]);

  // Nothing else is on the PATH, whatever this machine has installed. Git
  // itself, without a launcher in front of it: a review asks it some forty
  // times.
  for (const [name, target] of [["node", process.execPath], ["git", GIT]]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "${target}" "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  for (const name of ["sh", "bash", "cat", "sleep"]) {
    symlinkSync(process.env.PATH.split(delimiter).map((dir) => join(dir, name)).find((path) => existsSync(path)), join(bin, name));
  }
  const env = { ...process.env, HOME: home, PATH: bin };
  const args = (more) => [CLI, "review", ...more];
  return {
    root,
    home,
    bin,
    env,
    plan: (...steps) => writeFileSync(join(home, "plan.json"), JSON.stringify(steps)),
    calls: () =>
      readdirSync(home)
        .filter((name) => name.startsWith("call-"))
        .sort((a, b) => Number(a.slice(5, -5)) - Number(b.slice(5, -5)))
        .map((name) => JSON.parse(readFileSync(join(home, name), "utf8"))),
    script: (name, text) => {
      writeFileSync(join(bin, name), text);
      chmodSync(join(bin, name), 0o755);
    },
    write: (name, text) => write(root, name, text),
    review: (...more) => {
      const startedAt = Date.now();
      const result = spawnSync(process.execPath, args(more), { cwd: root, env, encoding: "utf8" });
      return { status: result.status, out: result.stdout, err: result.stderr, all: `${result.stdout}${result.stderr}`, ms: Date.now() - startedAt };
    },
    startReview: (...more) => spawn(process.execPath, args(more), { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] }),
  };
}
