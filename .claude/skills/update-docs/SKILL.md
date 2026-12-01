---
name: update-docs
description: >
  Audit and update all documentation moving parts for ai-platform-engineering.
  Checks release blog posts, features page, agent docs, homepage version strings,
  Docusaurus version config, and sidebar completeness. Fixes what is stale and
  reports what needs manual attention.
  Use after cutting a release, adding a new agent, or updating platform features.
---

# update-docs

Audit every documentation surface in `ai-platform-engineering` and fix what is out of date.

---

## What this skill checks

| # | Surface | Stale when… |
|---|---------|-------------|
| 1 | **Release blog posts** | A git tag exists with no matching `docs/releases/` file |
| 2 | **Homepage version string** | Helm `--version` in `docs/src/pages/index.tsx` doesn't match latest git tag |
| 3 | **Published versions list** | The latest stable tag is missing from `docs/published-versions.json` |
| 4 | **Docusaurus version snapshot** | The latest successful Pages deployment predates the version's inclusion in the published list |
| 5 | **Features page** | `docs/src/features/catalog.json` entries don't reflect new feature docs in `docs/docs/features/` |
| 6 | **Agent docs** | A directory under `ai_platform_engineering/agents/` has no matching `docs/docs/agents/<name>.md` |
| 7 | **Sidebar completeness** | A directory under `docs/docs/` is not referenced in `docs/sidebars.ts` |
| 8 | **Navbar version label** | The `0.4.X (Latest)` label in the navbar version dropdown is behind the latest tag |

---

## Execution context

Runs in two modes:

- **Coding agent** (Claude Code) — runs `git`, `find`, `grep` directly and writes fixes to disk.
- **Chat-only** — renders a checklist of findings; states which files to edit and what to change.

---

## Step 1 — Collect ground truth

Run all of the following in parallel.

```bash
# Latest stable git tag
LATEST=$(git tag --sort=-version:refname | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | head -1)
echo "Latest tag: $LATEST"

# All release tags
git tag --sort=-version:refname | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$'

# Existing release blog posts (extract version from filename)
ls docs/releases/*.md 2>/dev/null | sed -nE 's/.*-release-([0-9]+)-([0-9]+)-([0-9]+)\.md$/\1.\2.\3/p'

# Versions configured for publishing
cat docs/published-versions.json

# Current Helm version string on homepage
grep -o "'--version [0-9.]*'" docs/src/pages/index.tsx ||
  grep -o '"--version [0-9.]*"' docs/src/pages/index.tsx ||
  grep 'version' docs/src/pages/index.tsx | grep helm | head -3

# Latest successful Pages publication
gh run list --workflow publish-gh-pages.yml --branch main --status success \
  --limit 1 --json headSha,url

# Agent implementation directories
ls ai_platform_engineering/agents/

# Agent doc files
ls docs/docs/agents/*.md 2>/dev/null | xargs -I{} basename {} .md

# Feature doc files
ls docs/docs/features/*.md 2>/dev/null | xargs -I{} basename {} .md

# Top-level docs directories
ls -d docs/docs/*/

# Sidebar entries
grep -E "^\s+'[a-z]" docs/sidebars.ts | head -40
```

---

## Step 2 — Run the audit

For each check, produce a **PASS**, **STALE**, or **UNVERIFIED** result.

### Check 1 — Release blog posts

Compare every git tag against `docs/releases/`.

```bash
for tag in $(git tag --sort=-version:refname | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$'); do
  slug=$(echo $tag | tr '.' '-')
  match=$(ls docs/releases/*release-${slug}.md 2>/dev/null | wc -l)
  echo "$tag: $match post(s)"
done
```

- If a tag has 0 posts → **STALE**: call `/release-docs` for that version, or flag for manual creation.
- If a post exists → **PASS**.

### Check 2 — Homepage version string

```bash
LATEST=$(git tag --sort=-version:refname | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | head -1)
grep -n "$LATEST\|--version" docs/src/pages/index.tsx | head -5
```

- If the Helm `--version` value ≠ `$LATEST` → **STALE**: update `HELM_CMD` constant and any hardcoded version strings in `index.tsx`.
- Fix: replace every occurrence of the old version string with `$LATEST`.

### Check 3 — Published versions list

```bash
jq -e --arg tag "$LATEST" 'index($tag) != null' docs/published-versions.json
```

- If the latest stable tag is missing, check whether the tag-triggered
  `docs-snapshot.yml` workflow has updated the list on main.
- The generator derives `lastVersion` and the navbar labels from this list.

### Check 4 — Versioned snapshot was published

Use the head SHA of the latest successful `publish-gh-pages.yml` run on main.
That workflow generates versioned docs from release tags before deploying the site.

