---
sidebar_position: 6
---

# CI/CD and Release Artifacts

Use this reference to understand CI triggers, artifact tags, and what each workflow publishes. For the maintainer procedure, see [Cutting a Release](../repo-ops/releases.md).

## The Release Ladder

<a id="tagging-convention"></a>

Images and charts follow the same promotion stages. The tag identifies the stage and whether the artifact is fixed or replaced by later builds.

| Tag | Stage | Created from | Meaning |
| --- | --- | --- | --- |
| `canary` | Alpha | every merge to `main` | Always the newest main build. Gets replaced on every merge — don't rely on it staying the same. |
| `x.y.z-rc.N` | Beta | every push to `release/x.y.z` | A release candidate. Fixed — never changes once created. |
| `x.y.z-hotfix.N` | Beta (patch) | every push to `release/x.y.z-hotfix` | A candidate fix for a version that already shipped. Fixed — never changes once created. |
| `x.y.z` | Stable | `release-manual.yml` | The production release. Also tagged `latest`. Fixed — never changes once created. |

Chart version and image tag always match — with one exception. Helm requires a chart's `version` field to be strict SemVer, and `canary` isn't, so the canary chart is packaged as `0.0.0-canary` instead. Its `appVersion` still reads `canary`, so it still deploys the matching `canary` images by default.

## Artifact Locations

| Artifact type | Flow | Registry path |
| --- | --- | --- |
| Docker images | all release and prebuild flows | `ghcr.io/caipe-io/<image>` |
| Helm charts | all release and prebuild flows | `ghcr.io/caipe-io/charts` |

The UI uses `caipe-ui`, Dynamic Agents uses `caipe-dynamic-agents`, and bundled
MCP servers use the `mcp-<name>` image family. Each Helm component's values
identify its registry, repository, and tag.

## PR Flow

`pr-version-bump.yml` runs on every PR targeting `main` or `release/**`:

1. Checks whether the PR branch contains the latest base branch and whether GitHub reports merge conflicts, posting an update comment and failing the check if not.
2. Applies a PR flow label such as `dev`, `0.4.0`, `0.4.0-hotfix`, or `release/0.4.0`.
3. For a `release/x.y.z -> main` PR specifically, uses `.github/actions/prepare-release/action.yml` to commit the final `x.y.z` version files and changelog onto that PR branch ahead of merge.

Ordinary PRs get no commit — prebuild and canary tags are worked out fresh at build time instead of being written into the repo.

## Docker and Helm Image CI

Every image and chart workflow (`ci-*.yml`, `ci-helm.yml` — see the reference table below) triggers on two ref shapes:

- **Push to `main`** — builds `canary`, but only for the component(s) whose own paths actually changed in that push. A docs-only or single-component merge does not rebuild everything.
- **Push of a tag** (`x.y.z`, `x.y.z-rc.N`, `x.y.z-hotfix.N`) — builds every component fresh, regardless of which paths changed. This is what makes an RC or final release a complete, reproducible artifact set.

Each workflow figures out its own tag via `.github/actions/determine-release-tag/action.yml`: `canary` for a main push, the pushed tag for a tag push, or whatever you typed in if you triggered the build by hand.

Only a resolved stable `x.y.z` version also receives the `latest` image alias.
This applies to manual builds too: an RC/hotfix input never updates `latest`, and
a manual main build without a version publishes `canary`.
Every Docker metadata step explicitly sets `flavor: latest=false`, including
prebuilds and manifest merges. Docker's default automatic Latest generation for
tag refs must stay disabled; the explicit stable-only raw tag rule controls the
release alias. Keep existing variant suffixes alongside this setting.

## Prebuild Artifacts

Prebuild artifacts let you test Docker images or Helm charts from a PR before it merges, without waiting for an official tag.

1. In the base repository, create a branch called `prebuild/*`, for example `prebuild/feat/add-feature-a`.
2. Open a PR from the prebuild branch to the intended target branch.
3. The UI uses `pr-<number>-<12-hex-sha>`. Each other publishing workflow triggers directly off that PR and publishes only the component(s) whose paths changed, tagged `<latest-stable-tag>-<branch>-<N>` — for example `1.1.0-feat-add-feature-a-3`, where `1.1.0` is the latest stable release and `3` is the commit count on the branch.
4. New commits update the SHA or increment `N`.
5. On close or merge, `prebuild-image-cleanup.yml` targets versions exclusive to that prebuild. It preserves mixed tags and shared image manifests. Fork PRs and label removal do not trigger cleanup.

## Release Candidate & Hotfix Flow

Versioned builds from release branches are candidates. RC tags publish a GitHub
pre-release once every required artifact build succeeds at the tagged commit.
Hotfix test tags publish artifacts only. Neither channel changes the stable
changelog or moves the image `latest` alias.

## Final Release Flow

