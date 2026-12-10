---
name: release-docs
description: >
  Generate a combined release blog post for ai-platform-engineering.
  Writes release notes and the inline upgrade guide in docs/releases/ and
  updates the roadmap and feature links for public stable releases.
  Use when cutting a release, when a user asks "what changed in 0.4.x", or when
  upgrading their values.yaml to a new chart version.
---

# Release Blog Post Generator

Produce one combined blog post for an `ai-platform-engineering` release:

**`docs/releases/YYYY-MM-DD-release-X-Y-Z.md`** — release notes narrative
(highlights, what's new, bug fixes, breaking changes) followed by the full
upgrade guide (Helm values diff, step-by-step runbook) as an embedded section.

The Docusaurus `releases` blog plugin publishes the post at `/releases/<slug>`.

---

## Execution context

Runs in two modes:

- **Coding agent** (Claude Code, Cursor) with shell access — run `git` and `helm`
  commands directly and write the file to disk.
- **Chat-only** (CAIPE chat, Slack, web UI) — render output as a fenced markdown
  block the user can copy; note which commands to run manually.

Detect by whether a `Bash`/shell tool is available.

---

## Step 1 — Gather inputs

Ask the user for:

| Input                    | Example                           | Required                              |
| ------------------------ | --------------------------------- | ------------------------------------- |
| **To version**           | `0.4.9`                           | Yes                                   |
| **From version**         | `0.4.8`                           | Yes (defaults to previous tag)        |
| **User's `values.yaml`** | paste or path                     | No — lets the runbook call out exactly which of their keys are affected |
| **Environment**          | `dev` / `preview` / `prod` / `vm` | No — enables env-specific notes       |

If from/to are not provided, detect from the repo:

```bash
git tag --sort=-version:refname | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | head -2
```

---

## Step 2 — Collect raw data

Run all of the following in parallel where possible.

### 2a — Git log between versions

```bash
git log <from>..<to> --oneline --no-merges
```

Fetch full PR bodies and authors for every merged PR in the range:

```bash
# for each PR number in the log, e.g. (#1324):
gh pr view <number> --json title,body,author,labels,files,mergedAt
```

Generate the byline from the full release range with Git history, Node.js, and
authenticated `gh` access. Use the same from/to refs as the release notes:

```bash
node scripts/release-contributors.mjs <from> <to> --write
```

This prints the `authors` frontmatter and adds new contributors to
`docs/releases/authors.yml`. For a draft, use the intended release commit as
`<to>` and regenerate the byline from the published tag before merging. If the
script cannot run, use the full Git range including `Co-authored-by` trailers to
build the author list manually, or flag the credits as pending if that history
is unavailable.

### 2b — Helm values diff

```bash
CHART=oci://ghcr.io/caipe-io/charts/ai-platform-engineering
helm show values "$CHART" --version <from> > /tmp/values-from.yaml
helm show values "$CHART" --version <to>   > /tmp/values-to.yaml
diff -u /tmp/values-from.yaml /tmp/values-to.yaml
```

### 2c — Chart metadata

```bash
helm show chart "$CHART" --version <to>
```

### 2d — CHANGELOG.md

```bash
sed -n '/^## <to>/,/^## <from>/p' CHANGELOG.md
```

---

## Step 3 — Classify changes

### Classify git commits

| Type                 | Criteria                                                             |
| -------------------- | -------------------------------------------------------------------- |
| **Feature**          | `feat(*)` commits                                                    |
| **Fix**              | `fix(*)` commits                                                     |
| **Security**         | commits touching Dockerfile, securityContext, PSS/PSA                |
| **Breaking**         | commit body contains "BREAKING CHANGE" or PR label `breaking-change` |
| **Chore / Internal** | `chore`, `refactor`, `ci`, `test` — omit from user-facing notes      |

### Classify Helm values diff lines

| Category            | Criteria                              |
| ------------------- | ------------------------------------- |
| **Breaking**        | Key renamed, removed, or type changed |
| **New required**    | New key with no default               |
| **New optional**    | New key with working default          |
| **Deprecated**      | Key still works but will be removed   |
| **Default changed** | Same key, different default value     |

### Account for contributors

Before drafting, make a scratch checklist of every merged PR and human contributor in
the release range. For each PR, record one of two outcomes:

- included in the release post, with its PR link and distinct user or operator impact;
- omitted because it is release automation, internal cleanup, tests, or another change
  with no user-visible or upgrade impact.

Use the scratch checklist to catch gaps in the release narrative. For the
frontmatter `authors` list, credit every human commit author and co-author in
the range, including contributors whose work is omitted from the narrative.
Review the generated keys for duplicate identities and automation accounts.
Use verified public profiles when available and commit display names otherwise.
Commit any new `docs/releases/authors.yml` entries with the post.

Related PRs can share a section, but do not compress separate outcomes so far that a
meaningful contribution disappears.

---

## Step 4 — Write `docs/releases/YYYY-MM-DD-release-X-Y-Z.md`

Use the UTC publication date in the filename and the GitHub `publishedAt`
timestamp through seconds in frontmatter. Leave off the trailing `Z` because
Docusaurus appends it when parsing date strings. The time orders releases
published on the same day. Use the expected date for a draft and update the
filename and frontmatter if needed after publication.

````markdown
---
slug: release-<to-with-hyphens>
title: "Release <to>: <short subtitle capturing the biggest change>"
date: <YYYY-MM-DDTHH:MM:SS>
authors: [<verified human contributor keys>]
---

## Highlights

<1-3 sentence narrative of the most significant changes in plain English.
Focus on operator/user impact, not internal implementation details.>

<!-- truncate -->

## What's New

### <Feature area, when grouping helps>

- **<Title>** — <one-line description linking to PR #NNNN>

## Bug Fixes

- **<scope>**: <description> ([#NNNN](https://github.com/caipe-io/ai-platform-engineering/pull/NNNN))

## Security

<Any security-context, PSS, or CVE-related changes. Omit section if none.>

## Breaking Changes

<If none:>
No breaking changes. Drop-in upgrade from <from>.

## Known Issues

<If none:>
None known at this time.

---

## Upgrade Guide: <from> → <to>

### Overview

<One paragraph: overall theme, e.g. "Drop-in upgrade — no values.yaml edits required.">

### Helm Values Changes

<If no diff:>
No Helm values changes between <from> and <to>. Drop-in upgrade.

<If diff exists, use these subsections:>

#### Breaking Changes

**Affected key**: `global.foo.bar`

**Before (<from>)**:

```yaml
global:
  foo:
    bar: "old-value"
```

**After (<to>)**:

```yaml
global:
  foo:
    bar: "new-value"
```

**Action**: Update your `values.yaml`. If left unchanged, <consequence>.

#### New Optional Fields

| Env Var / Key     | Default        | Description                  |
| ----------------- | -------------- | ---------------------------- |
| `TOOL_CALL_LIMIT` | `0` (disabled) | Max tool invocations per run |

#### Deprecated / Removed Keys

| Key            | Removed in | Replacement     |
| -------------- | ---------- | --------------- |
| `tags.old-key` | <to>       | `global.newKey` |

### Upgrade Runbook

#### 1. Update chart version

```bash
helm upgrade ai-platform-engineering \
  oci://ghcr.io/caipe-io/charts/ai-platform-engineering \
  --version <to> \
  -f your-values.yaml
```

#### 2. Apply values.yaml changes

<Paste exact diffs for each breaking change. If the user supplied their `values.yaml`, call
out exactly which of their keys are affected by each breaking/deprecated change, or state
that none of their keys are affected. If there are no breaking changes, state that no
values.yaml edits are required.>

#### 3. Verify

```bash
kubectl get pods -n <namespace>
```
````

---

## Step 5 — Write file to disk (coding agent)

```bash
mkdir -p docs/releases

cat > docs/releases/<YYYY-MM-DD>-release-<X-Y-Z>.md << 'EOF'
<generated content>
EOF
```

---

## Step 6 — Update Recently released and Features

- Check `gh release view <to> --json isDraft,isPrerelease,publishedAt`. Add the
  highlight once the public stable release has a publication date. If the post
  is prepared before publication, record the pending update in the release
  handoff and complete it after publication.
- Add or update one entry for the version in
  `docs/src/roadmap/recent-releases.json`, newest first. Use the UTC publication
  date, a short user-facing title and outcome, and the post’s exact
  `/releases/<slug>` route.
  Describe what users can do or what changed in one sentence or two short
  sentences. The release link already displays the version.
  The timeline shows the five newest highlights. Keep older entries for their
  links on the Features page and release posts.
- Put the IDs for introduced or materially improved features in the entry’s
  `features` array. Reuse stable IDs in `docs/src/features/catalog.json`.
  Add a catalog entry with its first available version, documentation route,
  and plain-language paragraphs when a new feature needs its own entry. Name the
  technologies that matter to users. Leave the array empty when the release has
  no relevant feature change.
- Add Markdown links for those features in the post’s Highlights, before the
  excerpt cutoff.
- Review `docs/src/roadmap/roadmap.json` against the shipped scope and GitHub
  epics. Remove a priority once its full scope has shipped. Keep remaining
  phases visible with updated descriptions and release targets.
- Run the docs build and check the roadmap’s release link and the links between
  the release post and each referenced `/features#<id>`. The publishing workflow
  generates versioned docs from Git tags.

---

## Guidelines

### Voice and audience

- **Write for end users, not operators or engineers.** The release notes section (Highlights, What's New, Bug Fixes) is read by people deciding whether to upgrade and by users discovering new capabilities. The Upgrade Guide section is the only place technical operator details belong.
- **Describe what users can do or what changed for them** — not how it was implemented. "Team members can now connect their own Slack channels" is good. "Non-admin users can self-serve `integration_panel_modes`" is not.
- **Describe bug fixes by the symptom users experienced**, not the root cause. "Users were randomly logged out in multi-replica deployments" is good. "Per-pod in-memory token Map replaced with MongoDB-backed L1+L2 store" is not.
- **No internal identifiers in release notes** — no API route paths, env var names, function names, internal module names, Helm key paths, or code-level details. Those belong only in the Upgrade Guide if they are operator-actionable.
- **Keep feature bullets short and outcome-focused.** One sentence: what you can do now that you couldn't before, or what problem went away.
- **Treat corrected install and upgrade documentation as user-facing.** Include it when the old instructions would lead users to the wrong registry, values, credentials, or deployment result.

### Natural writing

- Write the smallest accurate release post. One meaningful change is enough; do not add weak bullets or extra sections to make the post look fuller.
- Open with what changed and who it affects. Skip throat-clearing, broad claims about the industry, and a closing paragraph that repeats the highlights.
- Use direct sentences with a clear actor. Prefer "The chart keeps custom resources stable across upgrades" over "Improved stability is provided for custom resources."
- Prefer concrete verbs and plain connecting words. Avoid filler such as "leverage," "robust," "seamless," "holistic," "comprehensive," and "transformative" when a specific description is available.
- Do not force groups of three, symmetrical paragraphs, a heading for every paragraph, or a redundant key-takeaways section.
- Read the draft once as if explaining the release to a teammate. Remove any sentence that does not change an upgrade decision or explain a user-visible result.

### Structure and formatting

- `<!-- truncate -->` goes immediately after the Highlights section so the blog list shows just the intro paragraph
- Show concrete before/after YAML for every breaking change in the Upgrade Guide — never prose-only
- For breaking changes, state the _consequence_ of not updating
- Keep the upgrade runbook linear — steps should be self-contained
- If `helm show values` is unavailable, ask the user to paste output — never guess
- Highlight environment-specific notes (VM kind clusters use `standard` storageClass; EKS uses `gp2`/`gp3`)
- For `ExternalSecret` additions, list the exact Vault path and key the chart now expects
- Omit `chore`, `ci`, `test`, and `refactor` commits from user-facing notes
- If there are zero helm value changes, say so explicitly and reassure it is a drop-in upgrade
- Do NOT create separate migration guide files — the upgrade guide lives inside the release post
- Do NOT add a "Personal Impact Analysis" heading or a raw "Full Values Diff" dump. Any
  values.yaml-specific guidance belongs in the runbook's "Apply values.yaml changes" step;
  the categorized tables (Breaking/New Optional/Deprecated) already document the diff, so
  don't also paste the raw diff
