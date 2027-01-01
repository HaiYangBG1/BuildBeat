# 接入验证命令和审查工具

[English](04-adapter-guide.en.md)

验证者和审查者都是配置里的一条命令，同时在这个提交的两份临时检出里运行，看不到对方装的依赖和写的文件。模型、鉴权和能力由你用的工具提供。随包的 `templates/envelope/worker.sh` 把提示词作为最后一个参数交给审查工具，并把它的输出交回；换工具只改 `--` 后面的命令。

运行时交给命令的：

- `BUILDBEAT_INPUT`：JSON，含工作编号、步骤、工作说明的路径和摘要（`workArtifact`）、起点提交（`base`）、上次审查过的提交和历史裁决。
- `BUILDBEAT_PROMPT`：本轮提示词文件（只给审查者）。
- `BUILDBEAT_OUTPUT`：审查者把报告写到这里。
- `BUILDBEAT_SCREENSHOT_DIR`：验证命令写截图的目录（配置了截图时）。

验证者只看退出码和日志：0 是通过，75 是环境没准备好，其他非零是这个提交没过。

环境变量默认只带 `PATH HOME LANG LC_ALL TMPDIR TERM USER SHELL`；`env` 列出要额外带进去的，`inheritEnv: true` 全部继承。macOS 上装了 Command Line Tools、本机又没设 `DEVELOPER_DIR` 时，审查者还会带上指向它的 `DEVELOPER_DIR`，免得只读沙箱里每次 `git` 都重新查找工具；审查者自己要跑 `xcodebuild` 这类完整 Xcode 的工具，或者要用本机设的值，就在 `workers.reviewer.env` 里写上 `DEVELOPER_DIR`。`check` 会打印每条命令实际拿到的环境。HOME 下的文件不在这层隔离之内。

不写 `timeoutMs` 时，验证最多跑 60 分钟，审查最多 20 分钟；要更久就写上，单位毫秒。到了时限、按了 Ctrl+C、送审进程被杀，这条命令和它启动的进程都会停掉：先发 SIGTERM，3 秒后还在就强制结束。命令跑完了还留在后台的进程也一样，不会留给下一步用。自己转成守护进程、脱离出去的停不到。

验证命令卡死不用等到时限：连续 5 分钟没有输出、没有进程启动或结束、几乎不用 CPU，就停掉，日志末尾写明当时还有哪些进程、在跑哪个脚本。确实要安静地等更久的（比如等一台别处的机器，或者脚本自己隔几秒做一次很短的检查、什么也不打印），写 `workers.verifier.stallMs`，单位毫秒；写 0 关掉。审查者没有这一条，它等模型回答时看起来也是这样。Windows 上、以及读不到进程信息的机器上只看时限。

超时、卡死、崩溃、报告读不懂、exit 75 都记为工具故障，这一轮 `CANCELLED`。

哪些工具真的跑通过，要各自验证；脚本化的审查者只能证明流程接得上，不能证明真实模型的能力。

自查（`buildbeat review` 不带 `--work`）用的也是这里配的两条命令，没配也能跑：审查用本机的 Codex 或 Claude Code，见[自查当前分支](14-self-review.md)。

## 本机内存紧张时

同一台机器、同一用户主目录下的自查、送审和 `--test` 共用名额。一条验证命令占一个名额，内部怎样并发仍由项目决定。每满 16 GiB 给一个名额，至少一个、至多四个。可用内存低于总量的八分之一与 2 GiB 中的较小值，或 macOS 报内存压力警告或严重时，暂停启动新测试。已经运行的测试照常执行，只读审查不占名额。其他进程和直接运行的测试不受控制。

macOS 读取系统压力等级与可用百分比，Linux 读取 MemAvailable，并在 Node 可提供时考虑进程内存上限和余量。其他平台使用 Node 的可用内存数据。读不到时保守地用一个名额。名额保存在用户主目录的 `.buildbeat/runtime/locks` 下，按主机区分，进程退出后可回收。

等待时每两秒重查一次，最多等 30 分钟，和原有单仓锁分开计时。测试命令启动后才计执行和卡死时限。等待超时或名额目录无法写入时，自查报告没有结果，送审记为 `CANCELLED`。容量恢复后可重跑。已有外部调度器或在验证命令里嵌套调用 BuildBeat 时，可以只给内层命令设置 `BUILDBEAT_VERIFY_SCHEDULER=external`，让外层管理名额，项目验证仍须执行。

## 测试要跑很久

验证命令每次送审都跑。审查通常两三分钟就完，全套测试要更久时，等的就是测试；合并前的 CI 再跑一遍，同一套就测了两次。CI 里全套测试是合并或上线的必过项时，送审只跑和改动有关的，全套留给 CI：

```yaml
workers:
  verifier:
    command: bash
    args:
      - scripts/verify-changed.sh
    deferred:
      - name: 全套测试
        where: 合并前的 CI（必过）
```

