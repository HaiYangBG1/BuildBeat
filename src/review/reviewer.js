// Who reviews, how it is called and what it must answer. A tool this module
// knows is asked for a fixed JSON shape and handed the prompt on stdin; any
// other command a project configures keeps the worker contract of the
// commit review (BUILDBEAT_PROMPT, BUILDBEAT_OUTPUT).

import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";

import { fillTemplate, SHELL_LEVEL } from "../adapters/shell.js";
import { detectAgentSession } from "../runtime/actor.js";
import { isPreExisting, normalizeFinding } from "../runtime/findings.js";

// Commands get only these from the environment, plus what a tool needs for
// its own login and network.
const BASE_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TERM", "USER", "SHELL"];
const PROXY_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];

const text = { type: "string" };
const line = { type: ["integer", "null"] };
const object = (properties) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const array = (items) => ({ type: "array", items });

export function answerSchema({ again }) {
  return object({
    ...(again ? { previous: array(object({ id: { type: "integer" }, fixed: { type: "boolean" }, note: text })) } : {}),
    must_fix: array(object({ file: text, line, problem: text, when: text, fix: text })),
    minor: array(object({ file: text, line, problem: text })),
  });
}

const given = (args, ...names) => args.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)));
// `args` without these options and whatever follows them up to the next one.
function without(args, names) {
  let dropping = false;
  return args.filter((arg) => {
    dropping = arg.startsWith("-") && arg !== "-" ? given([arg], ...names) : dropping;
    return !dropping;
  });
}

