# Quickstart: Agent Team Sandbox Teammates

1. **Run a sandbox** with the reference in `deploy/agentbridge-slim/sandbox/`:
   - its own DID key;
   - `SLIM_MEMBER_DIDS` set to the coordinator DID only;
   - egress allowed only to the messaging node and the model gateway;
   - `TEAMMATE_TOOL` set to `claude-code` or `codex`.
2. **Bind it** to an approved agent in `CAIPE_SLIM_TEAM_IDENTITIES`, and keep its role in `CAIPE_SLIM_TEAM_PROFILES`:

   ```json
   {"a2a-remote-example-risk": {"did": "did:key:z6Mk…", "cid": "<approved CID>",
     "sandbox": {"tool": "claude-code", "listener": "example-risk"}}}
   ```

3. **Turn it on**: Settings → Agent Coordination → Sandbox teammates.
4. **Use it**: add the agent to a chat with a handle, then send `@team …`.
   - The Agent Teams tab shows "Claude Code sandbox".
   - The Team Room shows its notes, or why it sat out.

## Verify

- Switch off → the sandbox teammate sits out with "sandbox teammates are turned off"; the other teammates complete.
- Stop the sandbox → the next turn completes; the room says it couldn't be reached.
- Send a task from another DID → the sandbox refuses it at the handshake.
