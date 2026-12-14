import { z } from "zod";

import { ApiError } from "@/lib/api-error";
import { SANDBOX_TOOLS, type SandboxTool, type SlimTeamRuntime } from "@/lib/chat-coordination";

/**
 * Public identity bindings for SLIM teammates, from deployment config
 * `CAIPE_SLIM_TEAM_IDENTITIES`. Private keys live only in the team worker; the
 * BFF uses these bindings to tell the worker which DID each admitted teammate
 * must present.
 */
export interface TeamIdentity {
  /** Ed25519 `did:key` the teammate presents on the SLIM node. */
  did: string;
  /** Approved Directory record the identity was issued for. */
  cid: string;
  /** Present when an operator-run sandbox plays this teammate instead of an actor. */
  sandbox?: TeamSandbox;
}

export interface TeamSandbox {
  /** The CLI agent the sandbox runs. */
  tool: SandboxTool;
  /** The name the sandbox registered on the messaging node. */
  listener: string;
}

const ED25519_DID_KEY = /^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44}$/;
const bindingsSchema = z.record(
  z.string().regex(/^a2a-remote-[a-z0-9-]+$/),
  z.object({
    did: z.string().regex(ED25519_DID_KEY),
    cid: z.string().regex(/^[a-zA-Z0-9]{20,128}$/),
    sandbox: z.object({
      tool: z.enum(SANDBOX_TOOLS),
      listener: z.string().regex(/^[a-z0-9-]{1,64}$/),
    }).strict().optional(),
  }).strict(),
);

export const TEAM_IDENTITY_CONFIG_INVALID = "TEAM_IDENTITY_CONFIG_INVALID";

/**
 * Parses the bindings. Invalid config fails closed: no team turn runs until it
 * is fixed, rather than running with some identities silently missing.
 */
export function readTeamIdentities(raw = process.env.CAIPE_SLIM_TEAM_IDENTITIES): Map<string, TeamIdentity> {
  try {
    const bindings = bindingsSchema.parse(JSON.parse(raw ?? "{}"));
    const dids = Object.values(bindings).map(binding => binding.did);
    if (new Set(dids).size !== dids.length) throw new Error("A DID is bound to more than one agent");
    return new Map(Object.entries(bindings) as [string, TeamIdentity][]);
  } catch {
    throw new ApiError("SLIM team identities are misconfigured. Ask an administrator to fix them.", 503, TEAM_IDENTITY_CONFIG_INVALID);
  }
}

/** What runs a bound teammate: an actor, or the CLI agent in its sandbox. */
export function teammateRuntime(identity: TeamIdentity | undefined): SlimTeamRuntime {
  return identity?.sandbox?.tool ?? "actor";
}
