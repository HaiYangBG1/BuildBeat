# BuildBeat Claude Code plugin

After changing code, have another AI review it before the pull request. This plugin has a Claude Code session run `buildbeat review` on the current branch: a read-only review by an AI that did not write the change and the project's tests, at the same time, with what has to be fixed reported in plain words. Where a project asks for review evidence, it also guides the full flow for a commit (`work.md` & `accept`, `review --work`, ruling on blocking findings, `check --ready`) and local approval (`approval: local`).

## Install and use

```text
/plugin marketplace add HaiYangBG1/BuildBeat
/plugin install buildbeat@buildbeat-plugins
/buildbeat:buildbeat
```

For a local source checkout, replace the marketplace address with its absolute path. Invoke `/buildbeat:buildbeat` in the target project, or say "review this". See [Review the current branch yourself](docs/guide/14-self-review.en.md), [Using BuildBeat with GitHub Issues and Pull Requests](docs/guide/13-github-pr.en.md) for `approval: pr` projects, or [Decisions & Evidence](docs/guide/07-approval-guide.en.md) for `approval: local`.

The plugin supplies the Skill, templates, and documentation. Install the `@haiyangbg/buildbeat` runtime separately (following the [main README](https://github.com/HaiYangBG1/BuildBeat/blob/main/README.en.md)) to run reviews; without the runtime, see [Skill and project files only](docs/guide/12-without-runtime.en.md). Check that it is there with `buildbeat --version`.

## Packaging boundary

This directory is the self-contained marketplace boundary for the `buildbeat` plugin. Its `SKILL.md`, templates, example project, reference docs, lessons, changelog, and license are repository-relative symbolic links to the canonical files at the marketplace root.

Claude Code dereferences links whose targets remain inside the same marketplace when it copies a plugin into its versioned cache. The installed plugin therefore contains regular cached files and does not depend on the source checkout at runtime. Keep these links relative and inside this repository; do not replace them with paths outside the marketplace. This boundary follows the official [plugin reference](https://code.claude.com/docs/en/plugins-reference) and [marketplace guide](https://code.claude.com/docs/en/plugin-marketplaces).

The root [`SKILL.md`](SKILL.md) is auto-discovered as the plugin's single skill. Its stable invocation is `/buildbeat:buildbeat`.