// `base` is how a tool is called when nobody configured it. `flags` is what a
// self review needs on top of a project's own arguments, and `sets` the
// options that are its to give: it only reads, whatever a project allows its
// reviewer, and it says how the answer comes back.
const TOOLS = {
  codex: {
    author: "codex",
    env: ["CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
    base: ["exec"],
    sets: ["-s", "--sandbox", "--full-auto", "--yolo", "--dangerously-bypass-approvals-and-sandbox", "--color", "--output-schema", "-o", "--output-last-message"],
    flags: (own, { schemaPath, answerPath }) => [
      "-s", "read-only",
      // High, whatever the user's own setting is: on three changes of over
      // 2000 lines xhigh took about twice as long to find 28 instead of 23.
      ...(given(own, "-p", "--profile") || own.some((arg) => arg.includes("model_reasoning_effort")) ? [] : ["-c", 'model_reasoning_effort="high"']),
      // Without a prompt among its arguments it reads the one on stdin.
      "--color", "never", "--output-schema", schemaPath, "-o", answerPath,
    ],
    answer: ({ answerPath }) => readFileSync(answerPath, "utf8"),
  },
  claude: {
    author: "claude-code",
    env: ["CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"],
    base: ["-p", "--disable-slash-commands", "--no-session-persistence"],
    sets: ["--tools", "--allowedTools", "--allowed-tools", "--permission-mode", "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--strict-mcp-config", "--output-format", "--json-schema"],
    flags: (own, { schema, dir }) => [
      // Reading tools only: nothing here can write or run a command.
      "--tools", "Read,Grep,Glob", "--permission-mode", "dontAsk", "--strict-mcp-config",
      // The parts of a change too long for the prompt lie in `dir`.
      "--add-dir", dir, "--output-format", "json", "--json-schema", JSON.stringify(schema),
    ],
    answer: ({ said }) => {
      const result = JSON.parse(said.split("\n").find((row) => row.startsWith("{")) ?? "null");
      if (result?.is_error) {
        throw new Error(String(result.result ?? "claude reported an error").slice(0, 300));
      }
      return result?.structured_output ?? result?.result ?? "";
    },
  },
};

export const TOOL_NAMES = Object.keys(TOOLS);

function installed(name, env = process.env) {
  return (env.PATH ?? "").split(delimiter).some((dir) => {
    try {
      const path = join(dir, name);
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

// On macOS `git` and `python3` are usually shims that look the real tool up
// through Xcode. A read-only sandbox cannot keep their cache, so every call
// repeats the lookup: 3.6 to 6.6 seconds measured, 0.3 with this variable.
// For reviewers only: the tests of a project may need the full Xcode.
const COMMAND_LINE_TOOLS = "/Library/Developer/CommandLineTools";
export function developerDir(env = process.env, platform = process.platform) {
  return platform === "darwin" && !env.DEVELOPER_DIR && existsSync(join(COMMAND_LINE_TOOLS, "usr", "bin", "git"))
    ? { DEVELOPER_DIR: COMMAND_LINE_TOOLS }
    : {};
}

function pick(names, env = process.env) {
  return Object.fromEntries(names.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));
}

// The arguments of a command a project configured, with the placeholders
// ({vars.component}, {workspace}, ...) the commit review fills in too.
export const commandArgs = (args, context) => (args ?? []).map((arg) => fillTemplate(String(arg), context));

// The environment of a command a project configured.
export function commandEnv(spec = {}, extra = {}) {
  return {
    ...SHELL_LEVEL,
    ...(spec.inheritEnv === true ? process.env : pick([...BASE_ENV, ...PROXY_ENV])),
    ...extra,
    ...Object.fromEntries(Object.entries(spec.env ?? {}).map(([name, value]) => [name, String(value)])),
  };
}

// The wrapper from the templates only hands the prompt over, which this module
// does itself. A project's own version may prepare more, and is run.
const WRAPPER = new URL("../../templates/envelope/worker.sh", import.meta.url);
function isTemplateWrapper(path) {
  try {
    return readFileSync(path, "utf8") === readFileSync(WRAPPER, "utf8");
  } catch {
    return false;
  }
}

// The tool a configured reviewer command calls, with the arguments it is
// given: `bash delivery/envelope/worker.sh reviewer -- codex exec ...` and
// `codex exec ...` alike. Null for a command this module does not know.
export function knownTool(spec, repoRoot) {
  const words = [spec.command, ...(spec.args ?? [])].map(String);
  const separator = words.indexOf("--");
  const wrapped = words.slice(0, Math.max(separator, 0)).some((word) => isTemplateWrapper(resolve(repoRoot, fillTemplate(word, { workspacePath: repoRoot }))));
  const own = wrapped ? words.slice(separator + 1) : words;
  const name = basename(own[0] ?? "");
  const known = (name === "codex" && own[1] === "exec") || (name === "claude" && own.some((word) => word === "-p" || word === "--print"));
  return known ? { name, command: own[0], args: own.slice(1) } : null;
}

// Which reviewer to use, in this order: the one asked for, the one the
// project configured (it decides who may see its code), then a tool on this
// machine: Codex before Claude Code, also when Codex writes the code. On the
// same three changes Claude Code found 1.
export function chooseReviewer({ repoRoot, asked = null, spec = null, env = process.env }) {
  const author = detectAgentSession(env)?.tool ?? null;
  const own = (name) => ({
    name,
    command: name,
    args: TOOLS[name].base,
    known: TOOLS[name],
    spec: {},
    sameAsAuthor: TOOLS[name].author === author,
  });
  if (asked) {
    if (!TOOLS[asked]) {
      throw new Error(`--reviewer must be ${TOOL_NAMES.join(" or ")}; configure any other tool as workers.reviewer`);
    }
    if (!installed(asked, env)) {
      throw new Error(`${asked} is not installed on this machine`);
    }
    return own(asked);
  }
  if (spec) {
    const tool = knownTool(spec, repoRoot);
    return tool
      ? { ...own(tool.name), command: tool.command, args: tool.args, spec }
      : { name: basename(spec.command), command: spec.command, args: (spec.args ?? []).map(String), known: null, spec, sameAsAuthor: false };
  }
  const name = TOOL_NAMES.find((candidate) => installed(candidate, env));
  return name ? own(name) : null;
}

// The command line, environment and input for one review.
export function reviewCommand(reviewer, { change, prompt, promptPath, answerPath, schema, schemaPath, dir, workspacePath, vars }) {
  const own = commandArgs(reviewer.args, { step: "review", worker: "reviewer", workspacePath, promptPath, vars });
  if (reviewer.known) {
    return {
      args: [...without(own, reviewer.known.sets), ...reviewer.known.flags(own, { schema, schemaPath, answerPath, dir })],
      env: commandEnv(reviewer.spec, { ...developerDir(), ...pick(reviewer.known.env) }),
      input: prompt,
    };
  }
  return {
    args: own,
    env: commandEnv(reviewer.spec, { ...developerDir(), BUILDBEAT_PROMPT: promptPath, BUILDBEAT_OUTPUT: answerPath, BUILDBEAT_INPUT: JSON.stringify({ step: "review", base: change.base, commit: change.commit }) }),
    input: "",
  };
}

export function readAnswer(reviewer, { answerPath, said, ...how }) {
  // What a command merely printed is not its answer.
  if (!reviewer.known && !existsSync(answerPath)) {
    throw new Error("the command wrote no answer to BUILDBEAT_OUTPUT");
  }
  const raw = reviewer.known ? reviewer.known.answer({ answerPath, said }) : readFileSync(answerPath, "utf8");
  return parseAnswer(raw, how);
}

function parseJson(raw) {
  if (typeof raw !== "string") {
    return raw;
  }
  // A tool without a fixed output shape may wrap the object in prose.
  for (const candidate of [raw, /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(raw)?.[1], raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)]) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === "object") {
        return value;
      }
    } catch {
      // try the next reading
    }
  }
  throw new Error("the answer is not JSON");
}

