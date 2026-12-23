// Shell adapter: runs one configured command per step invocation inside the
// step's checkout. This is the vendor-neutral path to any CLI agent
// (claude -p, codex exec, plain scripts). Adapters never touch run state;
// they only return what actually happened, and the caller writes the events.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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

const SUPERVISOR = fileURLToPath(new URL("./supervise.js", import.meta.url));
const OUTPUT_LIMIT_MB = 16;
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
  return {
    name,
    envMode,
    execute({ step, worker, workspacePath, input, timeoutMs, outputPath, promptPath, vars, extraEnv }) {
      const context = { step, worker, workspacePath, promptPath, vars };
      const args = (config.args ?? []).map((arg) => fillTemplate(String(arg), context));
      const command = [config.command, ...args].join(" ");
      const startedAt = new Date().toISOString();
      let env;
      if (config.inheritEnv === true) {
        env = { ...process.env };
      } else {
        env = {};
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
      const result = spawnSync(process.execPath, [SUPERVISOR], {
        cwd: workspacePath,
        encoding: "utf8",
        input: JSON.stringify({ command: config.command, args, env, limitMs, parent: process.pid }),
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        timeout: limitMs === null ? undefined : Math.ceil(limitMs) + SUPERVISOR_MARGIN_MS,
        maxBuffer: OUTPUT_LIMIT_MB * 1024 * 1024,
        // Not in buildbeat's process group: a host that kills that group
        // would take the supervisor too, and leave the command running.
        detached: process.platform !== "win32",
      });
      const finishedAt = new Date().toISOString();
      const outcome = readOutcome(result.output?.[3]);
      const timedOut = outcome?.timedOut === true || result.error?.code === "ETIMEDOUT";
      return {
        adapter: name,
        command,
        exitCode: outcome?.code ?? null,
        signal: outcome?.signal ?? null,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        timedOut,
        limitMs,
        spawnError: timedOut ? null : troubleOf(result.error, outcome),
        startedAt,
        finishedAt,
      };
    },
  };
}
