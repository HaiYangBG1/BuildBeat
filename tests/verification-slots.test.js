import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { acquireLock, releaseLock } from "../src/workspace/workspace-manager.js";
import { ledgerCost } from "../src/runtime/work-cost.js";
import { runningSteps } from "../src/runtime/overview.js";
import { capacity, memorySample, verificationSlot } from "../src/runtime/verification-slots.js";
import { cli, commit, fixture, write, yaml } from "./support/review.js";
import { answer, branchFixture, finding } from "./support/self-review.js";
import { tempDir } from "./support/tmp.js";

const GiB = 1024 ** 3;
const roomy = (size = 16) => ({ size: size * GiB, free: 4 * GiB });
const local = (home) => ({ home, sample: () => roomy(), scheduler: "auto", intervalMs: 5, waitMs: 200 });

test("available memory, cgroup limits and macOS pressure control admission", () => {
  const mac = (level, percent) => memorySample({
    platform: "darwin", total: 16 * GiB, constrained: 0,
    command: (cmd) => cmd.endsWith("sysctl") ? level : `System-wide memory free percentage: ${percent}%`,
  });
  assert.equal(capacity(mac("2\n", 70)), 0);
  assert.equal(capacity(mac("4", 70)), 0);
  assert.equal(capacity(mac("1", 5)), 0);
  assert.equal(capacity(mac("1", 35)), 1);
  assert.equal(capacity(mac("unknown", 35)), 1);
  const linux = (limit, free) => memorySample({
    platform: "linux", total: 128 * GiB, constrained: limit, available: () => free,
    meminfo: () => "MemAvailable:   45000000 kB\n",
  });
  assert.equal(capacity(linux(32 * GiB, 16 * GiB)), 2);
  assert.equal(capacity(linux(8 * GiB, 0)), 0);
  assert.equal(capacity(linux(0, 0)), 4);
  assert.equal(capacity(memorySample({ platform: "linux", meminfo() { throw new Error("no proc"); } })), 1);
  assert.equal(capacity({ size: 8 * GiB, free: GiB }), 1);
});

test("pressure recovers, the wait is bounded, an abort interrupts even a long retry interval", async () => {
  const opts = local(tempDir("bb-memory-"));
  const messages = [];
  const low = () => ({ size: 16 * GiB, pressure: true });
  let n = 0;
  const slot = await verificationSlot({ ...opts, sample: () => ++n < 3 ? low() : roomy(), say: line => messages.push(line) });
  slot.release();
  assert.equal(n, 3);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /memory pressure/);
  assert.match((await verificationSlot({ ...opts, sample: low, waitMs: 5 })).reason, /timed out/);
  const controller = new AbortController();
  const pending = verificationSlot({ ...opts, sample: low, intervalMs: 20000, signal: controller.signal });
  controller.abort();
  assert.equal((await pending).reason, "stopped");
  assert.equal((await verificationSlot({ ...opts, scheduler: "external", sample: low })).reason, undefined);
});

test("a busy slot is never stolen, releasing it twice cannot unlock a successor", async () => {
  const opts = local(tempDir("bb-slots-"));
  const first = await verificationSlot(opts);
  const second = verificationSlot(opts);
  first.release();
  const next = await second;
  first.release();
  assert.match((await verificationSlot({ ...opts, waitMs: 5 })).reason, /another verification/);
  next.release();
  const bad = join(opts.home, "file");
  writeFileSync(bad, "");
  assert.match((await verificationSlot({ ...opts, home: bad })).reason, /cannot take/);
});

