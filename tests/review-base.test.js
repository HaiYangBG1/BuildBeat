// Where a review counts a work's changes from (WORK-REVIEW-BASE): from the
// commit that first added work.md, without what the mainline already has;
// and only under a config its commit carries.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { acceptWork } from "../src/runtime/decisions.js";
import { workStart } from "../src/runtime/work-start.js";
import { listChangedPaths } from "../src/workspace/workspace-manager.js";
import { PROJECT_CONFIG, WORK_MD, addWork, cli, commit, emptyRepo, fixture, git, review, reviewWith, statusRow, worker, write, yaml } from "./support/review.js";
import { tempDir } from "./support/tmp.js";

const WORK = "WORK-A";
const WORK_REF = `delivery/work/${WORK}/work.md`;
const CONFIG_REF = `delivery/work/${WORK}/run-config.yaml`;
const SCOPE = ["allowedPaths:", "  - src"];
const VERIFY_ONLY = yaml(PROJECT_CONFIG.trimEnd().split("\n").slice(0, 6));

const head = (root, ref = "HEAD") => git(root, ["rev-parse", ref]);
const start = (root, { work = WORK, ...extra } = {}) => workStart({ repoRoot: root, workId: work, commit: head(root), ...extra });
const nothingRecorded = (root) => assert.equal(existsSync(join(root, "delivery", "work", WORK, "runs")), false);

// A start the change is simply compared with.
const whole = (base, mainline = null) => ({ base, reference: base, ...(mainline ? { landed: base, mainline } : {}) });

// The work's changes outside src/ and its own folder, at HEAD.
function outside(root, work = WORK) {
  const { reference, landed } = start(root, { work });
  const theirs = landed ? listChangedPaths(root, landed) : null;
  return listChangedPaths(root, reference)
    .filter((path) => (!theirs || theirs.includes(path)) && !path.startsWith("src/") && !path.startsWith(`delivery/work/${work}/`));
}

// A clone whose origin's default branch is `main`, with one commit on it.
function cloned({ main = "main" } = {}) {
  const origin = tempDir("bb-origin-");
  execFileSync("git", ["init", "-q", "--bare", "-b", main, origin]);
  const seed = emptyRepo("bb-seed-");
  git(seed, ["branch", "-m", main]);
  commit(seed, "baseline", { ".gitignore": ".buildbeat/\n", "delivery/run-config.yaml": VERIFY_ONLY, "src/old.txt": "old\n", "docs/guide.md": "guide\n" });
  git(seed, ["push", "-q", origin, main]);
  const root = clone(origin);
  return { origin, root, main };
}

function clone(origin) {
  const root = join(tempDir("bb-clone-"), "clone");
  execFileSync("git", ["clone", "-q", origin, root]);
  git(root, ["config", "user.email", "pilot@example.com"]);
  git(root, ["config", "user.name", "Pilot"]);
  return root;
}

// Somebody else's commit on the mainline, seen here after a fetch.
function landed({ origin, root, main }, files, message = "somebody else's change") {
  const other = clone(origin);
  const sha = commit(other, message, files);
  git(other, ["push", "-q", "origin", `HEAD:${main}`]);
  git(root, ["fetch", "-q", "origin"]);
  return sha;
}

const merge = (root, ref) => {
  git(root, ["merge", "-q", "--no-edit", ref]);
  return head(root);
};

test("verify is told where the change starts and which commit it judges", () => {
  // Fails unless the range it was given holds the change and nothing else.
  const check = [
    'const { execFileSync } = require("node:child_process");',
    "const { base, commit } = JSON.parse(process.env.BUILDBEAT_INPUT);",
    'const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();',
    'const files = git("diff", "--name-only", base, commit, "--", ":!delivery").split("\\n").join(" ");',
    'if (git("rev-parse", "HEAD") !== commit || files !== "src/feature.txt tools/range.cjs") { console.error(files); process.exit(1); }',
  ].join("\n");
  const { root } = fixture({ projectConfig: yaml(["workers:", "  verifier:", "    command: node", "    args:", "      - tools/range.cjs"]) });
  commit(root, "add the verifier", { "tools/range.cjs": check });
  commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  const reviewed = review(root);
  assert.equal(reviewed.status, 0, reviewed.all);
});

