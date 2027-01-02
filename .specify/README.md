# Spec Kit

Use the [feature workflow](../docs/docs/development/spec-driven-development.md)
to plan a change. The [specs symlink](./specs) points to
`docs/docs/specs/`. Docusaurus excludes that tree from the site.

| Reference | Purpose |
| --- | --- |
| [Constitution](./memory/constitution.md) | Development principles |
| [Architecture](./ARCHITECTURE.md) | System boundaries and design decisions |
| [Testing](./TESTING.md) | Quality gates |
| [Skills](./SKILLS.md) | Skill inventory and sourcing |
| [Spec conventions](./SPECS.md) | Feature artifacts and lifecycle |

Use [templates](./templates/) and [scripts](./scripts/bash/) for artifact
generation. Commands live in [Cursor](../.cursor/commands/) and
[Claude skills](../.claude/skills/).

The agent context updater skips instructions marked
`<!-- speckit:manual-context -->` on a separate line. Keep shared instructions
focused on current conventions. Feature plans belong in their own directory.
