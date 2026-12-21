# Skills

[Skills](../.claude/skills/) describe reusable workflows. [Specs](./SPECS.md)
describe the feature being designed. Cursor commands live in
[.cursor/commands](../.cursor/commands/).

## Adding a skill

- Keep each workflow in its own directory with a `SKILL.md` entry point.
- Set the YAML `name` to the directory name. Describe what the skill does
  and when it applies in `description`.
- Explain prerequisites, write permissions, failure handling, and validation.
- Keep bundled scripts auditable and pin their dependencies. Use relative
  links and check that the frontmatter parses and linked files exist.

## Built-in Spec-Kit Skills

The following skills are provided by the spec-kit integration:

| Skill | Command | Description |
|-------|---------|-------------|
| Specify | `/speckit.specify` | Create/update a feature spec from natural language |
| Plan | `/speckit.plan` | Generate an implementation plan from a spec |
| Tasks | `/speckit.tasks` | Generate an executable task list from a plan |
| Implement | `/speckit.implement` | Execute tasks from tasks.md |
| Constitution | `/speckit.constitution` | Create/update the project constitution |

For other workflows, see the [repository skills](../.claude/skills/README.md).

## Sourcing Public Skills

Public skills are available from community registries. Before adopting any public skill:

1. **Review the skill source** — read every line including bundled scripts
2. **Check for version pinning** — skills referencing external resources must pin versions
3. **Security scan** — run the skill through a security scanner for embedded scripts/binaries
4. **Log adoption** — add the skill to the inventory table below with source and version

| Skill | Source | Version | Adopted | Notes |
|-------|--------|---------|---------|-------|
| speckit.* | [github/spec-kit](https://github.com/github/spec-kit) | main@2026-03 | 2026-03-16 | Core SDD workflow |