test("editing work.md after the code does not move the start past it", () => {
  const { root, base } = fixture({ workConfig: yaml(SCOPE) });
  commit(root, "add the feature and more", { "src/feature.txt": "hello\n", "docs/extra.md": "extra\n" });
  commit(root, "say more", { [WORK_REF]: `${WORK_MD}\nMore.\n` });
  acceptWork(root, WORK, { by: "owner", as: "human" });
  commit(root, "polish", { "src/feature.txt": "hello!\n" });
  const reviewed = review(root);
  assert.equal(reviewed.status, 1, reviewed.all);
  assert.match(reviewed.out, new RegExp(`\\(changes since ${base.slice(0, 7)}\\)`));
  assert.match(reviewed.out, /terminal: FAILED \(the commit changes paths outside the allowed scope: docs\/extra\.md\)/);

  // Taking work.md out and putting it back does not move it either.
  commit(root, "drop work.md", { [WORK_REF]: null });
  commit(root, "put work.md back", { [WORK_REF]: `${WORK_MD}\nMore.\n` });
  assert.equal(start(root).base, base);
});

test("code committed together with work.md counts", () => {
  const { root } = fixture({ accept: false });
  const before = head(root);
  const ref = "delivery/work/WORK-B/work.md";
  const both = commit(root, "describe it and do it", { [ref]: WORK_MD, "src/feature.txt": "hello\n", "docs/extra.md": "extra\n" });
  acceptWork(root, "WORK-B", { by: "owner", as: "human" });
  assert.deepEqual(start(root, { work: "WORK-B" }), whole(before));
  assert.deepEqual(outside(root, "WORK-B"), ["docs/extra.md"]);
  // It can be reviewed as it is, and base: cannot skip it.
  const reviewed = review(root, "WORK-B");
  assert.equal(reviewed.status, 0, reviewed.all);
  assert.match(reviewed.out, new RegExp(`\\(changes since ${before.slice(0, 7)}\\)`));
  assert.throws(() => start(root, { work: "WORK-B", named: both }), new RegExp(`starts at ${both.slice(0, 7)}, the commit that first added its work\\.md`));
  // Several descriptions in one commit carry no code.
  const several = commit(root, "describe two more", { "delivery/work/WORK-C/work.md": WORK_MD, "delivery/work/WORK-D/work.md": WORK_MD });
  commit(root, "polish", { "src/feature.txt": "hello!\n" });
  assert.deepEqual(start(root, { work: "WORK-C" }), whole(several));
});

test("base: cannot leave out changes of the work, committed or not", () => {
  const { root, base } = fixture({ workConfig: yaml(SCOPE) });
  commit(root, "add the feature and more", { "src/feature.txt": "hello\n", "docs/extra.md": "extra\n" });
  const before = head(root);
  commit(root, "polish", { "src/feature.txt": "hello!\n" });

  write(root, CONFIG_REF, yaml([...SCOPE, "base: HEAD~1"]));
  const edited = review(root);
  assert.equal(edited.status, 1);
  assert.match(edited.err, new RegExp(`^error: ${CONFIG_REF} differs from the version in commit ${head(root).slice(0, 7)}; commit the change or undo it, then review again`));
  nothingRecorded(root);

  commit(root, "move the start", { [CONFIG_REF]: yaml([...SCOPE, `base: ${before}`]) });
  const moved = review(root);
  assert.equal(moved.status, 1);
  assert.match(moved.err, new RegExp(`base: ${before.slice(0, 7)} in ${CONFIG_REF} would leave out changes of this work, which starts at ${base.slice(0, 7)}, the commit that first added its work\\.md; remove base:, or name a commit before that\n`));
  nothingRecorded(root);

  // A commit before the start counts more, so it may be named.
  commit(root, "start earlier", { [CONFIG_REF]: yaml([...SCOPE, `base: ${base}~1`]) });
  const earlier = review(root);
  assert.equal(earlier.status, 1);
  assert.match(earlier.out, new RegExp(`\\(changes since ${head(root, `${base}~1`).slice(0, 7)}\\)`));
  assert.match(earlier.out, /outside the allowed scope: docs\/extra\.md/);
});

