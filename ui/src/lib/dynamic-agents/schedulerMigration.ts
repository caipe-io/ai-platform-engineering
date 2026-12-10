import { withAgentMutationLock } from "@/lib/agent-mutation-lock";
import { prepareAgentExecution } from "@/lib/harness-agent-publication";
import { getCollection } from "@/lib/mongodb";
import { reconcileAgentRelationships } from "@/lib/rbac/openfga-agent-tools";
import { BUILTIN_MCP_CREDENTIAL_SOURCES } from "@/lib/rbac/agentgateway-mcp-discovery";
import type {
  DynamicAgentConfig,
  MCPServerConfig,
  InterruptOn,
} from "@/types/dynamic-agent";

const TOOL_NAMES: Record<string, string> = {
  create_schedule: "create_task",
  list_schedules: "list_tasks",
  get_schedule: "get_task",
  update_schedule: "update_task",
  pause_schedule: "update_task",
  resume_schedule: "update_task",
  restart_schedule: "update_task",
  schedule_one_off: "schedule_one_off",
  list_one_off_runs: "list_one_off_runs",
  delete_schedule: "delete_task",
};
const NATIVE_TOOLS = new Set([
  ...Object.values(TOOL_NAMES),
  "list_agents",
  "run_task",
  "list_task_runs",
  "restore_task_version",
]);

type AllowedTools = DynamicAgentConfig["allowed_tools"];

function isServer(server: MCPServerConfig, provider: string): boolean {
  if (server._id === provider) return true;
  return [server.endpoint, server.agentgateway_endpoint].some((endpoint) => {
    if (!endpoint) return false;
    try {
      return new URL(endpoint).pathname
        .replace(/\/$/, "")
        .endsWith(`/mcp/${provider}`);
    } catch {
      return false;
    }
  });
}

export function isSchedulerMcpServer(server: MCPServerConfig): boolean {
  return isServer(server, "scheduler");
}

export function isAutonomousMcpServer(server: MCPServerConfig): boolean {
  return isServer(server, "autonomous");
}

export function isSchedulerMigrationEnabled(): boolean {
  return /^(1|on|t|true|y|yes)$/i.test(
    process.env.SCHEDULER_MIGRATION_ENABLED?.trim() ?? "",
  );
}

/** Translate selected capabilities only, retaining unrelated MCP selections. */
export function migrateSchedulerToolSelection(
  allowed: AllowedTools,
  legacyIds: Set<string>,
  nativeId: string,
): AllowedTools | null {
  const selected = Object.keys(allowed).filter((id) => legacyIds.has(id));
  if (!selected.length) return null;
  const next = { ...allowed };
  const nativeTools = allowed[nativeId];
  const canUpdate =
    nativeTools === true ||
    (Array.isArray(nativeTools) &&
      (nativeTools.length === 0 || nativeTools.includes("update_task"))) ||
    selected.some(
      (id) =>
        allowed[id] === true ||
        (Array.isArray(allowed[id]) &&
          ((allowed[id] as string[]).length === 0 ||
            (allowed[id] as string[]).some(
              (tool) => tool === "update_schedule" || tool === "update_task",
            ))),
    );
  const mapped = new Set<string>();
  for (const id of selected) {
    const tools = allowed[id];
    delete next[id];
    if (tools === false) continue;
    if (tools !== true && !Array.isArray(tools))
      throw new Error(
        "Scheduler tool selection must be a list or boolean before cutover.",
      );
    for (const tool of tools === true || tools.length === 0
      ? Object.keys(TOOL_NAMES)
      : tools) {
      if (
        ["pause_schedule", "resume_schedule", "restart_schedule"].includes(
          tool,
        ) &&
        !canUpdate
      ) {
        throw new Error(
          "Pause/resume-only Scheduler tool selections cannot be represented by update_task without widening access. Review this agent's tool selection before cutover.",
        );
      }
      const target = Object.hasOwn(TOOL_NAMES, tool)
        ? TOOL_NAMES[tool]
        : NATIVE_TOOLS.has(tool)
          ? tool
          : null;
      if (!target)
        throw new Error(
          `Scheduler MCP tool '${tool}' has no Autonomous equivalent; update this selection before cutover.`,
        );
      mapped.add(target);
    }
  }
  const existing = next[nativeId];
  if (
    mapped.size &&
    existing !== true &&
    !(Array.isArray(existing) && existing.length === 0)
  ) {
    next[nativeId] = [
      ...new Set([...(Array.isArray(existing) ? existing : []), ...mapped]),
    ];
  }
  return next;
}

function policyKey(policy: InterruptOn[string][string] | undefined): string {
  if (!policy) return "false";
  return JSON.stringify(
    policy === true
      ? ["approve", "edit", "reject"]
      : [...new Set(policy.allowed_decisions)].sort(),
  );
}

