# 同一仓库的几个 git worktree 也只跑一轮审查

## 目标

"一个仓库同一时间只跑一轮审查"对 git worktree 也成立：同一个仓库开了几个 worktree，在其中一个送审时，另一个再送审会马上收到"这个仓库已有一轮在跑"，不会两轮同时占满本机。

## 起因

Issue #149（2026-12-04，一个真实项目的反馈）：几个 AI 会话各开一个 worktree 并行做事，送审经常撞在一起；验证里的真浏览器测试在两轮同时跑时超时，11-24～12-04 的 317 轮里 25 轮是验证失败或被中断。所有者 2026-12-05：「一个一个来，都解决」。

- follows: WORK-STALE-LOCKS
- ref: #149

## 已核实的现状（2026-12-05，`feb5ec1`）

**已确认**

- 所有锁都放在 `<repoRoot>/.buildbeat/runtime/locks/<id>.lock`（`src/workspace/workspace-manager.js:45-47`），`repoRoot` 是 `--repo` 指的那个检出，所以每个 worktree 各有一套锁。
- 送审先拿名为 `active-run` 的锁，拿不到就报 `another review is running in this repository`（`src/runtime/orchestrator.js:59-84`）。
- 改仓库共享 Git 状态（`worktree add/remove`、建删分支、`.git/config`）时拿 `@repo-git` 锁（`src/workspace/workspace-manager.js:220-243`）。它保护的是所有 worktree 共用的 `.git`，现在也按检出放，两个 worktree 仍可能同时改 `.git/config`。
- 每轮自己的锁（`<RUN>.lock`）和运行记录（`.buildbeat/runtime/runs/`）都在检出里，只和本检出的记录配套。
- 文档写的是"一个仓库同一时间只跑一轮审查"（`docs/guide/02-workflow-guide.md:19`、`docs/guide/09-security-boundaries.md:14`）。
- `src/runtime/hooks.js:71` 已经用 `git rev-parse --git-common-dir` 找各 worktree 共用的 Git 目录。

## 范围

做：

- `active-run` 和 `@repo-git` 两把锁改放到各 worktree 共用的 Git 目录下：`<git-common-dir>/buildbeat/locks/`。不是 Git 仓库时（只有测试会这样）仍放在检出里。
- 每轮自己的锁不动。
- 测试：两个 worktree 一个占着锁，另一个送审被拒；`@repo-git` 也是共用的；锁的主人死了照旧能接管。
- 文档两处写明 worktree 算同一个仓库，CHANGELOG 记一条。

不做：整机名额（Issue 里的 `workers.verifier.slot`），见待拍板 2；排队等待，见待拍板 1。

## 开工前待拍板

接受即按推荐做；要改哪项直接说。

| # | 问题 | 推荐 | 另一种做法与后果 |
|---|---|---|---|
| 1 | 仓库忙时第二轮怎么办 | 和现在一样马上报错并说明谁占着，会话稍后再送 | 原地排队等：会话的宿主多半有超时，等久了被宿主杀掉，反而留下半截运行 |
| 2 | 要不要加整机名额 `workers.verifier.slot` | 这次不加。Issue 里撞车的是同一个仓库的 worktree，改锁位置就够了；不同仓库抢机器时再说 | 一起加：多一个配置键、多一处跨仓库的锁，要单独设计排队时间怎么记 |
| 3 | 共用锁放哪 | `<git-common-dir>/buildbeat/locks/`：每个 worktree 都找得到，不会被提交，主检出删了也还在 | 放主检出的 `.buildbeat/runtime/locks/`：裸仓库没有主检出，主检出被删就找不到 |

升级提示：新旧版本的锁位置不同，同一仓库里新旧版本同时送审互相看不见，CHANGELOG 写明各会话一起升级。

## 验收

机器检查，过全套门禁（`delivery/run-config.yaml` 的验证命令）。新测试覆盖：

- 在 worktree A 里拿着 `active-run`，在同一仓库的 worktree B 里送审：被拒，报错是 `another review is running in this repository; held by …`，B 里没留下运行记录和检出。
- A 放锁后 B 送审通过。
- `@repo-git` 在两个 worktree 里落在同一个目录。
- 锁的主人进程已不在时，另一个 worktree 能接管（沿用 WORK-STALE-LOCKS 的规则）。
- 每轮自己的锁仍在检出里。

只有人或线上能确认：真实项目几个 worktree 并行送审时不再撞车。

## 实施计划

1. `workspace-manager.js` 给锁加"仓库级"位置，orchestrator 的 `active-run` 和 `@repo-git` 用它。
2. 改测试、加测试。
3. 改文档和 CHANGELOG，跑门禁，送审。

## 停止条件

- 发现运行记录或别的状态也必须跨 worktree 共享才能保证"一轮"：范围变大，停下问。
- 改动会让旧版本留下的锁卡死新版本。
