// Imported by no-agent-env.js (npm test) and review.js (a test file run on its
// own): tests run Git itself, not a launcher that comes first on the PATH. One
// suite starts it thousands of times, and a launcher (Apple's, or a wrapper a
// developer installed) costs more than most of the commands. The tests only
// touch repositories they make themselves.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

const dir = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
if (existsSync(join(dir, process.platform === "win32" ? "git.exe" : "git")) && !process.env.PATH.split(delimiter).includes(dir)) {
  process.env.PATH = `${dir}${delimiter}${process.env.PATH}`;
}
