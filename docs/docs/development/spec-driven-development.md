# Spec-driven development

Use [Spec Kit](https://github.com/github/spec-kit) to define a feature and its
acceptance criteria before implementation. Keep the work in a single
`docs/docs/specs/YYYY-MM-DD-feature-name/` directory. The date comes from
the feature creation script. Older numbered directories can share a number,
so identify a spec by its full path.

## Find the right source

- For current behavior, start with the [architecture](../architecture/index.md),
  feature guides, and component READMEs. Check the implementation and tests
  when a plan and the product disagree.
- For a release, select its documentation version or use the Git tag.
- For ongoing work, open the [implementation directory](https://github.com/caipe-io/ai-platform-engineering/tree/main/docs/docs/specs)
  for that feature. Proposals can include unimplemented requirements.
  Docusaurus excludes specs from the published site.

## Plan and implement a feature

After [setting up the repository](./development-environment.md), use the
following commands in your coding assistant.

| Command | Result |
| --- | --- |
| `/speckit.specify <description>` | Define scope, user stories, and testable acceptance criteria in `spec.md`. |
| `/speckit.clarify` | Resolve open questions with the requester when needed. |
| `/speckit.plan` | Check the [constitution](https://github.com/caipe-io/ai-platform-engineering/blob/main/.specify/memory/constitution.md) and record design decisions in `plan.md`. Include contracts and migration steps where applicable. |
| `/speckit.tasks` | Break the plan into ordered, verifiable tasks in `tasks.md`. |
| `/speckit.analyze` | Check for inconsistencies across the spec, plan, and tasks. |
| `/speckit.implement` | Implement and test the feature against its acceptance criteria. |

For a bug, check whether the implementation violates an existing requirement,
whether a missing case needs clarification, or whether the design needs a new
spec. Add a test that demonstrates the affected behavior.

See [spec conventions](https://github.com/caipe-io/ai-platform-engineering/blob/main/.specify/SPECS.md)
and the [contributing guide](../contributing/index.md) for the review workflow.

## When work ships

Update the relevant product or operations guide. Preserve durable decisions,
schemas used by automation, and migration instructions needed by operators.
Before removing completed plans, check references in source, tests, scripts,
and documentation. Git history retains previous versions.

To find a retired plan from the repository root, run
`git log --all --diff-filter=D -- docs/docs/specs/`. Use the parent of the
deletion commit to read a file with `git show <commit>^:<path>`.
