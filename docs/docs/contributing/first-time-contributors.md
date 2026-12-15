---
title: First-time contributor guide
description: How to claim or release a good first issue, respond to reminders, join the community, and submit your first PR.
---

## Claim an issue

1. [Browse available good first issues](https://github.com/caipe-io/ai-platform-engineering/issues?q=is%3Aissue%20is%3Aopen%20is%3Aunlocked%20label%3A%22good%20first%20issue%22%20no%3Aassignee). Read the discussion to see what others have tried.
2. For your first contribution, we recommend introducing yourself in the [CAIPE channel on CNCF Slack](https://cloud-native.slack.com/archives/C08N0AKR52S) before claiming the issue. Share your GitHub username, the issue link, and a sentence or two about your approach. [Get a CNCF Slack invite](https://inviter.co/cncf) if you need one.
3. Post a new issue comment containing only `/assign`. You can claim an issue without a Slack introduction, maintainer approval, organization membership, or previous contributions.
4. Check **Assignees** for your name. Share a short note about your approach, or ask a maintainer for help if the assignment failed.

Use `/assign` and `/unassign` on open, unlocked issues labeled `good first issue`. Only unassigned issues can be claimed. Use a new comment on the issue each time. Editing a comment or posting on a PR won't trigger the workflow.

## Keep or release your assignment

| Situation | What to do |
| --- | --- |
| You need help or more time | Reply on the issue with a short update or a question. A comment like “I'm still working on this and need help reproducing the failure” is enough. |
| You're ready for feedback | Open a draft PR and include `Fixes #123` in its description, replacing `123` with the issue number. This links the PR to close the issue when merged. |
| You need to step away | Post `/unassign` on its own. It removes only your assignment. If you have useful notes, share them in a separate comment for the next contributor. |

The bot checks daily. After **14 days without issue activity**, it mentions you in a reminder. Reply on the issue within **7 days** to keep the assignment. If the reminder remains the last comment for 7 quiet days, the bot releases the assignment and leaves the issue open.

The bot skips manual assignments, issues with multiple assignees, and issues with an open PR linked to close them.

## Build trust with your first PR

**Before we can merge your first PR, you must introduce yourself in the [CAIPE channel on CNCF Slack](https://cloud-native.slack.com/archives/C08N0AKR52S) and join the conversation there.** If you already introduced yourself when you picked up the issue, continue that conversation with a link to your PR.

- Ask for feedback on your approach, answer a question about your change, or join a related discussion in the channel.
- Keep your first PR focused on one issue. Read the [contributing and DCO requirements](https://github.com/caipe-io/ai-platform-engineering/blob/main/CONTRIBUTING.md) before you commit.
- In your PR description, link the issue, explain why you chose the approach, and list what you tested and what remains unverified. Reply to review questions with what you changed or learned. [Code review guide](../repo-ops/code-review.md)

You're also welcome to join a [community meeting](https://caipe.io/community/). Attendance is optional.

## Use coding agents responsibly

- Give the agent the issue, the relevant repository instructions, and a clear scope. Ask it to find the existing implementation and identify the focused checks before editing.
- Read the full diff yourself. Be ready to explain every change, including generated tests, configuration, and dependencies. Test the behavior the issue asks for and report the results in the PR.
- Do a security review before requesting feedback. Trace external inputs, check who can trigger privileged actions, and look for added permissions, dependencies, or exposed secrets. Use public or synthetic examples with coding agents. Report any vulnerability you discover through the project's private reporting process. [Security review checklist](../repo-ops/code-review.md) · [Security reporting policy](https://github.com/caipe-io/ai-platform-engineering/blob/main/SECURITY.md)
- Disclose how you used AI in the PR description. Sign off your own commits with your human DCO. [AI-assisted contribution policy](../repo-ops/code-review.md#ai-assisted-contributions)