const isText = (value) => typeof value === "string" && value.trim() !== "";

// A configured command may still answer the way `review --work` asks for:
// { findings: [{ severity, summary, scope }] }. Such a list is complete each
// time and says nothing about earlier findings by number.
function parseFindings(findings, clean) {
  const rows = findings.map((raw) => {
    const { ok, finding, error } = normalizeFinding(raw);
    if (!ok) {
      throw new Error(error);
    }
    const blocking = ["P0", "P1"].includes(finding.severity) && !isPreExisting(finding);
    return { blocking, item: { file: finding.file ?? "", line: finding.line ?? null, problem: clean(finding.summary), when: "", fix: "" } };
  });
  return {
    previous: null,
    mustFix: rows.filter((row) => row.blocking).map((row) => row.item),
    minor: rows.filter((row) => !row.blocking).map(({ item: { file, line, problem } }) => ({ file, line, problem })),
  };
}

// Checks the answer once, here, and returns strict types. `previous` maps the
// number of an earlier finding to the verdict on it, or is null when the
// answer lists everything that is wrong now instead. `clean` takes out what a
// project wants kept out of its logs.
export function parseAnswer(raw, { again = false, root = "", clean = (text) => text } = {}) {
  const answer = parseJson(raw);
  if (answer.status !== undefined && answer.status !== "succeeded") {
    throw new Error(`the reviewer answered: ${String(answer.status).slice(0, 80)}`);
  }
  if (Array.isArray(answer.findings) && answer.must_fix === undefined) {
    return parseFindings(answer.findings, clean);
  }
  const rows = (name, fields) => {
    const value = answer?.[name];
    if (!Array.isArray(value)) {
      throw new Error(`the answer has no ${name} list`);
    }
    return value.map((row) => {
      const missing = fields.find((field) => !isText(row?.[field]));
      if (missing) {
        throw new Error(`an entry of ${name} has no ${missing}`);
      }
      const path = isText(row.file) ? row.file.trim().replace(`${root}/`, "").replace(/^\.\//, "") : "";
      return {
        file: path,
        line: Number.isSafeInteger(row.line) && row.line > 0 ? row.line : null,
        ...Object.fromEntries(fields.map((field) => [field, clean(row[field].trim())])),
      };
    });
  };
  const previous = again && Array.isArray(answer?.previous) ? answer.previous : [];
  return {
    previous: new Map(
      previous
        .filter((row) => Number.isSafeInteger(row?.id) && typeof row.fixed === "boolean")
        .map((row) => [row.id, { fixed: row.fixed, note: isText(row.note) ? clean(row.note.trim()) : "" }]),
    ),
    mustFix: rows("must_fix", ["problem", "when", "fix"]),
    minor: rows("minor", ["problem"]),
  };
}