function effectivePolicy(policies: InterruptOn[string] | undefined, tool: string) {
  let policy: InterruptOn[string][string] | undefined;
  // The runtime applies entries in stored order, including wildcard overrides.
  for (const [name, value] of Object.entries(policies ?? {})) {
    if (name === tool || name === "*") policy = value;
  }
  return policy;
}

/** A consolidated tool cannot silently discard a narrower approval policy. */
export function migrateSchedulerInterrupts(
  interrupts: InterruptOn | undefined,
  allowed: AllowedTools,
  legacyIds: Set<string>,
  nativeId: string,
): InterruptOn | undefined {
  if (!interrupts) return interrupts;
  const next = { ...interrupts };
  const groups = new Map<
    string,
    Array<InterruptOn[string][string] | undefined>
  >();
  for (const id of legacyIds) {
    const policies = interrupts[id];
    const selection = allowed[id];
    if (!policies && selection === undefined) continue;
    delete next[id];
    const selected =
      selection === true || (Array.isArray(selection) && selection.length === 0)
        ? Object.keys(TOOL_NAMES)
        : Array.isArray(selection)
          ? selection
          : [];
    for (const name of new Set(selected)) {
      const target = Object.hasOwn(TOOL_NAMES, name)
        ? TOOL_NAMES[name]
        : NATIVE_TOOLS.has(name)
          ? name
          : null;
      if (!target)
        throw new Error(
          `Scheduler approval policy '${name}' has no Autonomous equivalent.`,
        );
      groups.set(target, [
        ...(groups.get(target) ?? []),
        effectivePolicy(policies, name),
      ]);
    }
  }
  const native = { ...next[nativeId] };
  for (const [tool, policies] of groups) {
    if (new Set(policies.map(policyKey)).size > 1)
      throw new Error(
        `Scheduler approval policies for '${tool}' conflict after consolidation. Align these policies before cutover.`,
      );
    const policy = policies[0];
    const existing = effectivePolicy(native, tool);
    if (policy && existing && policyKey(policy) !== policyKey(existing))
      throw new Error(
        `Scheduler and Autonomous approval policies conflict for '${tool}'. Align these policies before cutover.`,
      );
    if (policy && !existing) {
      delete native[tool];
      native[tool] = policy;
    }
  }
  if (Object.keys(native).length) next[nativeId] = native;
  return next;
}

/** Keep completed client conversion when unchanged legacy YAML is reapplied. */
export function preserveMigratedSchedulerSeed(
  allowed: AllowedTools,
  interrupts: InterruptOn | undefined,
  existing: DynamicAgentConfig,
  catalog: MCPServerConfig[],
): { allowed: AllowedTools; interrupts: InterruptOn | undefined } | null {
  const legacyIds = new Set([
    "scheduler",
    ...catalog.filter((server) => isServer(server, "scheduler")).map((server) => server._id),
  ]);
  const nativeIds = new Set([
    "autonomous",
    ...catalog.filter((server) => isServer(server, "autonomous")).map((server) => server._id),
  ]);
  const selected = Object.keys(allowed).filter((id) => legacyIds.has(id));
  const saved = existing.allowed_tools ?? {};
  const nativeId = Object.keys(saved).find((id) => nativeIds.has(id));
  if (
    !selected.length || !nativeId ||
    Object.keys(saved).some((id) => legacyIds.has(id))
  ) return null;
  // Reuse the same capability and approval checks as the original cutover.
  // YAML changes still apply, while saved native approval restrictions remain.
  const nativePolicy = existing.interrupt_on?.[nativeId];
  const mapped = migrateSchedulerToolSelection(allowed, legacyIds, nativeId)!;
  return {
    allowed: allowed[nativeId] === false ? { ...mapped, [nativeId]: false } : mapped,
    interrupts: migrateSchedulerInterrupts(
      nativePolicy
        ? { ...interrupts, [nativeId]: { ...nativePolicy, ...interrupts?.[nativeId] } }
        : interrupts,
      allowed,
      legacyIds,
      nativeId,
    ),
  };
}

