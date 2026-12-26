// Shell adapter: runs one configured command per step invocation inside the
// step's checkout. This is the vendor-neutral path to any CLI agent
// (claude -p, codex exec, plain scripts). Adapters never touch run state;
// they only return what actually happened, and the caller writes the events.

import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { LONGEST_TIMER_MS } from "../review/process.js";

export class AdapterConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "AdapterConfigError";
  }
}

export function fillTemplate(text, context) {
  let out = text
    .replaceAll("{workspace}", context.workspacePath)
    .replaceAll("{step}", context.step)
    .replaceAll("{worker}", context.worker)
    .replaceAll("{prompt}", context.promptPath ?? "");
  for (const [key, value] of Object.entries(context.vars ?? {})) {
    out = out.replaceAll(`{vars.${key}}`, String(value));
  }
  return out;
}

// Workers get a minimal environment by default: host credentials living in
// env vars never reach a worker process unless the adapter explicitly opts
// in with inheritEnv (which doctor reports as ADVISORY-only isolation).
const DEFAULT_ENV_KEYS = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TERM", "USER", "SHELL"];
// Without SHLVL, bash takes a -c command whose stdin is a socket (Node's
// pipes are) for one a remote login started, and reads ~/.bashrc: seconds
// with nvm in it, and variables this environment is meant to leave out.
export const SHELL_LEVEL = { SHLVL: "1" };

const SUPERVISOR = fileURLToPath(new URL("./supervise.js", import.meta.url));
const OUTPUT_LIMIT_MB = 16;
const OUTPUT_LIMIT_BYTES = OUTPUT_LIMIT_MB * 1024 * 1024;
// The supervisor keeps the time limit and needs a few seconds to stop the
// command. Should it not come back at all, it is ended this much later.
const SUPERVISOR_MARGIN_MS = 30_000;

