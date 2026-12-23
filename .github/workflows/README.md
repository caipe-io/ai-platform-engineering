# GitHub Actions Workflows

This directory contains automated workflows for the AI Platform Engineering project.

## Available Workflows

See the `.github/workflows/` directory for the full list of CI/CD workflows.

### Good first issue guidance

- **[Community] Post first-time contributor guidance** (`good-first-issue-guidance.yml`) posts a welcome comment on open, unlocked issues labeled `good first issue`. It also covers assigned issues. The comment links to the contributor guide and explains how to claim available work.
- A change to this workflow on `main` backfills eligible issues and updates existing welcome comments in place when the text changes. Use **Run workflow** on `main` to repeat the backfill, including for issues labeled by automation.

### Good first issue assignments

- `assign-good-first-issue.yml` accepts standalone `/assign` and `/unassign` comments from people on open, unlocked good first issues. Only the commenter can be added or removed. Claiming requires an empty assignee list.
- `good-first-issue-inactivity.yml` checks daily for a single GitHub Actions assignment with no open PR linked to close the issue. It posts a reminder after 14 quiet days. A later comment restarts the inactivity period. Release requires the current assignment's bot reminder to remain the last comment for at least 7 quiet days.
- The workflows share a queue and never check out contributor code. Run `node --test .github/scripts/good-first-issue.test.cjs` to exercise both scripts with a mock API.

### MCP registry concurrency

- `ci-mcp-servers.yml` and `prebuild-mcp-servers.yml` each allow at most
  **8 image-build jobs** and **4 manifest-publishing jobs** at a time.
- Both architectures and every selected MCP server still build; excess matrix
  jobs queue instead of starting together. Failure reporting remains unchanged.
- These are per-matrix limits within each workflow run. Separate runs and other
  component workflows can publish concurrently, so this reduces bursts without
  imposing a release-wide registry rate limit.

### PR size labels

- **[Review] PR Size Label** (`pr-size-label.yml`): advisory `size/XS`–`size/XXL`
  labels for open PRs, including forks. Reads PR metadata only; checks out the trusted
  workflow revision with credentials persistence disabled.
- **Triggers:** PR creation, pushes, reopening, ready-for-review, base-branch edits,
  and size-label additions/removals. Title/body edits and unrelated labels skip the job.
- **Manual backfill after merge:** run on `main`; leave `pr_number` empty for all
  open PRs, or enter a number to refresh one PR.
- **Permissions:** `pull-requests: write` allows PR label updates; `issues: write`
  manages repository label definitions. Checkout needs `contents: read`.
- **Verification:** check that each processed PR has exactly one `size/*` label.
  A successful run can still contain warnings. Review all warnings in the labeling
  step and verify the resulting labels before considering a backfill complete.
- **Configuration:** `.github/pr-size/config.json` defines buckets, label metadata,
  and generated-file globs. Changes take effect from the trusted base revision.
- **Errors:** incomplete file lists and PRs above 3,000 files keep their current
  labels. Expected HTTP and recognized network failures are logged, including failures
  while listing open PRs. Per-PR failures allow the backfill to continue; discovery
  failures end the run without labeling. Rerun after recovery. Unexpected programming
  errors fail the job so broken automation is visible; keep this workflow non-required.
  Concurrent changes trigger at most three reconciliation attempts.
- **Tests:** `pr-size-labels-test.yml` runs calculation and mocked API regression
  tests without a write token. Local command: `node --test .github/pr-size/*.test.js`.

## General Information

### Roadmap progress and merged work

- Edit priorities, statuses, and descriptions in `docs/src/roadmap/roadmap.json`.
  Each estimate points to the start of a window in `docs/src/pages/roadmap.tsx`.
  Each row has one progress issue. GitHub Pages reads its closed and total
  sub-issue counts and milestone due dates on every main publish and once a day.
  GitHub dates take precedence over estimates. If the refresh fails, the workflow
  leaves the last successful site deployment in place.
- Add dated highlights to `docs/src/roadmap/recent-releases.json`, newest first,
  with the release-notes route and feature IDs from `docs/src/features/catalog.json`.
  The roadmap, Features page, and release notes share those links.
- `roadmap-tracking.yml` runs after a PR merges to main. A single link in the
  merged PR description to an open, unlocked issue in this repository gives the
  job a target. For other work, or to check if a referenced roadmap task is
  complete, Azure OpenAI receives the public PR title, description, changed
  filenames, open issue titles, and excerpts from tracked epics and their
  sub-issues. The job reuses the existing
  `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_API_VERSION`
  and `AZURE_OPENAI_API_KEY` Actions secrets. The deployment must support JSON mode.