test("a review refuses a config its commit does not carry, and names the file", async (t) => {
  const refused = (root, files) => {
    const result = review(root);
    assert.equal(result.status, 1, result.all);
    assert.match(result.err, new RegExp(`^error: ${files} from the version in commit \\w{7}; commit the change or undo it, then review again`));
    nothingRecorded(root);
  };
  await t.test("the project's, edited", async () => {
    const { root } = fixture();
    commit(root, "add the feature", { "src/feature.txt": "hello\n" });
    write(root, "delivery/run-config.yaml", PROJECT_CONFIG.replace("test -f src/feature.txt", "true"));
    const checked = cli(["check", "--repo", root, "--work", WORK]);
    assert.equal(checked.status, 0, checked.all);
    assert.match(checked.out, /^warning: delivery\/run-config\.yaml is not committed as it is here; review refuses it until it is$/m);
    refused(root, "delivery/run-config\\.yaml differs");
    // Staged is not committed, and hiding the edit from status does not help.
    git(root, ["add", "delivery/run-config.yaml"]);
    refused(root, "delivery/run-config\\.yaml differs");
    git(root, ["reset", "-q"]);
    git(root, ["update-index", "--assume-unchanged", "delivery/run-config.yaml"]);
    refused(root, "delivery/run-config\\.yaml differs");
    git(root, ["update-index", "--no-assume-unchanged", "delivery/run-config.yaml"]);
    commit(root, "change the verification");
    assert.doesNotMatch(cli(["check", "--repo", root, "--work", WORK]).out, /not committed/);
    const committed = review(root);
    assert.equal(committed.status, 0, committed.all);
  });
  await t.test("the work's, added, or both", async () => {
    const { root } = fixture();
    commit(root, "add the feature", { "src/feature.txt": "hello\n" });
    write(root, CONFIG_REF, yaml(["requireScreenshot: false"]));
    refused(root, `${CONFIG_REF} differs`);
    write(root, "delivery/run-config.yaml", `${PROJECT_CONFIG}maxReviewSeverity: P3\n`);
    refused(root, `delivery/run-config\\.yaml and ${CONFIG_REF} differ`);
  });
  await t.test("the work's, removed", async () => {
    const { root } = fixture({ workConfig: yaml(SCOPE) });
    commit(root, "add the feature and more", { "src/feature.txt": "hello\n", "docs/extra.md": "extra\n" });
    rmSync(join(root, CONFIG_REF));
    refused(root, `${CONFIG_REF} differs`);
  });
  await t.test("one Git is told to ignore", async () => {
    const { root } = fixture({ projectConfig: null });
    commit(root, "add the feature", { "src/feature.txt": "hello\n", ".gitignore": ".buildbeat/\ndelivery/run-config.yaml\n" });
    write(root, "delivery/run-config.yaml", PROJECT_CONFIG);
    refused(root, "delivery/run-config\\.yaml differs");
  });
  await t.test("a checkout that converts line ends carries the same config", () => {
    const { root } = fixture();
    commit(root, "add the feature", { "src/feature.txt": "hello\n" });
    git(root, ["config", "core.autocrlf", "true"]);
    write(root, "delivery/run-config.yaml", PROJECT_CONFIG.replaceAll("\n", "\r\n"));
    const reviewed = review(root);
    assert.doesNotMatch(reviewed.all, /differs? from the version/);
  });
});

test("a work whose first half is merged goes on from the mainline", () => {
  const repo = cloned();
  const { root } = repo;
  git(root, ["switch", "-q", "-c", "feature"]);
  const first = addWork(root, WORK, { workConfig: yaml(SCOPE) });
  const half = commit(root, "first half", { "src/half.txt": "1\n" });
  assert.deepEqual(start(root), whole(first));
  git(root, ["push", "-q", "origin", "feature:main"]);
  const merged = landed(repo, { "docs/other.md": "other\n" });
  git(root, ["switch", "-q", "-c", "second", "origin/main"]);
  commit(root, "second half", { "src/feature.txt": "hello\n" });
  assert.deepEqual(start(root), whole(merged, "origin/main"));
  const reviewed = review(root);
  assert.equal(reviewed.status, 0, reviewed.all);
  assert.match(reviewed.out, new RegExp(`\\(changes since ${merged.slice(0, 7)}, without those already on origin/main\\)`));
  // base: may name a commit of the mainline, not one after it.
  for (const named of [first, half, merged]) {
    assert.equal(start(root, { named }).base, merged);
  }
  assert.throws(() => start(root, { named: head(root) }),
    /would leave out changes of this work.*; remove base:, or name a commit before that or one already on origin\/main \(if that is not the mainline: git remote set-head origin --auto\)$/);
});