test("processes share slots across directories and recover a dead owner's slot", async () => {
  const home = tempDir("bb-host-");
  const module = new URL("../src/runtime/verification-slots.js", import.meta.url).href;
  const child = () => spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { verificationSlot } from ${JSON.stringify(module)};
    const result = await verificationSlot({ sample: () => (${JSON.stringify(roomy())}), waitMs: 15, intervalMs: 5 });
    console.log(result.reason ?? "held");
    // Exit without calling release, as if the host had killed this driver.
  `], { cwd: tempDir("bb-project-"), env: { ...process.env, HOME: home, BUILDBEAT_VERIFY_SCHEDULER: "auto" }, encoding: "utf8", timeout: 5000 });
  const slot = await verificationSlot(local(home));
  const busy = child();
  assert.equal(busy.status, 0, busy.stderr);
  assert.match(busy.stdout, /another verification/);
  slot.release();
  assert.match(child().stdout, /held/);
  const recovered = await verificationSlot(local(home));
  recovered.release();
});

async function fill(home) {
  const held = [];
  for (let i = 0; i < 4; i++) held.push(await verificationSlot({ ...local(home), sample: () => roomy(64) }));
  return () => held.forEach(s => s.release());
}

test("self review cancels both an explicit command and the project verifier while queued; no-test never queues", async () => {
  for (const args of [[], ["--test", 'echo ran > "$HOME/ran"']]) {
    const config = yaml(["workers:", "  verifier:", "    command: sh", "    args:", "      - -c", '      - echo ran > "$HOME/ran"']);
    const f = branchFixture({ config });
    f.env.BUILDBEAT_VERIFY_SCHEDULER = "auto";
    const release = await fill(f.home);
    try {
      f.write("src/a.js", "export const a = 2;\n");
      f.plan({ answer: answer({ mustFix: [finding("wrong total")] }) });
      const result = f.review(...args, "--json");
      assert.match(result.err, /tests: waiting for/);
      assert.equal(JSON.parse(result.out).tests.reason, "stopped");
      assert.equal(existsSync(join(f.home, "ran")), false);
      assert.doesNotMatch(f.review("--no-test").out, /tests: waiting for/);
    } finally {
      release();
    }
  }
});

test("a formal blocking review stops a queued verifier without running it or reporting a pass", async () => {
  const home = tempDir("bb-queue-");
  const projectConfig = yaml([
    "workers:", "  verifier:", "    command: sh", "    args:", "      - -c", '      - echo ran > "$HOME/ran"',
    "  reviewer:", "    command: sh", "    args:", "      - review.sh",
  ]);
  const { root } = fixture({ projectConfig });
  commit(root, "change\n\nWork: WORK-A", { "review.sh": `echo '{"findings":[{"severity":"P1","summary":"missing check","file":"review.sh","line":1}]}' > "$BUILDBEAT_OUTPUT"\n` });
  const release = await fill(home);
  try {
    const result = cli(["review", "--repo", root, "--work", "WORK-A"], { env: { HOME: home, BUILDBEAT_VERIFY_SCHEDULER: "auto" } });
    assert.match(result.out, /tests: waiting for/);
    assert.match(result.out, /step verify: CANCELLED/);
    assert.match(result.out, /status: WAITING_HUMAN/);
    const events = readFileSync(join(root, ".buildbeat/runtime/runs/RUN-A-01/events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const before = events.slice(0, events.findIndex(e => e.type === "STEP_FINISHED" && e.data.step === "review"));
    assert.equal(before.some(e => e.type === "STEP_STARTED" && e.data.step === "verify"), false);
    assert.match(runningSteps({ state: { steps: { review: { status: "RUNNING" } } }, events: before }).step, /waiting/);
    // Replay the real ledger prefix before either worker started.
    const queued = before.slice(0, before.findIndex(e => e.data.policy === "verify.capacity") + 1);
    const replay = tempDir("bb-wait-replay-");
    write(replay, ".buildbeat/runtime/runs/RUN-A-01/events.jsonl", queued.map(e => JSON.stringify(e)).join("\n") + "\n");
    const history = cli(["history", "--verify", "--repo", replay, "--run", "RUN-A-01"]);
    assert.equal(history.status, 0, history.all);
    assert.match(history.out, /in flight: verify waiting for capacity/);
    const cost = ledgerCost({ events });
    assert.equal(cost.workerMs, cost.stepMs.review);
    assert.equal(cost.stepMs.verify, undefined);
    assert.equal(existsSync(join(home, "ran")), false);
  } finally {
    release();
  }
});

test("a failed probe cannot admit another verifier while a higher slot is in use", async () => {
  const home = tempDir("bb-shrink-");
  const opts = { ...local(home), sample: () => roomy(32) };
  const first = await verificationSlot(opts);
  const second = await verificationSlot(opts);
  first.release();
  const fallback = { ...opts, sample: () => ({ size: 32 * GiB }), waitMs: 10 };
  assert.match((await verificationSlot(fallback)).reason, /another verification/);
  second.release();
  (await verificationSlot(fallback)).release();
});

test("an untracked file created in the queue cannot make --test pass on the original snapshot", { timeout: 20000 }, async () => {
  const f = branchFixture();
  f.write("src/a.js", "export const a = 3;\n");
  f.plan({});
  f.env.BUILDBEAT_VERIFY_SCHEDULER = "external";
  acquireLock(f.root, "active-run", { repository: true });
  const child = f.startReview("--json", "--test", 'echo ran > "$HOME/ran"');
  let out = "", err = "";
  child.stdout.on("data", chunk => { out += chunk; });
  child.stderr.on("data", chunk => {
    err += chunk;
    if (!existsSync(join(f.root, "new.js")) && err.includes("tests: waiting")) {
      f.write("new.js", "export const added = true;\n");
      releaseLock(f.root, "active-run", { repository: true });
    }
  });
  const timer = setTimeout(() => child.kill(), 15000);
  try {
    const code = await new Promise(resolve => child.once("close", resolve));
    assert.equal(code, 1, err);
    assert.equal(JSON.parse(out).tests.status, "code-moved");
    assert.equal(existsSync(join(f.home, "ran")), false);
  } finally {
    clearTimeout(timer);
  }
});

test("reducing the limit from three slots to two preserves one free slot if only the third is occupied", async () => {
  const opts = local(tempDir("bb-reduced-"));
  const original = { ...opts, sample: () => roomy(48) };
  const [first, second, last] = await Promise.all([1, 2, 3].map(() => verificationSlot(original)));
  first.release();
  second.release();
  const smaller = { ...opts, sample: () => roomy(32), waitMs: 15 };
  const replacement = await verificationSlot(smaller);
  assert.match((await verificationSlot(smaller)).reason, /timed out/);
  replacement.release();
  last.release();
});

test("status separates the active reviewer from a pending or recently started verifier", () => {
  const queue = { type: "POLICY_EVALUATED", data: { policy: "verify.capacity" }, ts: "2027-01-01T07:00:00Z" };
  const review = { type: "STEP_STARTED", data: { step: "review" }, ts: queue.ts };
  const verify = { type: "STEP_STARTED", data: { step: "verify" }, ts: "2027-01-01T07:10:00Z" };
  const active = { status: "RUNNING", attempts: 1 };
  const state = { steps: { review: active } };
  assert.equal(runningSteps({ state, events: [queue] }).step, "verify waiting for capacity");
  state.steps.verify = active;
  const result = runningSteps({ state, events: [queue, review, verify] });
  assert.deepEqual(result.active, [{ step: "verify", since: verify.ts }, { step: "review", since: review.ts }]);
});
