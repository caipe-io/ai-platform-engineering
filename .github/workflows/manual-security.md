# Manual prebuild publishing

Run **[Prebuild] Manual PR Fanout** from the default branch. Select an open
same-repository PR with a `prebuild/` head. The dispatcher checks the
original actor's current write, maintain or admin access before resolving
the head and base commits. Forks and deleted head repositories are rejected.

Choose `all` or `docker` for path-based selection. An explicit target selects
that workflow directly. Component-specific checks still apply. For example,
the UI requires a matching change even when selected explicitly.

The dispatcher passes commit IDs and PR metadata without inheriting repository
secrets. UI publishing uses the job token for GHCR and repository dispatch
to refresh status. UI checkout does not persist Git credentials. Subsequent
Git fetches assume public read access.

The default-branch check applies to this workflow definition. A branch writer
can change a branch's workflow. Same-repository build sources and local actions
remain trusted inputs to publishing jobs. This change does not isolate them.

## Hosted verification

Use an approved test PR with a UI change after the dispatcher is available
on the default branch. Record the run URL, resolved PR head, both successful
architecture jobs, published manifest digest and matching PR status. Check
automatic publishing on a same-repository update and rejection of forks.
A green run with skipped publishing jobs is insufficient.
