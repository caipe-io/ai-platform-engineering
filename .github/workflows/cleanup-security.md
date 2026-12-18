# Prebuild cleanup safeguards

Cleanup runs when a same-repository `prebuild/*` PR closes or merges. The
publishers skip forks. Removing a label does not end a branch prebuild.

- The read-only job checks for open internal PRs sharing the normalized branch
  name and stops on a collision. It reads MCP names from both revisions as
  data and rejects invalid package components and symlinked configuration.
- The package-write job loads the image cleanup action from the event base SHA.
  No checkout persists credentials. The Helm job uses a package-scoped App
  token with no default token permissions.
- UI tags use the exact PR number and a 12-digit hexadecimal SHA. Other tags
  use a stable version, normalized branch and commit count. A slash or underscore
  becomes a hyphen and letters become lowercase.
- Cleanup refuses mixed tags and keeps tagged children and architecture
  digests referenced by retained tagged images. Helm checks all pages of each
  package before issuing deletes for that package.

The prebuild tag format cannot distinguish historical branches with the same
normalized name. The open PR check is a snapshot. Avoid reusing branch names
while cleanup runs. This workflow assumes reviewed base branches and trusted
same-repository workflow authors. Historical registry cleanup is separate.

## Validation

The release-policy suite exercises simulated registry operations with no live
credentials. For controlled live verification, use a disposable repository
with this action on its base and isolated test packages. Record version IDs
before and after closing an internal prebuild PR. Confirm unrelated versions,
mixed tags and shared digests survive. Check that fork and ordinary PRs skip
both write jobs. Do not use production packages for this test.
