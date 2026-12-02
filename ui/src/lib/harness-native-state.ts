import { authorizeConversationReadAccess, authorizeConversationWriteAccess } from "@/app/api/v1/chat/_conversation-authz";
import type { AuthResult } from "@/lib/da-proxy";
import { getPinnedHarnessGatewayTarget, getHarnessGatewayNativeThread } from "@/lib/harness-gateway";
import { getHarnessEngineConfig, lookupHarnessSession } from "@/lib/harness-engine-proxy";
import { getCollection } from "@/lib/mongodb";
import { ApiError } from "@/lib/api-error";
import { requireWorkflowRunAccess, type WorkflowRunAccessDocument } from "@/lib/server/workflow-cas-authz";
import { NextResponse } from "next/server";

/** Translate only an owned Engine thread; preserve legacy workflow namespaces. */
export async function resolveHarnessNativeNamespace(raw: string, auth: AuthResult, write = false): Promise<string | NextResponse> {
  let namespace: unknown;
  try { namespace = JSON.parse(raw); } catch { return NextResponse.json({ error: "Invalid namespace" }, { status: 400 }); }
  if (!Array.isArray(namespace) || namespace.length !== 3) {
    return NextResponse.json({ error: "Invalid namespace" }, { status: 400 });
  }
  const [agentId, threadId, kind] = namespace;
  if (typeof agentId !== "string" || typeof threadId !== "string" || typeof kind !== "string") {
    return NextResponse.json({ error: "Invalid namespace" }, { status: 400 });
  }
  if (kind !== "filesystem") return NextResponse.json({ error: "Only filesystem namespaces are public" }, { status: 403 });
  if (!auth.subject) return NextResponse.json({ error: "Caller identity required" }, { status: 401 });
  const workflows = await getCollection<WorkflowRunAccessDocument>("workflow_runs");
  const workflow = await workflows.findOne({ _id: { $eq: threadId } });
  if (workflow) {
    if (workflow.workflow_config_id !== agentId) return NextResponse.json({ error: "Invalid workflow namespace" }, { status: 403 });
    try {
      await requireWorkflowRunAccess({ sub: auth.subject, isServiceAccount: auth.isServiceAccount }, workflow, write ? "write" : "read");
      return raw;
    } catch (error) {
      if (error instanceof ApiError) return NextResponse.json({ error: error.message }, { status: error.statusCode });
      throw error;
    }
  }
  const authorized = await (write ? authorizeConversationWriteAccess : authorizeConversationReadAccess)(auth, threadId, agentId);
  if (authorized.denial) return authorized.denial;
  const target = await getPinnedHarnessGatewayTarget(agentId, auth.subject, threadId);
  if (target instanceof NextResponse) return target;
  const mapped = await getHarnessGatewayNativeThread(agentId, auth.subject, threadId);
  if (target?.kind !== "harness_engine" && mapped === threadId) return raw;
  if (target?.harnessId !== "dynamic_agents") return NextResponse.json({ error: "Files are unavailable for this harness" }, { status: 409 });
  if (target?.kind !== "harness_engine") return JSON.stringify([agentId, mapped, kind]);
  const config = getHarnessEngineConfig();
  if (config instanceof NextResponse) return config;
  const saved = await lookupHarnessSession(config, auth, agentId, threadId);
  if (saved instanceof NextResponse) return saved;
  return JSON.stringify([agentId, saved.native_thread_id ?? threadId, kind]);
}
