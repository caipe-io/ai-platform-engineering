# Release preparation on pull requests

The PR version workflow runs each job on a fresh hosted runner. Workflow
permissions default to empty. Checkouts use event SHAs without saved credentials.

1. Eligibility skips forks, Dependabot and unrelated paths. The PR job also
   skips automation commits to avoid a loop.
2. PR management checks freshness and conflicts. It uses pull request write
   access for labels and update comments. It edits its own guidance in place.
   Comment errors fail the job. For known conflicts, the log still provides
   recovery commands unless the run was cancelled.
   Both mergeability checks try up to three times, waiting one and then two
   seconds. If GitHub still returns an unknown result for a stable release
   needing preparation, the job fails before token creation. Re-run the workflow
   before merging. Development PRs still get freshness advisories.
   Stable release PRs skip these advisories and still block on actual conflicts.
3. Only a mergeable, unprepared stable release branch targeting
   main runs preparation. It restores the base revision's composite actions,
   disables shared uv caching and uploads a single stored ZIP for one day.
   The upload action does not wrap it in another archive.
4. Publishing checks out the base revision and reads the PR tree into the Git
   index. It reads the same run's ZIP without extracting it. The archive and sum of
   member sizes are each capped at 16 MiB. Before reading any member, the
   publisher rejects compression and unequal stored and declared sizes. The archive must contain exactly
   the tracked version files and charts. The publisher checks the project
   version, prepares a commit and rechecks the open PR, target branch and exact release head
   before minting the App token. The candidate must have the verified PR
   head as its only parent. An explicit `--force-with-lease=<ref>:<sha>` requires
   the branch to still point to that head, including after a rewind or deletion.
   Later commits on main do not invalidate preparation. The event base SHA
   pins trusted tooling independently of the release head. This workflow
   does not verify RC provenance or choose the final stable tag.

The publisher helper must be on main before testing a release PR. The workflow
assumes trusted same-repository workflow authors. Review the generated content
before merging. File checks alone cannot establish that every edit is correct.

## Live verification

- On an eligible development PR, confirm label creation and assignment in GitHub,
  in-place comment updates on a behind branch and skipped preparation and publishing.
  Inspect API errors even when the workflow succeeds.
- In a controlled release repository with the helper on the base, verify a single
  preparation commit on a stable release PR and no repeat on a prepared branch.
- Change the head during preparation and verify the stale run cannot update it.
  Verify permission failures are visible. Never merge a test release to trigger
  production publication.