test("what merging the mainline brings in is not the work's change", () => {
  const repo = cloned();
  const { root } = repo;
  git(root, ["switch", "-q", "-c", "feature"]);
  addWork(root, WORK, { workConfig: yaml(SCOPE) });
  commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  // Others change docs/, and src/ next to the work's own file.
  const theirs = landed(repo, { "docs/guide.md": "new guide\n", "docs/new.md": "new\n", "src/theirs.txt": "theirs\n" });
  merge(root, "origin/main");
  assert.deepEqual(start(root), whole(theirs, "origin/main"));
  const reviewed = review(root);
  assert.equal(reviewed.status, 0, reviewed.all);
  // Nor does history credit the work with it.
  const credited = (path) => JSON.parse(cli(["history", "--repo", root, "--path", path, "--json"]).out).works.map((row) => row.work);
  assert.deepEqual([credited("src/feature.txt"), credited("src/theirs.txt")], [[WORK], []]);
  // The work's own change outside is still one, even in a file they changed
  // too, or made inside the merge.
  commit(root, "touch their guide", { "docs/guide.md": "new guide, mine\n" });
  assert.deepEqual(outside(root), ["docs/guide.md"]);
  commit(root, "leave it", { "docs/guide.md": "new guide\n" });
  assert.deepEqual(outside(root), []);
  landed(repo, { "src/again.txt": "again\n" });
  git(root, ["merge", "-q", "--no-commit", "--no-ff", "origin/main"]);
  commit(root, "merge and slip one in", { "docs/slipped.md": "slipped\n" });
  assert.deepEqual(outside(root), ["docs/slipped.md"]);
  // So is undoing what others merged.
  commit(root, "take it out, and theirs with it", { "docs/slipped.md": null, "docs/new.md": null });
  assert.deepEqual(outside(root), ["docs/new.md"]);
});

