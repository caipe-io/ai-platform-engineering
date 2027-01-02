---
title: Report feedback
description: Correct an agent answer or report a product issue from CAIPE or an installed app.
---

# Report feedback

## Correct an answer

Select **thumbs down** on a completed answer. Choose a reason, write a correction, or do both. Select **Submit Feedback** once. This works with product reporting disabled and never creates a ticket.

- A reason alone records a rating. Written corrections on eligible saved chats automatically go to the individual agent owner for private review. General feedback records and analytics retain the rating and selected category without the private correction. Avoid sharing sensitive information.
- If a reply is still saving or a suggestion cannot be queued, keep the form open and retry. Retrying the same correction preserves the original rating.
- CAIPE drafts a suggested instruction from the screened correction without sending the transcript to the drafting model. If a draft is unavailable, the owner can write one or dismiss the correction. Suggestions expire after 30 days.
- Owners receive a CAIPE notification by default. Open the notice to review. You can opt in to other configured delivery channels under notification settings.
- To show the optional **Agents → Prompt suggestions** shortcut, set `AGENT_SUGGESTIONS_SHORTCUT_ENABLED=true` in the UI service environment.
- With [Platform MCP](./platform-mcp.md) enabled, **Propose global change** opens a prompt diff for separate approval. Otherwise the owner can copy the instruction into Agent Builder. A correction alone never changes a prompt.

[Slack channels](../integrations/slack-bot.md#turn-channel-corrections-into-prompt-suggestions) and [Webex spaces](../integrations/webex-bot.md#feedback-on-replies) can also enable suggestions and apply approved guidance only to that channel or space.

## Report a product issue

Product reports are off by default. To enable them, configure a destination and set `REPORT_PROBLEM_ENABLED=true`. This explicit opt-in is required on upgrade, including for installed apps with their own handlers. The optional header shortcut also requires `PROVIDE_FEEDBACK_ENABLED=true`.

1. Open **Report a Problem** in the user menu or **Provide Feedback** in the header.
2. Choose the **Component** and **Feature**. Review the destination shown on the form.
3. Describe what happened or what you want to accomplish. Add an editable chat excerpt or a screenshot only if you want to share it and the destination accepts it.
4. Submit the report and open the issue link if the destination returns one.

## Configure destinations

- Platform administrators select a direct GitHub handler or the configured GitHub/Jira agent handler.
- Installed apps can use their own configured GitHub destination or an app-owned feedback endpoint. CAIPE checks access to the app and any referenced conversation before submitting.
- A failed app report stays with its selected destination. Retry after checking that destination's configuration.
- See the [1.3.5 release configuration guide](/releases/release-1-3-5#upgrade-guide-134--135) for the handler, destination, and credential settings.

## Solution architecture

![The shared feedback form sends selected context to CAIPE. The backend validates the signed-in caller and routes the report to the configured platform or app destination.](/diagrams/report-feedback.svg)

[Download editable Excalidraw](/diagrams/report-feedback.excalidraw)
