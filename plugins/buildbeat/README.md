# BuildBeat Claude Code plugin

Independent read-only AI review and real test verification for committed changes (maintenance mode). This plugin guides Claude Code sessions through BuildBeat's four-step PR review flow (`work.md` & `accept`, `review`, ruling on blocking findings, and `check --ready`) without requiring `result.md` or close-out when Issues and PRs track requirements and merge approvals. All existing local-approval (`approval: local`), close-out, tracing, and release-readback flows remain supported via the guides.

## Install and use

```text
/plugin marketplace add HaiYangBG1/BuildBeat
/plugin install buildbeat@buildbeat-plugins
/buildbeat:buildbeat
```

For a local source checkout, replace the marketplace address with its absolute path. Invoke `/buildbeat:buildbeat` in the target project to run verification, independent read-only review, and readiness checks. See [Using BuildBeat with GitHub Issues and Pull Requests](docs/guide/13-github-pr.en.md) for `approval: pr` projects, or [Decisions & Evidence](docs/guide/07-approval-guide.en.md) for `approval: local`.

The plugin supplies the Skill, templates, and documentation. Install the `@haiyangbg/buildbeat` runtime separately (following the [main README](https://github.com/HaiYangBG1/BuildBeat/blob/main/README.en.md)) to run commit verification, independent read-only review, and `check --ready`; without the runtime, see [Skill and project files only](docs/guide/12-without-runtime.en.md). Check runtime availability with `buildbeat --version` and `buildbeat check --repo .` in the target project.

## Packaging boundary

This directory is the self-contained marketplace boundary for the `buildbeat` plugin. Its `SKILL.md`, templates, example project, reference docs, lessons, changelog, and license are repository-relative symbolic links to the canonical files at the marketplace root.

Claude Code dereferences links whose targets remain inside the same marketplace when it copies a plugin into its versioned cache. The installed plugin therefore contains regular cached files and does not depend on the source checkout at runtime. Keep these links relative and inside this repository; do not replace them with paths outside the marketplace. This boundary follows the official [plugin reference](https://code.claude.com/docs/en/plugins-reference) and [marketplace guide](https://code.claude.com/docs/en/plugin-marketplaces).

The root [`SKILL.md`](SKILL.md) is auto-discovered as the plugin's single skill. Its stable invocation is `/buildbeat:buildbeat`.
