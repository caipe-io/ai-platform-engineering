---
title: First-time contributor guide
description: How to claim a first issue, join the community, and submit a reviewable pull request with or without a coding agent.
---

## Claim an issue

1. Pick an open, unlocked, unassigned ticket labeled `good first issue`. Read the issue and its comments to see what has already been discussed. [Browse good first issues](https://github.com/caipe-io/ai-platform-engineering/issues?q=is%3Aissue%20is%3Aopen%20is%3Aunlocked%20label%3A%22good%20first%20issue%22%20no%3Aassignee)
2. Post a new comment containing only `/assign`. Once you appear under **Assignees**, add a short note explaining what you plan to change and any questions you have. If you need help claiming the issue, ask a maintainer in the issue thread.
3. Keep the first PR focused on the issue. Open a draft when you want early feedback on your approach. [Contributing and DCO requirements](https://github.com/caipe-io/ai-platform-engineering/blob/main/CONTRIBUTING.md)

## Keep or release your assignment

- If you're blocked, ask for help on the issue. If you need to step away, post a new comment containing only `/unassign`. It removes only your own assignment on an open, unlocked `good first issue`.
- After 14 days without issue activity, the bot checks in. Reply on the issue within 7 days to keep your assignment. If the issue stays quiet, the bot makes it available again.
- Link your work by including `Fixes #123` in your PR description with the actual issue number. An open PR linked to close the issue pauses reminders and automatic release. Manual assignments and issues with multiple assignees are also exempt.

## Build trust with your first PR

**Before we can merge your first PR, you must introduce yourself in the [CAIPE channel on CNCF Slack](https://cloud-native.slack.com/archives/C08N0AKR52S) and join the conversation there.** [Get a CNCF Slack invite](https://inviter.co/cncf) if you need one.

- Say hello, share a link to your issue or PR, and tell us what you're working on and why.
- Ask for feedback on your approach, answer a question about your change, or join a related discussion in the channel.
- In your PR description, link the issue, explain why you chose the approach, and list what you tested and what remains unverified. Reply to review questions with what you changed or learned. [Code review guide](../repo-ops/code-review.md)

You're also welcome to join a [community meeting](https://caipe.io/community/). Attendance is optional.

## Use coding agents responsibly

- Give the agent the issue, the relevant repository instructions, and a clear scope. Ask it to find the existing implementation and identify the focused checks before editing.
- Read the full diff yourself. Be ready to explain every change, including generated tests, configuration, and dependencies. Test the behavior the issue asks for and report the results in the PR.
- Do a security review before requesting feedback. Trace external inputs, check who can trigger privileged actions, and look for added permissions, dependencies, or exposed secrets. Use public or synthetic examples with coding agents. Report any vulnerability you discover through the project's private reporting process. [Security review checklist](../repo-ops/code-review.md) · [Security reporting policy](https://github.com/caipe-io/ai-platform-engineering/blob/main/SECURITY.md)
- Disclose how you used AI in the PR description. Sign off your own commits with your human DCO. [AI-assisted contribution policy](../repo-ops/code-review.md#ai-assisted-contributions)
