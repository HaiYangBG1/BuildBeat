// Loaded before every test file (package.json "test"): decisions now record
// whether they came from an AI session by reading the host's markers, so a
// suite run inside an AI coding tool must not inherit them. Tests that cover
// detection pass their own environment.
import "./real-git.js";

// These tests launch nested CLI fixtures, often inside a verifier that
// already holds the host slot. Scheduling tests opt back in in a private home.
process.env.BUILDBEAT_VERIFY_SCHEDULER = "external";

for (const name of ["CLAUDECODE", "CODEX_SANDBOX", "CODEX_THREAD_ID", "AI_AGENT", "BUILDBEAT_ACTOR"]) {
  delete process.env[name];
}