Stable promotion runs from `main` and creates a draft release. The finalizer
publishes it after required builds pass and the canonical release notes are
reachable. [Cutting a Release](../repo-ops/releases.md) covers the release branch,
candidate validation, manual promotion, and hotfix merge-back steps.

## Changelog Policy

- Keep one `CHANGELOG.md` section per stable release.
- Fold dev, RC, and hotfix changes into the next stable release using Commitizen's
  `changelog_merge_prerelease` setting. Ignore prerelease tag boundaries so an
  RC-tagged HEAD also generates the requested stable heading.
- Update incrementally so published history survives even if historical tags were
  removed. `prepare-release` passes `--incremental --merge-prerelease` when
  generating the next stable entry.
- RC change sets live in GitHub pre-release notes; they do not create stable
  changelog sections. The stable release rolls up all changes since the preceding
  stable release regardless of RC publication. Stable GitHub Release notes also
  explicitly start at the preceding stable tag, so published RCs cannot shorten
  the generated change set.

## Useful Workflow Reference

### Build and quality checks

<a id="build--test"></a>
<a id="quality-gates"></a>

| Workflow | What it covers |
| --- | --- |
| [`ci-mcp-servers.yml`](https://github.com/caipe-io/ai-platform-engineering/blob/main/.github/workflows/ci-mcp-servers.yml) | MCP server checks and image builds |
| [`caipe-ui-tests.yml`](https://github.com/caipe-io/ai-platform-engineering/blob/main/.github/workflows/caipe-ui-tests.yml) | UI unit tests and mocked RBAC browser flows |
| [`helm-chart-test.yml`](https://github.com/caipe-io/ai-platform-engineering/blob/main/.github/workflows/helm-chart-test.yml) | Helm lint and manifest rendering checks across chart configurations |
| [`docs-build-check.yml`](https://github.com/caipe-io/ai-platform-engineering/blob/main/.github/workflows/docs-build-check.yml) | Documentation build on PRs that change docs |

See [CI infrastructure](./advanced/ci-infrastructure.md) for the component build, scan, and artifact pipeline details.

### Release and artifact workflows

<a id="release"></a>

| Workflow or action | Responsibility |
| --- | --- |
| `.github/workflows/pr-version-bump.yml` | PR labels, branch freshness checks, release/*→main version preparation |
| `.github/workflows/auto-tag.yml` | Detects release-branch merges to main; creates `-rc.N`/`-hotfix.N` tags on release branch pushes |
| `.github/workflows/release-manual.yml` | Validates stable/RC/hotfix promotion from main; only stable promotions create a draft GitHub Release |
| `.github/workflows/release-prerelease.yml` | Manually cuts an `-rc.N`/`-hotfix.N` tag on demand |
| `.github/workflows/release-finalize.yml` | Publishes stable drafts or RC pre-releases after required CI workflows pass |
| `.github/actions/publish-rc-release/action.yml` | Generates explicit RC delta/full comparison notes and exact install commands; publishes with `prerelease=true`, `latest=false` |
| `.github/workflows/ci-*.yml` | Publishes `canary` on main pushes, and every tag on tag pushes |
| `.github/workflows/ci-helm.yml` | Publishes the Helm chart the same way |
| `.github/workflows/prebuild-*.yml` | Publishes temporary prebuild images and charts for PR testing |
| `.github/actions/prebuild-version/action.yml` | Computes `<latest-stable-tag>-<branch>-<N>` for prebuild builds |
| `.github/actions/validate-release-tag/action.yml` | Requires stable semver for final releases; validates RC/hotfix series on release branches |
| `.github/actions/update-version-files/action.yml` | Sets version + appVersion + local dependency refs across pyproject, lockfile, and every chart |
| `.github/actions/determine-release-tag/action.yml` | Resolves the tag used by image and chart CI workflows (`canary`, a pushed tag, or a manual input) |
| `.github/actions/prepare-release/action.yml` | Updates final release files and generates changelog |
| `.github/workflows/docs-release.yml` | Generates release docs for a stable version on manual dispatch |
| `.github/workflows/docs-snapshot.yml` | Registers a published docs version |
| `.github/workflows/publish-gh-pages.yml` | Builds and deploys the docs site |

## Running a workflow manually

Use **Actions → Run workflow** for workflows that support `workflow_dispatch`.
The [GitHub Actions guide](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow) covers UI and CLI dispatch. Use the release runbook for the required branch and inputs for publication.

## Troubleshooting

- **PR check fails with a branch update comment** — merge the latest target branch into the PR branch and push again.
- **A `canary` build didn't pick up your change** — check whether your component's own paths actually changed in that push; a main push only rebuilds affected components, not everything.
- **A final release stays as a draft** — inspect the required CI workflows listed in `release-finalize.yml`. It publishes only after all required workflows pass or are skipped successfully.