- Review the mode and decision in each run’s summary. `ROADMAP_TRACKING_MODE` defaults to
  `apply`. Set the repository variable to `report` to preview decisions without
  writing or to `off` to stop tracking.
- In apply mode, an unambiguous match gets a PR reference on the issue. The bot can
  close a fully delivered leaf sub-issue of an active roadmap epic or record
  previously untracked, shipped work as a completed sub-issue. Existing GitHub
  closing links take precedence, including links added before a retry. Reruns
  resume a pending update from the bot’s PR comment and skip completed updates.

### Monitoring Workflows

View workflow runs:
1. Go to the **Actions** tab in your GitHub repository
2. Select the workflow you want to monitor
3. View logs for detailed execution information

### Common Issues & Troubleshooting

**Issue**: Workflow fails at checkout step
- Verify the repository URL and branch names are correct
- Check that the repository is accessible

**Issue**: Permission denied when pushing to ghcr.io
- Verify that the repository has package write permissions enabled
- Go to Settings → Actions → General → Workflow permissions
- Select "Read and write permissions"

**Issue**: Build command fails
- Check that the correct runtime versions are being used (Node.js, Python, etc.)
- Verify the build commands match what's in package.json or project files
- Review build logs for specific error messages

**Issue**: Dockerfile not found
- Ensure the Dockerfile exists at the expected path
- Update the `file` parameter in the Docker build step to point to the correct location

### Security Best Practices

All workflows in this repository follow security best practices:
- ✅ Uses GitHub's OIDC token for authentication (no long-lived credentials)
- ✅ Generates attestations for supply chain security (where applicable)
- ✅ Implements build caching for faster subsequent builds
- ✅ Multi-platform builds ensure compatibility across architectures
- ✅ Minimal permissions granted via `permissions` blocks
- ✅ No secrets hardcoded in workflow files

### Adding New Workflows

To add a new workflow:

1. **Create workflow file**: Create a new `.yml` file in `.github/workflows/`
2. **Define triggers**: Specify when the workflow should run (push, PR, schedule, etc.)
3. **Add jobs and steps**: Define what the workflow should do
4. **Set permissions**: Grant only necessary permissions
5. **Test locally**: Use tools like [act](https://github.com/nektos/act) to test locally
6. **Document**: Add documentation to this README
7. **Update docs**: Add relevant documentation to `docs/docs/changes/`

### Workflow File Structure

```yaml
name: Workflow Name

on:
  push:
    branches: [main, develop]
  pull_request:
    branches: [main]
  workflow_dispatch:

env:
  # Environment variables

jobs:
  job-name:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    
    steps:
      - name: Checkout code
        uses: actions/checkout@v4
      
      - name: Run tests
        run: make test
      
      # Additional steps...
```

### Useful Resources

- [GitHub Actions Documentation](https://docs.github.com/en/actions)
- [GitHub Actions Marketplace](https://github.com/marketplace?type=actions)
- [Workflow Syntax Reference](https://docs.github.com/en/actions/reference/workflow-syntax-for-github-actions)
- [GitHub Container Registry Documentation](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
- [act - Local GitHub Actions](https://github.com/nektos/act)


### Release blog links

`release-manual.yml` resolves the documentation link before tagging, using
`scripts/resolve_release_blog.py`. It prefers the exact patch-release post in
`docs/releases`, then the same minor's `.0` post, and reads the actual `slug`
from frontmatter. Both dotted legacy slugs and current hyphenated slugs work.
The selected version and URL pass unchanged to the draft-release job.

Finalization checks the link recorded in the draft body before publication,
retrying for about nine minutes while the independent docs deployment finishes.
A missing, ambiguous, or unavailable link fails the step and leaves the release
as a draft. After repairing or deploying the post, re-run the failed finalize
job to retry publication. RC cleanup also retries when the release is already
published. Post-release scans only follow a new publication.

A stable release requires a single, non-draft post with a valid slug. An RC
without a matching post omits the link instead of publishing a guessed URL.
The Release Blog Links workflow runs the resolver and publication regression
tests when their source or workflows change. Run them locally with:

```bash
uv run --no-project --with pytest==9.1.1 pytest -q tests/test_release_blog_links.py tests/test_release_finalization.py
```


---

**Last Updated:** October 30, 2025  
**Maintainer:** Platform Engineering Team


## Size-label workflow policy

See the [scoped policy and administrator rollout](../actions-policies/README.md).
The policy JSON requires administrator application; merging it does not change repository settings.
