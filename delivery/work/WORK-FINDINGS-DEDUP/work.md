# 修复 findings 账本去重导致的 scope 升级漏拦与审查锚点重复输出

## Goal

最小范围修复 `review-findings.jsonl` 写侧去重与读侧聚合中的两处实质缺陷（场景 A 与场景 C），同时保持账本向后兼容与历史格式可读：
- 场景 A：同一指纹从 `pre_existing` 升级为 `new`（或未写 `scope`）时在写侧补记一行，避免 `verify-only` 策略、`check --ready`、概览与指标漏拦或漏计；
- 场景 C：`buildAnchor` 与概览待处理清单按 `fingerprint` 聚合去重，同一指纹在审查输入和待处理清单中仅占一个位置，保留最新状态与有效裁决（同时完整保留账本内的重提历史）。

## Why now

- ref: https://github.com/HaiYangBG1/BuildBeat/issues/171

2026-12-21 维护模式拍板决定保留 `#171` 仅修场景 A 与场景 C，不改每轮出现记录的落账方式（场景 B 不修，保持现状）。

## Facts checked (2026-12-21, on `181c7db`)

- Confirmed: `src/runtime/findings.js:230-238`（`recordReviewFindings`）仅按 `known.has(fingerprint) && !dismissed` 跳过写入，未区分既有行是否全为 `pre_existing`，导致同文案由 `pre_existing` 升级为 `new` 时被跳过，账本只留 `pre_existing`。
- Confirmed: `src/policy/policy.js:164-181`（`earlierFindings`）与 `src/runtime/ready.js:332-340`（PR 模式 `check --ready` 的 `verify-only` 路径）均直接读 `review-findings.jsonl` 判断是否存在未裁决的非 `pre_existing` 阻断项，受场景 A 影响会漏拦。
- Confirmed: `src/runtime/findings.js:293-317`（`buildAnchor`）直接映射所有 `kind === "finding"` 行并 `slice(-ANCHOR_CAP)`，未按 `fingerprint` 去重，驳回重提或升级后同一指纹占多个位置并挤占 50 条上限。
- Confirmed: `src/runtime/overview.js:324-330, 492-501`（`openFindings` 与 `row.findings`）未按 `fingerprint` 聚合去重，同一指纹出现多行时会在待处理清单或 `pre-existing` 分组重复展示。

## Scope

In:
- `src/runtime/findings.js`：
  - `recordReviewFindings`：追踪已有非 `pre_existing` 记录的指纹集合；当未裁决（或已接受）的同一指纹此前仅有 `pre_existing` 行、新报出为非 `pre_existing` 时补记一行，其余去重规则不变。
  - 新增 `latestFindingsByFingerprint(rows)` 聚合辅助：按账本顺序对每个 `fingerprint` 聚合唯一最新条目（保留最新出现顺序与非 `pre_existing` 升级后的 `scope`，不因旧行覆盖新状态）。
  - `buildAnchor`：使用按 `fingerprint` 去重后的最新条目列表，再截取最近 `ANCHOR_CAP`（50）条，每条携带最新有效裁决。
- `src/runtime/overview.js`：`openFindings` 与 `row.findings` 使用 `latestFindingsByFingerprint` 按问题（指纹）聚合，使概览与待处理清单无重复条目且无升级残留幽灵 `pre_existing` 项。
- `tests/findings.test.js`（及 `tests/pr-workflow.test.js` / `tests/ready.test.js`）：补齐场景 A、C、对照组、历史格式读取、裁决后重提、超过 `ANCHOR_CAP` 摘要容量，以及 PR 模式 `check --ready` 仅验证路径与本地 `mergeChecks` 一致性的自动化回归测试。
- `CHANGELOG.md`：`## Unreleased` 记录 `#171` 修复。

Out:
- 不修场景 B（同文案原话重报不改变跨轮落账方式）。
- 不修改 `docs/SPEC-0001-events-v1.md` 冻结台账格式。
- 不做 `#178` 提示词调整或 `#181` 文档改版（各自独立分支与 PR）。

## Decisions before starting

- 账本写侧保持追加语义（不改写历史行），完整保留重提与升级历史；读侧通过 `latestFindingsByFingerprint` 统一按指纹聚合视图。
- 若一个指纹在账本中既出现过非 `pre_existing` 又在重提时出现 `pre_existing`，聚合结果保留已升级的非 `pre_existing` 语义（fail-closed，防止未裁决新增问题被后续重提静默降级）。

## Acceptance

Checked by machine:
- 全量仓库门禁通过：`npm test && npm run check:docs && npm run test:envelope && npm run test:plugin && npm run test:pack-firstrun && npm run pack:check` 与 `git diff --check`。
- 自动化回归覆盖：
  - 场景 A（`pre_existing` → `new` 升级）：`mergeChecks`（`verify-only`）返回 `WAIT_HUMAN`，`status` 概览（`openFindings` 与唯一 `findings` 清单）及 `status --metrics` 同步体现；对照组（首轮即未裁决 `new` P1）行为一致。
  - 场景 C（驳回后重提）：账本保留重提历史，`buildAnchor` 同一指纹仅占一个位置并携带有效 `dismiss` 裁决；超过 50 条摘要容量时保留最新 50 个唯一指纹而不被重复项挤占。
  - 历史格式（缺少 `file`/`line`/`category`/`scope`/`anchorFingerprint` 字段的旧账本行）读取正常。
  - PR 模式 `check --ready` 的 `verify-only` 路径对上述未裁决升级阻断项与本地 `mergeChecks` 判定一致（均拒绝放行）。

Confirmed by a person:
- 审阅 `buildbeat review` 独立只读审查结果与测试证据，决定是否批准、推送并开 PR。

## Implementation plan

1. 提交并接受本 `work.md`。
2. 在 `src/runtime/findings.js` 与 `src/runtime/overview.js` 实现写侧升级补记与读侧按指纹聚合去重。
3. 补充自动化回归测试并更新 `CHANGELOG.md`。
4. 跑完仓库全量验证门禁并执行 `buildbeat review --repo . --work WORK-FINDINGS-DEDUP`。

## Stop conditions

- 若发现任何既有测试预期与本单修复冲突且涉及语义取舍，停下请所有者确认。
- 独立审查连续 3 轮触发 `stop:` 时停下交人裁决。
