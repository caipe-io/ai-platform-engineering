# Prebuild image cleanup safeguards

Docker cleanup runs when a same-repository `prebuild/*` PR closes or merges.
Forks and label removal skip image cleanup. Helm cleanup runs independently.

- A read-only eligibility job stops if another open internal PR shares the
  normalized branch name. Package discovery reads MCP names from both revisions
  as data and rejects invalid names and symlinked configuration.
- The package-write job loads the image cleanup action from the event base SHA.
  Before the write job starts, discovery checks the same revision for the
  `# cleanup-policy: 3` marker. It denotes PR-number UI tags and untagged-only
  child cleanup, plus a live PR check before each deletion. Older bases fail safely. Keep this marker in sync with the
  action and workflow when changing the contract. No checkout persists credentials.
- Stop if the PR reopened or its closure timestamp changed. A failed PR
  lookup fails the job. GitHub and GHCR cannot make the check and deletion
  atomic, so a reopen during a single delete request can still race it.
- UI tags use the exact PR number and a 12-digit hexadecimal SHA. Other tags
  use a stable version, normalized branch and commit count. A slash or underscore
  becomes a hyphen and letters become lowercase.
- Cleanup refuses mixed tags and keeps tagged children and architecture
  digests referenced by retained tagged images.

Historical branches with the same normalized name cannot be distinguished by
tag alone. The open PR check is a snapshot. Avoid reusing branch names while
cleanup runs. This workflow assumes reviewed base branches and trusted
same-repository workflow authors. Historical registry cleanup is separate.

## Validation

The release-policy suite simulates registry operations without credentials.
For controlled live verification, use a disposable repository with this action
on its base and isolated test packages. Record version IDs before and after
closing an internal prebuild PR. Confirm unrelated versions, mixed tags and
shared digests survive. Check that fork and ordinary PRs skip image cleanup.