test("what a branch underneath changed is not the work's change", async () => {
  const repo = cloned();
  const { root } = repo;
  const lines = (first, last) => `${[first, 2, 3, 4, 5, 6, 7, last].join("\n")}\n`;
  landed(repo, { "docs/both.md": lines(1, 8) });
  git(root, ["merge", "-q", "--ff-only", "origin/main"]);
  git(root, ["switch", "-q", "-c", "lower"]);
  addWork(root, "WORK-LOWER");
  commit(root, "the lower work", { "docs/lower.md": "lower\n", "docs/both.md": lines("lower", 8), "docs/guide.md": "lower guide\n" });
  git(root, ["switch", "-q", "-c", "upper"]);
  const first = addWork(root, WORK);
  commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  assert.deepEqual(start(root), whole(first));
  assert.deepEqual(outside(root), []);

  // The mainline merged in on top: neither its changes nor the lower ones,
  // nor a file both changed. The reviewer sees the work's change alone.
  landed(repo, { "docs/new.md": "new\n", "docs/both.md": lines(1, "theirs") });
  merge(root, "origin/main");
  const { base, reference, mainline } = start(root);
  assert.deepEqual([base, mainline], [first, "origin/main"]);
  assert.deepEqual(git(root, ["diff", "--name-only", `${reference}..HEAD`]).split("\n").filter((path) => !path.startsWith("delivery/")), ["src/feature.txt"]);
  let told = null;
  const reviewer = worker(({ input }) => {
    told = input.base;
    return { envelope: { findings: [] } };
  });
  let verifierTold = null;
  const verifier = worker(({ input }) => {
    verifierTold = input.base;
    return {};
  });
  assert.equal((await reviewWith(root, WORK, { base, reference, reviewer, verifier, allowedPaths: ["src"] })).state.terminal, null);
  assert.equal(git(root, ["diff", reference, told]), "");
  assert.deepEqual([verifierTold, verifierTold === base], [told, false]);

  // The work's own change to a file of theirs or of the lower work counts,
  // until it is undone. One that takes the mainline's version lands nothing.
  commit(root, "touch them", { "docs/lower.md": "lower, mine\n", "docs/both.md": lines(1, "theirs"), "docs/new.md": null });
  assert.deepEqual(outside(root), ["docs/lower.md", "docs/new.md"]);
  assert.match((await reviewWith(root, WORK, { ...start(root), allowedPaths: ["src"] })).state.terminal.reason, /outside the allowed scope: docs\/lower\.md, docs\/new\.md$/);
  commit(root, "leave them", { "docs/lower.md": "lower\n", "docs/both.md": lines("lower", "theirs"), "docs/new.md": "new\n" });
  assert.deepEqual(outside(root), []);

  // A conflict between the mainline and the lower work, settled here.
  landed(repo, { "docs/guide.md": "their guide\n" });
  git(root, ["merge", "-q", "--no-edit", "-X", "ours", "origin/main"]);
  assert.deepEqual(outside(root), ["docs/guide.md"]);

  // An unmerged branch merged in after the start counts, until it lands: here
  // the lower work, with a commit more, as one squashed commit.
  git(root, ["switch", "-q", "lower"]);
  commit(root, "more of the lower work", { "docs/lower.md": "lower, more\n" });
  git(root, ["switch", "-q", "upper"]);
  merge(root, "lower");
  assert.deepEqual(outside(root), ["docs/guide.md", "docs/lower.md"]);
  landed(repo, { "docs/lower.md": "lower, more\n", "docs/both.md": lines("lower", "theirs"), "docs/guide.md": "lower guide\n", "delivery/work/WORK-LOWER/work.md": WORK_MD });
  merge(root, "origin/main");
  assert.deepEqual(outside(root), []);
});

test("other works described on the branch first are not the work's change", () => {
  const repo = cloned();
  const { root } = repo;
  git(root, ["switch", "-q", "-c", "plans"]);
  addWork(root, "WORK-LOWER");
  commit(root, "its decisions");
  git(root, ["switch", "-q", "-c", "feature"]);
  addWork(root, WORK, { workConfig: yaml(SCOPE) });
  commit(root, "add the feature", { "src/feature.txt": "hello\n" });
  const theirs = landed(repo, { "docs/guide.md": "new guide\n", "src/theirs.txt": "theirs\n" });
  merge(root, "origin/main");
  assert.equal(start(root).base, theirs);
  assert.deepEqual(outside(root), []);
  const reviewed = review(root);
  assert.equal(reviewed.status, 0, reviewed.all);
  // Changing that other work's description is.
  commit(root, "touch it", { "delivery/work/WORK-LOWER/work.md": `${WORK_MD}\nMore.\n` });
  assert.deepEqual(outside(root), ["delivery/work/WORK-LOWER/work.md"]);
});