/** Run only for the explicit cutover, after the configured MCP catalog is seeded. */
export async function migrateSchedulerAgentTools(): Promise<number> {
  if (!isSchedulerMigrationEnabled()) return 0;
  const agents = await getCollection<DynamicAgentConfig>("dynamic_agents");
  const servers = await getCollection<MCPServerConfig>("mcp_servers");
  const catalog = await servers.find({}).toArray();
  const legacyIds = new Set([
    "scheduler",
    ...catalog
      .filter((server) => isServer(server, "scheduler"))
      .map((server) => server._id),
  ]);
  const candidates = (await agents.find({}).toArray()).filter((agent) =>
    Object.keys(agent.allowed_tools ?? {}).some((id) => legacyIds.has(id)),
  );
  const targets = catalog.filter((server) => isServer(server, "autonomous"));
  const target =
    targets.find((server) => server._id === "autonomous") ??
    (targets.length === 1 ? targets[0] : undefined);
  const targetId = target?._id ?? "autonomous";
  // Validate every saved selection before publishing the first client change.
  const plans = candidates.map((agent) => ({
    agent,
    allowed: migrateSchedulerToolSelection(
      agent.allowed_tools ?? {},
      legacyIds,
      targetId,
    )!,
  }));
  const requiresNative = candidates.some((agent) =>
    Object.entries(agent.allowed_tools ?? {}).some(
      ([id, selection]) => legacyIds.has(id) && selection !== false,
    ),
  );
  for (const { agent } of plans) {
    migrateSchedulerInterrupts(
      agent.interrupt_on,
      agent.allowed_tools,
      legacyIds,
      targetId,
    );
    if (
      agent.execution_harness_id &&
      agent.execution_harness_id !== "dynamic_agents"
    ) {
      throw new Error(
        `Agent '${agent._id}' requires a validated execution blueprint before its Scheduler tool selection can be migrated.`,
      );
    }

  }
  const expected = BUILTIN_MCP_CREDENTIAL_SOURCES.autonomous[0];
  const nativeReady =
    target?.enabled &&
    ["http", "sse"].includes(target.transport) &&
    target.credential_sources?.some(
      (source) =>
        source.kind === expected.kind &&
        source.target === expected.target &&
        source.name.toLowerCase() === expected.name.toLowerCase(),
    );
  if (requiresNative && !nativeReady) {
    throw new Error(
      "Scheduler client migration requires an enabled Autonomous MCP catalog entry with its caller-token credential source. Configure the native Autonomous MCP before enabling SCHEDULER_MIGRATION_ENABLED.",
    );
  }
  let migrated = 0;
  for (const { agent } of plans) {
    await withAgentMutationLock(agent._id, async () => {
      const current = await agents.findOne({ _id: agent._id });
      if (!current) return;
      const allowed = migrateSchedulerToolSelection(
        current.allowed_tools ?? {},
        legacyIds,
        targetId,
      );
      if (!allowed) return;
      // This startup publication uses the platform service credential. Its
      // caller is separate from the saved owner and task execution identity.
      const subject = "system";
      const interrupts = migrateSchedulerInterrupts(
        current.interrupt_on,
        current.allowed_tools,
        legacyIds,
        targetId,
      );
      const previousUpdatedAt = Date.parse(current.updated_at ?? "");
      const updatedAt = new Date(
        Math.max(
          Date.now(),
          Number.isFinite(previousUpdatedAt) ? previousUpdatedAt + 1 : 0,
        ),
      ).toISOString();
      const execution = await prepareAgentExecution(
        { ...current, allowed_tools: allowed, interrupt_on: interrupts },
        subject,
      );
      const relationships = {
        agentId: current._id,
        previousAllowedTools: current.allowed_tools,
        nextAllowedTools: allowed,
      };
      await reconcileAgentRelationships(relationships);
      try {
        const result = await agents.updateOne(
          { _id: current._id, updated_at: current.updated_at },
          {
            $set: {
              allowed_tools: allowed,
              ...(interrupts && { interrupt_on: interrupts }),
              updated_at: updatedAt,
              ...(execution && {
                execution_blueprint_version: execution.version,
              }),
            },
          },
        );
        if (result.matchedCount !== 1)
          throw new Error(
            `Agent '${current._id}' changed during Scheduler client migration; retry startup.`,
          );
        migrated += 1;
      } catch (error) {
        // A lost Mongo acknowledgement does not prove the write failed.
        // Reconcile to the persisted row; if that read fails, leave the new
        // tool tuples in place so a retry can finish from either stored state.
        const persisted = await agents.findOne({ _id: current._id });
        await reconcileAgentRelationships({
          ...relationships,
          previousAllowedTools: allowed,
          nextAllowedTools: persisted?.allowed_tools ?? {},
        });
        throw error;
      }
    });
  }
  if (nativeReady) {
    const remaining = await agents.find({}).toArray();
    if (
      remaining.some((agent) =>
        Object.keys(agent.allowed_tools ?? {}).some((id) => legacyIds.has(id)),
      )
    ) {
      throw new Error(
        "Scheduler client bindings changed during cutover. Retry startup before disabling the legacy MCP catalog entry.",
      );
    }
    for (const server of catalog.filter(
      (entry) => legacyIds.has(entry._id) && entry.enabled,
    )) {
      const result = await servers.updateOne(
        { _id: server._id, updated_at: server.updated_at },
        {
          $set: { enabled: false, updated_at: new Date().toISOString() },
        },
      );
      if (result.matchedCount !== 1)
        throw new Error(
          `MCP server '${server._id}' changed during Scheduler cutover. Retry startup.`,
        );
    }
  }
  return migrated;
}