```bash
PAGES_SHA=$(gh run list --workflow publish-gh-pages.yml --branch main --status success \
  --limit 1 --json headSha --jq '.[0].headSha // empty')
if [ -n "$PAGES_SHA" ]; then
  git show "${PAGES_SHA}:docs/published-versions.json" | jq -e --arg tag "$LATEST" 'index($tag) != null'
fi
```

- Mark **PASS** when the successful deployment's version list contains the tag.
  If the deployment predates the version list update, check the subsequent
  publish run and report the pending deployment or failure.
- If workflow evidence is unavailable, report the snapshot as unverified.
  The generated snapshot files are ignored by Git.

### Check 5 — Features page vs feature docs

```bash
# Entries and documentation links on the Features page
jq -r '.[] | [.id, .title, .since, .to] | @tsv' docs/src/features/catalog.json

# Feature doc files that exist
ls docs/docs/features/*.md | xargs -I{} basename {} .md
```

- Check whether a new guide belongs under an existing catalog entry first.
- Report new capabilities without a catalog entry and ask which ones to add.
- For a public stable release, follow the `release-docs` skill to connect changed
  features to their release and the roadmap timeline.

### Check 6 — Agent docs coverage

```bash
# Agent implementation directories
AGENTS=$(ls -d ai_platform_engineering/agents/*/ 2>/dev/null | xargs -I{} basename {})

# Agent doc files (basename without .md)
AGENT_DOCS=$(ls docs/docs/agents/*.md 2>/dev/null | xargs -I{} basename {} .md)

# Find gaps
for agent in $AGENTS; do
  echo $AGENT_DOCS | grep -qw "$agent" && echo "✅ $agent" || echo "⚠️  $agent — missing docs/docs/agents/$agent.md"
done
```

- For each missing agent doc → **STALE**: scaffold a stub from the template at `docs/docs/agents/template.md`.

Scaffold command:

```bash
cp docs/docs/agents/template.md docs/docs/agents/<agent-name>.md
# Then replace placeholder values: agent name, description, capabilities
```

### Check 7 — Sidebar completeness

```bash
# All top-level doc section dirs
DOC_DIRS=$(ls -d docs/docs/*/ | xargs -I{} basename {})

# What's referenced in sidebars.ts
SIDEBAR_REFS=$(grep -oE "\"[a-z-]+/[a-z-]+" docs/sidebars.ts | cut -d'"' -f2 | cut -d'/' -f1 | sort -u)

for dir in $DOC_DIRS; do
  echo $SIDEBAR_REFS | grep -qw "$dir" && echo "✅ $dir in sidebar" || echo "⚠️  $dir — not in sidebars.ts"
done
```

- For missing sidebar entries → **STALE**: add the directory to `docs/sidebars.ts` under the appropriate category.

### Check 8 — Navbar version label

- Inspect the published Docs version dropdown. Compare its latest label with
  the highest version in the successfully deployed list from check 4.
- If it differs, inspect `docs/scripts/generate-versioned-docs.js` and the
  Pages deployment before changing the label.

---

## Step 3 — Apply fixes

Apply fixes in this order (each is independent):

1. **Homepage version** — find-replace the old version string in `docs/src/pages/index.tsx`
2. **Published versions list** — diagnose missing stable tags in `docs-snapshot.yml`
3. **Version snapshot and label** — diagnose generation or Pages deployment failures
4. **Missing agent stubs** — scaffold from template for each uncovered agent
5. **Sidebar gaps** — append missing dir entries to `docs/sidebars.ts`
6. **Missing release posts** — delegate to `/release-docs` for each unposted tag

For check 5, confirm which new features belong in the catalog before adding entries.

---

## Step 4 — Report

After all checks and fixes, produce a summary table:

```
## Docs Health Report  <date>

| Check | Status | Action taken |
|-------|--------|--------------|
| Release posts | ✅ / ⚠️ | Created N posts / N missing, run /release-docs for: X.Y.Z |
| Homepage version | ✅ / ⚠️ | Updated X.Y.Z → A.B.C |
| Published versions | ✅ / ⚠️ | Verified the tag in the version list |
| Version snapshot | ✅ / ⚠️ | Verified Pages run / deployment pending or unverified |
| Features page | ✅ / ⚠️ | N catalog entries match / N features need entries: [list] |
| Agent docs | ✅ / ⚠️ | Scaffolded stubs for: [list] |
| Sidebar | ✅ / ⚠️ | Added entries for: [list] |
| Navbar label | ✅ / ⚠️ | Updated |
```

If nothing is stale, say so explicitly: "All docs surfaces are up to date."

---

## Guidelines

- Never delete existing release posts, even for yanked versions.
- Follow check 5 before adding a feature catalog entry.
- Agent stubs are scaffolds only — flag them clearly with a `<!-- TODO: fill in capabilities -->` comment.
- All file writes must follow the project's conventional commit style; suggest a commit message.
- If `git tag` shows no semver tags, report "no versioned releases found" and skip version checks.