test("the mainline is the remote's default branch, whatever its name and however old the local copy", async (t) => {
  const onFeature = (repo) => {
    git(repo.root, ["switch", "-q", "-c", "feature"]);
    addWork(repo.root, WORK);
    landed(repo, { "docs/guide.md": "new guide\n" });
    merge(repo.root, `origin/${repo.main}`);
    commit(repo.root, "add the feature", { "src/feature.txt": "hello\n" });
    assert.deepEqual(outside(repo.root), []);
  };
  await t.test("another name", async () => {
    const repo = cloned({ main: "trunk" });
    onFeature(repo);
    assert.equal(start(repo.root).mainline, "origin/trunk");
  });
  await t.test("a remote that does not say which branch is the default", async () => {
    const repo = cloned({ main: "master" });
    onFeature(repo);
    git(repo.root, ["remote", "set-head", "origin", "--delete"]);
    assert.equal(start(repo.root).mainline, "origin/master");
  });
  await t.test("a local main left behind, or ahead", async () => {
    const repo = cloned();
    onFeature(repo);
    assert.notEqual(head(repo.root, "main"), head(repo.root, "origin/main"));
    assert.equal(start(repo.root).mainline, "origin/main");
    git(repo.root, ["branch", "-f", "main", "HEAD"]);
    commit(repo.root, "polish", { "src/feature.txt": "hello!\n" });
    assert.equal(start(repo.root).mainline, "origin/main");
  });
  await t.test("no remote: the local main, unless it holds the commit itself", async () => {
    const { root, base } = fixture();
    commit(root, "add the feature", { "src/feature.txt": "hello\n" });
    assert.deepEqual(start(root), whole(base));
    git(root, ["switch", "-q", "-c", "feature"]);
    addWork(root, "WORK-B");
    git(root, ["switch", "-q", "main"]);
    commit(root, "somebody else's change", { "docs/guide.md": "new guide\n" });
    git(root, ["switch", "-q", "feature"]);
    merge(root, "main");
    commit(root, "the other feature", { "src/b.txt": "b\n" });
    assert.equal(start(root, { work: "WORK-B" }).mainline, "main");
    assert.deepEqual(outside(root, "WORK-B"), []);
  });
  await t.test("a commit already on the mainline counts from the start", () => {
    const { root } = cloned();
    const first = addWork(root, WORK);
    commit(root, "add the feature", { "src/feature.txt": "hello\n" });
    git(root, ["push", "-q", "origin", "main"]);
    assert.deepEqual(start(root), whole(first));
  });
});

test("facts checked again after the start are not told that they changed", () => {
  const repo = cloned();
  const { root } = repo;
  git(root, ["switch", "-q", "-c", "feature"]);
  addWork(root, WORK);
  commit(root, "half of it", { "src/feature.txt": "half\n" });
  const pin = head(root);
  commit(root, "check the facts again", { [WORK_REF]: `${WORK_MD}\n## Facts checked (2026-12-08, on ${pin.slice(0, 7)})\n- \`src/feature.txt\` says half.\n` });
  acceptWork(root, WORK, { by: "owner", as: "human" });
  commit(root, "the rest", { "src/feature.txt": "hello\n" });
  const told = () => {
    const { against, pointers } = statusRow(root, WORK, ["--work", WORK]).facts;
    return [against, ...pointers.map((item) => item.state)];
  };
  assert.equal(review(root).status, 0);
  assert.deepEqual(told(), ["base of RUN-A-01", "same"]);
  // Also between the two: checked, and not reviewed yet.
  const again = head(root);
  commit(root, "and again", { [WORK_REF]: `${WORK_MD}\n## Facts checked (2026-12-09, on ${again.slice(0, 7)})\n- \`src/feature.txt\` says hello.\n` });
  acceptWork(root, WORK, { by: "owner", as: "human" });
  assert.deepEqual(told(), ["base of RUN-A-01", "same"]);
  landed(repo, { "docs/guide.md": "new guide\n" });
  merge(root, "origin/main");
  assert.equal(review(root).status, 0);
  assert.deepEqual(told(), ["base of RUN-A-02", "same"]);
});

test("facts checked between two halves are told what the mainline changed before the second", () => {
  const repo = cloned();
  const { root } = repo;
  git(root, ["switch", "-q", "-c", "feature"]);
  addWork(root, WORK);
  commit(root, "first half", { "src/half.txt": "1\n" });
  const pin = head(root);
  commit(root, "check the facts again", { [WORK_REF]: `${WORK_MD}\n## Facts checked (2026-12-08, on ${pin.slice(0, 7)})\n- \`src/old.txt\` and \`src/half.txt\`.\n` });
  acceptWork(root, WORK, { by: "owner", as: "human" });
  commit(root, "its decisions");
  git(root, ["push", "-q", "origin", "feature:main"]);
  landed(repo, { "src/old.txt": "changed\n" });
  git(root, ["switch", "-q", "-c", "second", "origin/main"]);
  commit(root, "second half", { "src/feature.txt": "hello\n" });
  assert.equal(review(root).status, 0);
  const { pointers } = statusRow(root, WORK, ["--work", WORK]).facts;
  assert.deepEqual(pointers.map((item) => [item.path, item.state]), [["src/old.txt", "changed"], ["src/half.txt", "same"]]);
});
