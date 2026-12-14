# Research: Agent Team Sandbox Teammates

Inputs: the [spec](./spec.md), the team worker (`deploy/agentbridge-slim/team_worker.py`), the BFF team turn (`ui/src/lib/coordination/slim-team.server.ts`), and a validation spike with three Claude Code sandboxes and one Codex sandbox playing roles in `@team` turns.

## R1. Switches

- **Decision**:
  - Deployment ceiling `AGENT_TEAM_SANDBOX_ENABLED` (allowed unless `"false"`, like the other ceilings).
  - Runtime switch `platform_config.agent_coordination.sandbox`, which must be `=== true`.
  - Unlike `team` and `activity`, it does not follow the main switch: it is off until an admin turns it on.
- **Rationale**: same shape as the existing switches; no restart (FR-003); off by default (FR-001).
- **Alternatives**: a Helm-only flag (needs restarts, no admin control); following the main switch (would turn sandboxes on silently).

## R2. Where a teammate is registered as a sandbox teammate

- **Decision**: extend the existing identity binding (`CAIPE_SLIM_TEAM_IDENTITIES`) with an optional `sandbox: { tool, listener }`.
  - `tool`: `claude-code` or `codex`.
  - `listener`: the name the sandbox registered on the messaging node.
- **Rationale**: the binding already ties one agent to one DID and one approved Directory record (FR-006, FR-007). Adding the runtime there keeps one source of truth, and re-approval rules apply unchanged.
- **Alternatives**: a new Directory record field (needs a record schema change and re-approval of every record; YAGNI for two CLIs); a separate env map (two sources that can disagree).

## R3. How the coordinator reaches a sandbox teammate

- **Decision**: `agentbridge delegate --to <teammate DID>` run as the coordinator, with the teammate's listener name from the roster.
  - The bridge build resolves listeners only from a local locator entry or a directory runtime.
  - The worker writes the locator entry into a private per-call temporary directory, built from the roster the BFF sent, and removes it when the call ends.
  - The DID is still verified on the session; the locator is not trusted for identity.
- **Rationale**: FR-008's intent is that the listener comes from the approved registration, not from operator files per turn. The roster carries the registration; the temporary entry is a bridge detail.
- **Later**: switch to `--runtime <directory runtime>` once a deployment runs one; no CAIPE change beyond the flag.

## R4. Task text on the command line (FR-014)

- **Finding**: this bridge build takes the delegated prompt only as a positional argument (`delegate [OPTIONS] --to <TO> <PROMPT>`); there is no stdin or file option.
- **Decision**:
  - Ship with the prompt in the bridge's argv. Note FR-014's process-listing clause as **not yet met**.
  - Mitigations: the worker container has its own PID namespace, runs non-root, and has no shell users. Only the worker's own processes are visible there.
  - Logs, files and audit carry no task or answer text; the locator file holds no content.
- **Follow-up**: ask upstream for `delegate --prompt-file`/stdin, then pass the prompt through a pipe.

## R5. Result shape (FR-020)

- **Decision**: `actors[]` becomes a union.
  - Actor-runtime entries are unchanged: `{role, actor, uid, created}`.
  - Sandbox entries are `{role, runtime: "sandbox"}`.
  - The BFF requires the sandbox shape for sandbox roles and the actor shape for the rest. The DID check in `identities` is unchanged for both.
- **Rationale**: removes the derived UUID the spike needed; old workers keep validating.

## R6. Sitting out mid-turn (FR-026, FR-027)

- **Decision**: new worker refusal reasons, allowed after work starts only for sandbox roles:
  - `SANDBOX_TIMED_OUT`: no answer within the per-task limit;
  - `SANDBOX_FAILED`: the bridge failed: unreachable, or the teammate refused the task;
  - `SANDBOX_NO_ANSWER`: empty or error text.
- The BFF adds `DENY_SANDBOX_DISABLED` at admission when the switch is off.
- Any failure removes the role for the rest of the turn, first answer included. Keeping a first answer after a failed reply was considered; it would let a teammate both sit out and contribute, which the result checks would then have to special-case.
- **Rationale**: one place for sit-out reasons (`unavailable`), already rendered by the Team Room.
- **Not split**: "unreachable" and "refused the task" are one reason. The bridge reports both as a failed send, and parsing its error text would be fragile.

## R7. Time budget (FR-025)

- **Decision**: a 30 s limit per delegated task. The 118 s worker and 125 s BFF limits are unchanged.
- **Check**: the worst case with sandboxes as three analysts and the editor is 30 s (analysts in parallel) + 30 s (replies) + 30 s (editor) + about 4 × 5 s of exchanges, or 110 s. The reply round still needs 50 s left.
- **Spike data**: sandbox answers took 3–10 s; full five-role turns completed in about 55 s.

## R8. Display (FR-023, FR-024)

- **Decision**:
  - The agents API returns `runtime` per SLIM teammate: `actor`, `claude-code` or `codex`, from the binding.
  - The Team Room teammate list and stored contributions carry the same value.
  - Labels: "Actor runtime", "Claude Code sandbox", "Codex sandbox".
- **Rationale**: display names are data ("… (Substrate)") and can't be trusted to say what runs a role.

## R9. Audit (FR-028)

- **Decision**:
  - The BFF writes one `agent_team_sandbox_task` audit event per admitted sandbox teammate per turn: outcome `allow` (answered) or `deny` with the sit-out reason.
  - The worker logs one line per delegation (role, DID, outcome, duration in ms), without content.

## R10. Sandbox reference (FR-015 to FR-019)

- **Decision**: ship operator reference files under `deploy/agentbridge-slim/sandbox/`, not a CAIPE-managed sandbox:
  - a start script that writes per-CLI tool restrictions;
  - a confinement self-check that refuses to start (FR-018);
  - a Landlock launcher;
  - a namespace firewall script;
  - a Codex config template;
  - a README.
- The self-check runs inside the Landlock launcher before `register`: non-root, `no_new_privs`, bind denied, a disallowed port refused, and the allowed ports unreachable at a non-routable address.
- **Rationale**: the spec puts sandbox operation with operators. The CLI binaries come from the operator's own images, so no vendor download is added to CAIPE builds.
- **Admission**: each sandbox admits only the coordinator DID (`SLIM_MEMBER_DIDS`); the spike showed other DIDs are refused at the handshake (FR-015).
