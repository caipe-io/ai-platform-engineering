---
sidebar_position: 1
---

# Getting Started

<a className="badge badge--secondary" href="https://www.bestpractices.dev/en/projects/16518/baseline-1">OpenSSF Baseline · Level 1</a>

CAIPE is an open-source platform for using and operating AI agents with the
tools, knowledge, and workflows your team already uses.

You can:

- Build a governed agent with [Agent Builder](../features/agent-builder.md).
- Connect approved tools through [MCP servers](../agents/README.md).
- Ground answers in [Knowledge Bases](../knowledge_bases/index.md).
- Coordinate multi-step work with [Workflows](../features/workflows.md).
- Use CAIPE from the web UI, Slack, Webex, or the CLI.

This section helps you install CAIPE, sign in, and try a first request. For a
feature-by-feature map, see the [Features overview](../features/index.md).
For scenario-based examples, see the [Platform Engineer use cases](../usecases/platform-engineer.md).

## Choose a setup guide

| Environment | Guide |
|---|---|
| Local containers | [Docker Compose](./docker-compose/setup.md) |
| Local Kubernetes | [KinD](./kind/setup.md) |
| Amazon EKS Auto Mode | [Amazon EKS](./eks/setup.md) |
| An existing Kubernetes cluster | [Helm](./helm/setup.md) |
| An idpbuilder environment | [idpbuilder](./idpbuilder/setup.md) |

## Watch the full demo

<div style={{aspectRatio: "16 / 9"}}>
  <iframe src="https://app.vidcast.io/share/embed/b46e063b-6530-4d04-90b6-064dbbcdc613?disableAMA=1" width="100%" height="100%" title="CAIPE product demo" loading="lazy" allow="fullscreen *;autoplay *;clipboard-write *;" allowFullScreen style={{border: 0, borderRadius: "12px"}} />
</div>

[Watch on Vidcast ↗](https://app.vidcast.io/share/b46e063b-6530-4d04-90b6-064dbbcdc613)

---

## 💡 Example Prompts

Once you have an agent and its integrations configured, try requests such as:

- “Summarize the open deployment issues in repository `example-service`.”
- “Show the current on-call schedule for team `example-team`.”
- “Search the release guidance and list the required approval steps.”
- “Review this incident and suggest the next three actions.”
- “Create a ticket from this conversation for the platform team.”
