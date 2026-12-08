# 送审从哪算起，会话挪不动

## 目标

一项工作的改动从它的 work.md 第一次提交算起，会话不能靠改 work.md 或配置把已经写的代码挪到检查范围外；送审用的配置必须就在被审的提交里。合进来的主线改动不再算到这项工作头上。

## 起因

所有者 2026-12-08 评审迭代方案时发现：范围检查从"起点提交"算，而会话能自己挪起点，所以别的硬边界都立不住。所有者看过推荐做法后说「开始做第三步」。

- related: WORK-SCOPE-RENAMES
- related: WORK-REVIEW-LATER-ROUNDS

## 已核实的现状（2026-12-08，`c16d592`）

**已确认**

- 起点是工作配置里的 `base`，没写就是最后一次改 work.md 的提交（`src/cli/run.js:574-578`）。`base` 写哪个提交都收；写完代码再改一次 work.md，之前的改动就出了范围。实测：越界改 500 行登录代码，再把起点挪到后面，范围检查放行。
- 范围检查和审查者都只看起点之后的差异（`src/runtime/orchestrator.js:581-600`、`templates/envelope/prompts/reviewer.md:3`），所以挪起点同时绕过两者。
- 配置从工作目录的磁盘上读，没提交也生效（`src/cli/review-config.js:269-285`）。临时放宽 `allowedPaths`、关截图、换验证命令都不留痕迹。
- work.md 和代码放在一个提交里很常见（六个项目 175 项工作里有 28 项），现在这样的代码除非自己写 `base`，否则不在检查范围里。
- 差异是两个提交的整棵树相比：分支里合并过主线，别人的改动也会算进来。
- 六个真实项目在 6.0 之后留下的 1000 次送审回放过（主线按送审当时的推算）：新规则没有一次会拒绝原来的 `base`，也没有一次新报越界，其中 486 次配了 `allowedPaths`。59 次的起点因为后来又改 work.md 往后挪过。大多数项目把 `base` 写成 work.md 之前的主线提交，新规则照收。
- 有一个项目在服务器上换过默认分支，本机 `origin/HEAD` 还指着旧的；在那里要先跑 `git remote set-head origin --auto`，主线才认得对。
- 有一个项目用 `.git/info/exclude` 把 `delivery/` 排除在 Git 外，项目配置没提交过；新规则会拒绝它送审，要先 `git add -f` 提交配置。

**待核**

- 各项目升级后有没有被误拒：升级时由所有者看。

## 范围

做：

- 起点改成 work.md 第一次提交（夹带的代码也算），`base` 只能往前挪，或指向主线上已有的提交；主线上已有的改动不算。
- 送审前比对两份 `run-config.yaml` 和被审提交里的是否一致，不一致就拒绝；`check` 提醒。
- `status` 的现状比对跟着调整：现状后来重新核实过的，不因为起点变早而报"变了"。
- 指南（中英）、Skill、配置样板和 CHANGELOG。

不做：

- 不加配置键，不改台账格式和审查提示词。
- 不管提示词文件有没有提交；真发生过改弱提示词蒙混过审再说。
- 第 2 轮起的增量（`lastReviewed.range`）里夹着主线改动的情况不动，610 个后续轮里有 11 个。
- 不防存心造假（改写提交历史、伪造远端分支）；范围检查本来就不替代沙箱和服务端保护。
- 不发版，不改别的项目。

## 开工前待拍板

接受即按推荐做。

| # | 问题 | 推荐 | 另一种做法与后果 |
|---|---|---|---|
| 1 | 起点怎么算 | 从 work.md 第一次提交算，那个提交里夹带的代码也算，主线上已有的改动不算；`base` 只能往前挪，或指向主线上已有的提交 | 从和主线分叉的地方算：叠放的分支会把下面几层也算进来，误报越界 |
| 2 | 配置和谁比 | 和被审的那个提交比，没提交、没进 Git、删了都拒绝 | 只和当前 HEAD 比：可以提交一份放宽的配置、审上一个提交、再把配置丢掉 |
| 3 | 主线是哪个 | 远端默认分支（`origin` 优先），没有远端用本机的 `main` 或 `master`；认不出就全算 | 加一个配置键：多一处会话能改的地方 |
| 4 | 主线已经包含被审的提交（先推了再审） | 从 work.md 第一次提交全算 | 当成没有改动：先推后审就能绕过 |
| 5 | 下面没合并的那层和主线改了同一个文件、又合到一起 | 这项工作的提交没碰过它就不算；只在合并提交里手改它的查不出 | 算：常改的文件（CHANGELOG 之类）次次误报 |

对外可见的原文：

- 送审：`reviewing <短号> as <RUN> (changes since <短号>, without those already on <主线>)`，没有主线改动要排除时和原来一样。
- 配置没提交：`error: <文件> differs from the version in commit <短号>; commit the change or undo it, then review again`，两份都不一致时是 `<文件> and <文件> differ from …`。
- `base` 不收：`error: base: <短号> in <工作配置> would leave out changes of this work, which starts at <短号>, the commit that first added its work.md; remove base:, or name a commit before that`，有主线时接 ` or one already on <主线> (if that is not the mainline: git remote set-head <远端> --auto)`。
- `check`：`warning: <文件> is not committed as it is here; review refuses it until it is`，不影响退出码。

## 验收

机器检查，过全套门禁（`delivery/run-config.yaml` 的验证命令），并有测试盖住：

- 越界改动后在配置里写 `base: HEAD~1`，提交或不提交，送审都不通过。
- 项目或工作的 `run-config.yaml` 改了、新加、删了没提交，或被 Git 忽略，送审被拒并说明是哪个文件。
- 写完代码再改 work.md，之前的改动仍在检查范围里；和 work.md 一起提交的代码也在。
- 前一半已经合进主线的工作，从主线接着算。
- 分支里合并过主线，别人的改动不算越界（含和自己改了同一目录的）；自己的越界改动、撤掉别人的改动仍算。
- 叠放的分支，下面几层的改动不算越界，合并过主线、下层被压成一个提交合并后也一样。
- 主线不叫 `main`、本机主线落后远端、没有远端的仓库，都能算对。

只有人或线上能确认：各项目升级后照常能送审。

## 实施计划

1. 新建 `src/runtime/work-start.js` 算起点，`review` 和范围检查改用它。
2. 送审前比对配置，`check` 加提醒；调整现状比对。
3. 补测试，改指南、Skill、样板和 CHANGELOG。
4. 跑门禁，送审。

## 停止条件

- 真实项目里有平常的做法会被新规则拒绝，而且没有一句话能说清的出路。
- 要改台账格式或加配置键才做得到。