`BUILDBEAT_INPUT` 是一段 JSON，`base` 是这份改动的起点，`commit` 是被审的提交，正式送审和自查都有。脚本用它们选测试；早先的版本在正式送审时不给 `base`，没有就跑全套：

```bash
set -euo pipefail
base="$(node -p 'JSON.parse(process.env.BUILDBEAT_INPUT).base ?? ""')"
[ -n "$base" ] || exec npm test
changed="$(git -c core.quotePath=false diff --name-only --no-renames "$base" HEAD)"
```

- 改到的测试文件，加上改到的代码对应的测试。改到依赖、公共配置、测试工具，或者认不出对应哪些测试时，跑全套，不要当成没有要测的。
- 会漏掉连带影响：别处的测试坏了，要到 CI 才知道，那时再修、再送审一次。
- CI 没有必过的全套测试，就别这样配，送审照跑全套：否则没有一处完整测过。

先看全套测试本身能不能变快：每个用例都重建一遍的数据库、只开一两个并发的测试，改那里两边都省。

## 只有一个 AI 工具，或者先不配审查

审查要的是另开一个没参与写代码的只读会话，不是另一家的产品。你正在用的那个工具，无头运行一次就是一个新会话，就能当审查者。

**先不配审查也行。** 配置里不写 `workers.reviewer`，`buildbeat review --repo . --work <ID>` 只跑验证，过了照常停下等人决定，批准照常能做。这一轮记的是只验证的流程（`verify-only`）；送审输出、`status`、批准结果和 `history --path` 都标着"verified, not reviewed"，不会被说成审过了。这项工作以前的审查提出过的 P0、P1，只要还没被人驳回，都拦着只验证提交的批准，已经修好的也一样：没人审过这个提交，就由人逐条看过再驳回，不会因为去掉审查者就放过。以后想审，补上 `workers.reviewer` 就行。

仅验证通过后，`status --work <ID>` 用 `dismissal required` 标出仍需逐条裁决的指纹，`--json` 中对应条目带 `requiresDismissal: true`，`openFindings` 统计这些指纹。`not raised again` 只表示上一次审查没有再报告该项。`--pr-body` 在 `Open blocking` 下列出同一批问题。

**给任意工具配审查命令：**

1. 找到它的命令行。有的工具把命令行装在桌面应用里，不在 PATH 上（比如 WorkBuddy 在 `/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`），配置里写完整路径就行。命令行要单独登录的，先在终端里登录一次。
2. 看它的 `--help`，找两样：无头运行（通常叫 `-p`、`--print`、`exec`），只读或只放行查看类命令的开关。`worker.sh` 把提示词作为最后一个参数交给它，所以它要能从最后一个参数读提示词。
3. 写进 `workers.reviewer`，只改 `--` 后面的部分，再跑 `buildbeat check --repo .`：工具找不到会报出来。
4. 送审一次，看是不是交回了报告。没交报告、报告读不懂、动了文件，这一轮都是 `CANCELLED`，不会被当成审过。

几种常见写法，参数以各工具当时的 `--help` 为准：

| 工具 | `--` 后面写什么 | 实测 |
|---|---|---|
| Codex | `codex exec -s read-only` | 本仓一直在用 |
| Claude Code | `claude -p --tools Read,Grep,Glob,Bash --allowedTools Read Grep Glob "Bash(git diff:*)" "Bash(git log:*)" "Bash(git show:*)" "Bash(printenv:*)" --permission-mode dontAsk` | 自查实测过，送审没实测 |
| WorkBuddy | 它自带的 `codebuddy`（完整路径见上），参数同 Claude Code 一行 | 没实测 |
| Cursor | `cursor-agent -p --mode ask` | 没实测 |
| Gemini CLI | `gemini --approval-mode plan -p` | 没实测 |

YAML 里每个参数写一行，例如 Claude Code 那一行写成：

```yaml
  reviewer:
    command: bash
    args:
      - delivery/envelope/worker.sh
      - reviewer
      - --
      - claude
      - -p
      - --tools
      - Read,Grep,Glob,Bash
      - --allowedTools
      - Read
      - Grep
      - Glob
      - Bash(git diff:*)
      - Bash(git log:*)
      - Bash(git show:*)
      - Bash(printenv:*)
      - --permission-mode
      - dontAsk
```

**用同一个工具审，弱在哪：** 新上下文、只读、真实验证命令这三样都有；但写和审是同一个模型，盲点更可能重合。有两个工具时，仍然推荐换一个来审。工具自己没有只读开关时，运行时只兜得住"改了文件"（这一轮作废），兜不住它读本机别的文件。

**工具没有命令行无头模式**（只有编辑器里的聊天窗口）：先不配审查、只跑验证；或者用[只用 Skill 和项目文件](12-without-runtime.md)的方式。两种都不能说做过独立审查。