// How the command ended, as the supervisor saw it; null when it did not say.
function readOutcome(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Why there is no exit code to go by, or null.
function troubleOf(error, outcome) {
  if (error) {
    return error.code === "ENOBUFS" ? `it printed more than ${OUTPUT_LIMIT_MB} MB` : error.message;
  }
  return outcome ? (outcome.error ?? null) : "it ended without saying how";
}

export function createShellAdapter(config) {
  if (!config || typeof config.command !== "string" || config.command.length === 0) {
    throw new AdapterConfigError("shell adapter requires a command");
  }
  const name = config.name ?? "shell";
  const envMode = config.inheritEnv === true ? "inherit" : "allowlist";
  // What to run for one step, and how to read what came of it.
  const prepare = ({ step, worker, workspacePath, input, timeoutMs, outputPath, promptPath, vars, extraEnv }) => {
    const context = { step, worker, workspacePath, promptPath, vars };
    const args = (config.args ?? []).map((arg) => fillTemplate(String(arg), context));
    const command = [config.command, ...args].join(" ");
    const startedAt = new Date().toISOString();
    let env;
    if (config.inheritEnv === true) {
      env = { ...SHELL_LEVEL, ...process.env };
    } else {
      env = { ...SHELL_LEVEL };
      for (const key of DEFAULT_ENV_KEYS) {
        if (process.env[key] !== undefined) {
          env[key] = process.env[key];
        }
      }
    }
    Object.assign(env, config.env ?? {});
    env.BUILDBEAT_INPUT = JSON.stringify(input ?? {});
    if (outputPath) {
      env.BUILDBEAT_OUTPUT = outputPath;
    }
    if (promptPath) {
      env.BUILDBEAT_PROMPT = promptPath;
    }
    // Step-specific variables the kernel sets (BUILDBEAT_SCREENSHOT_DIR).
    Object.assign(env, extraEnv ?? {});

    const limitMs = timeoutMs ?? config.timeoutMs ?? null;
    const stallMs = config.stallMs || null;
    return {
      payload: JSON.stringify({ command: config.command, args, env, limitMs, stallMs, parent: process.pid }),
      backstopMs: limitMs === null ? undefined : Math.ceil(limitMs) + SUPERVISOR_MARGIN_MS,
      options: {
        cwd: workspacePath,
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        // Not in buildbeat's process group: a host that kills that group
        // would take the supervisor too, and leave the command running.
        detached: process.platform !== "win32",
      },
      result({ error = null, said, stdout, stderr, stopped = false }) {
        const outcome = readOutcome(said);
        const timedOut = outcome?.timedOut === true || error?.code === "ETIMEDOUT";
        const cut = stopped && !timedOut && (outcome?.code ?? null) === null;
        return {
          adapter: name,
          command,
          exitCode: outcome?.code ?? null,
          signal: outcome?.signal ?? null,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          timedOut,
          // Ended by the caller before it was done.
          ...(cut ? { stopped: true } : {}),
          limitMs,
          // Ended because it hung, not because its time was up.
          ...(outcome?.stalled ? { stalledMs: stallMs } : {}),
          spawnError: timedOut || cut ? null : troubleOf(error, outcome),
          startedAt,
          finishedAt: new Date().toISOString(),
        };
      },
    };
  };

  return {
    name,
    envMode,
    // Runs the command and waits for it.
    execute(request) {
      const { payload, backstopMs, options, result } = prepare(request);
      const ran = spawnSync(process.execPath, [SUPERVISOR], {
        ...options,
        encoding: "utf8",
        input: payload,
        timeout: backstopMs,
        maxBuffer: OUTPUT_LIMIT_BYTES,
      });
      return result({ error: ran.error, said: ran.output?.[3], stdout: ran.stdout, stderr: ran.stderr });
    },
    // The same without holding buildbeat up, so that two steps can run next
    // to each other. Aborting `signal` stops the command and what it started.
    start(request) {
      const { payload, backstopMs, options, result } = prepare(request);
      const { signal } = request;
      return new Promise((done) => {
        const child = spawn(process.execPath, [SUPERVISOR], options);
        const texts = { stdout: [], stderr: [], said: [] };
        const sizes = { stdout: 0, stderr: 0, said: 0 };
        let error = null;
        let backstop = null;
        // The supervisor stops the command and says how it ended; should it
        // not come back, it is ended too.
        const stop = () => {
          child.kill("SIGTERM");
          clearTimeout(backstop);
          backstop = setTimeout(() => child.kill("SIGKILL"), SUPERVISOR_MARGIN_MS);
        };
        const collect = (key, stream) =>
          stream.on("data", (bytes) => {
            sizes[key] += bytes.length;
            if (sizes[key] <= OUTPUT_LIMIT_BYTES) {
              texts[key].push(bytes);
            } else if (!error) {
              error = Object.assign(new Error("too much output"), { code: "ENOBUFS" });
              stop();
            }
          });
        collect("stdout", child.stdout);
        collect("stderr", child.stderr);
        collect("said", child.stdio[3]);
        const settle = () => {
          clearTimeout(backstop);
          signal?.removeEventListener("abort", stop);
          const text = (key) => Buffer.concat(texts[key]).toString("utf8");
          done(result({ error, said: text("said"), stdout: text("stdout"), stderr: text("stderr"), stopped: signal?.aborted === true }));
        };
        child.on("error", (problem) => {
          error ??= problem;
          if (!child.pid) {
            settle();
          }
        });
        child.on("close", settle);
        child.stdin.on("error", () => {});
        child.stdin.end(payload);
        if (backstopMs !== undefined) {
          backstop = setTimeout(() => {
            error ??= Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
            child.kill("SIGKILL");
          }, Math.min(backstopMs, LONGEST_TIMER_MS));
        }
        if (signal?.aborted) {
          stop();
        } else {
          signal?.addEventListener("abort", stop, { once: true });
        }
      });
    },
  };
}
