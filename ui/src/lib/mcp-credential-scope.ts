import type { MCPCredentialSource } from "@/types/dynamic-agent";

// Resolve the caller’s own provider connection to prevent cross-user impersonation.
// Ignore any `connection_scope` value in legacy documents.
export type McpConnectionScope = "caller";

// Keep the parameter for callers passing legacy documents.
export function effectiveConnectionScope(source?: MCPCredentialSource): McpConnectionScope {
  void source;
  return "caller";
}

export function normalizeCustomProviderCredentialSource(
  source: MCPCredentialSource,
  providerConnections: Array<{ id: string; provider: string }>,
): MCPCredentialSource | null {
  const name = source.name.trim();
  if (!name) return null;

  // Resolve the provider key directly, or derive it from a (possibly legacy
  // pinned) connection id so the source becomes caller-scoped.
  const provider =
    source.provider?.trim() ||
    providerConnections.find((connection) => connection.id === source.provider_connection_id)?.provider;
  if (!provider) return null;

  return {
    kind: "provider_connection",
    target: source.target,
    name,
    connection_scope: "caller",
    provider,
    ...(source.fallback_env?.trim() ? { fallback_env: source.fallback_env.trim() } : {}),
  };
}
