"use client";

import { getConfig } from "@/lib/config";
import { AuthGuard } from "@/components/auth-guard";
import { ConversationsTab } from "@/components/dynamic-agents/ConversationsTab";
import { DynamicAgentsTab } from "@/components/dynamic-agents/DynamicAgentsTab";
import { LLMModelsTab } from "@/components/dynamic-agents/LLMModelsTab";
import { LLMProvidersTab } from "@/components/dynamic-agents/LLMProvidersTab";
import { MCPServersTab } from "@/components/dynamic-agents/MCPServersTab";
import { RemoteAgentsTab } from "@/components/dynamic-agents/RemoteAgentsTab";
import { isAgentSetupStep,type AgentSetupStep } from "@/components/dynamic-agents/deep-linking";
import {
  BASE_DYNAMIC_AGENT_TABS,
  buildDynamicAgentNavigationGroups,
} from "@/components/dynamic-agents/navigation";
import {
  WorkspaceNavigationList,
} from "@/components/layout/WorkspaceNavigation";
import { isSameTabNavigation, NavigationProgressLink } from "@/components/layout/NavigationProgressLink";
import { WorkspacePageHeader } from "@/components/layout/WorkspacePageHeader";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { UnsavedChangesDialog } from "@/components/shared/UnsavedChangesDialog";
import { Button } from "@/components/ui/button";
import { useAdminTabGates } from "@/hooks/useAdminTabGates";
import { pushWithNavigationProgress } from "@/lib/navigation-progress";
import { MCP_SERVERS_TITLE_ID } from "@/lib/product-tour-catalog";
import { useUnsavedChangesStore } from "@/store/unsaved-changes-store";
import { AGENT_SUGGESTIONS_PATH, agentSuggestionsHref } from "@/types/agent-suggestion";
import { usePathname,useRouter,useSearchParams } from "next/navigation";
import React from "react";

const RESOURCE_QUERY_KEYS = ["agent", "server", "model", "step", "create"] as const;

function DynamicAgentsPageContent() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { gates } = useAdminTabGates();
  const showConversations = Boolean(gates.dynamic_agent_conversations);
  const visibleTabs = React.useMemo(
    () => new Set<string>(
      showConversations
        ? [...BASE_DYNAMIC_AGENT_TABS, "conversations"]
        : BASE_DYNAMIC_AGENT_TABS,
    ),
    [showConversations],
  );

  const requestedTab = searchParams.get("tab") ?? "agents";
  const activeTab = requestedTab === "remote-agents" ? "agents" : visibleTabs.has(requestedTab) ? requestedTab : "agents";
  const selectedAgentId = searchParams.get("agent");
  const creatingAgent = !selectedAgentId && searchParams.get("create") === "true";
  const showSuggestionsShortcut = activeTab === "agents" && !creatingAgent && getConfig("agentSuggestionsShortcutEnabled");
  const createdFromCatalog = React.useRef(false);
  React.useEffect(() => { if (!creatingAgent) createdFromCatalog.current = false; }, [creatingAgent]);
  const selectedServerId = searchParams.get("server");
  const selectedModelId = searchParams.get("model");
  const [selectedAgentName, setSelectedAgentName] = React.useState<string | null>(null);
  const [selectedServerName, setSelectedServerName] = React.useState<string | null>(null);
  const requestedAgentStep = searchParams.get("step");
  const agentStep = isAgentSetupStep(requestedAgentStep) ? requestedAgentStep : "basic";

  // Workspace navigation can unmount the embedded agent editor with an unsaved draft.
  const [pendingNavigation, setPendingNavigation] = React.useState<(() => void) | null>(null);

  function hrefFor(params: URLSearchParams): string {
    const query = params.toString();
    return query ? `${pathname}?${query}` : pathname;
  }

  function clearResourceSelection(params: URLSearchParams) {
    RESOURCE_QUERY_KEYS.forEach((key) => params.delete(key));
  }

  function hrefForTab(tab: string): string {
    const params = new URLSearchParams(searchParams.toString());
    params.set("tab", tab);
    clearResourceSelection(params);
    return hrefFor(params);
  }

  function performTabSwitch(tab: string) {
    setSelectedAgentName(null);
    setSelectedServerName(null);
    router.push(hrefForTab(tab));
  }

  function selectResource(tab: "agents" | "mcp-servers" | "llm-models", key: "agent" | "server" | "model", id: string | null) {
    const params = new URLSearchParams(searchParams.toString());
    params.set("tab", tab);
    clearResourceSelection(params);
    if (key === "agent") setSelectedAgentName(null);
    if (key === "server") setSelectedServerName(null);
    if (id) {
      params.set(key, id);
      if (key === "agent") params.set("step", "basic");
    }
    if (key === "agent" && !id && creatingAgent) {
      if (createdFromCatalog.current) router.back();
      else router.replace(hrefFor(params));
      return;
    }
    if (hrefFor(params) !== hrefFor(new URLSearchParams(searchParams.toString()))) router.push(hrefFor(params));
  }

  function startCreatingAgent() {
    const params = new URLSearchParams(searchParams.toString());
    clearResourceSelection(params);
    params.set("tab", "agents");
    params.set("create", "true");
    params.set("step", "basic");
    createdFromCatalog.current = true;
    router.push(hrefFor(params));
  }

  function setAgentStep(step: AgentSetupStep) {
    if (!selectedAgentId && !creatingAgent) return;
    const params = new URLSearchParams(searchParams.toString());
    clearResourceSelection(params);
    params.set("tab", "agents");
    if (creatingAgent) params.set("create", "true");
    else params.set("agent", selectedAgentId!);
    params.set("step", step);
    router.replace(hrefFor(params));
  }

  function setActiveTab(tab: string) {
    if (tab === activeTab) return;
    if (useUnsavedChangesStore.getState().hasUnsavedChanges) {
      setPendingNavigation(() => () => performTabSwitch(tab));
      return;
    }
    performTabSwitch(tab);
  }

  function handleConfirmNavigation() {
    setPendingNavigation(null);
    useUnsavedChangesStore.getState().setUnsaved(false);
    pendingNavigation?.();
  }

  const navigationGroups = buildDynamicAgentNavigationGroups({
    destinationForTab: (tab) => ({
      onSelect: () => setActiveTab(tab),
    }),
    showConversations,
  });
  const activeNavigationItem = navigationGroups
    .flatMap((group) => group.items)
    .flatMap((item) => item.children ?? [item])
    .find((item) => item.id === activeTab)!;
  const activeDescription = {
    agents: "Build, connect, and chat with your team’s agents.",
    conversations: "Review agent conversations and manage their checkpoint history.",
    "llm-models": "Register the provider and model identifiers available to agents.",
    "mcp-servers": "Configure MCP connections and authorize each tool call through AgentGateway.",
    "remote-agents": "Chat with configured ACP agents, or register and discover A2A agents for delegation.",
    "model-providers": "Save the provider credentials agents need to use each model.",
  }[activeTab] ?? activeNavigationItem.description ?? "";
  const agentHomeHref = hrefForTab("agents");
  const modelsHref = hrefForTab("model-providers");
  const currentHref = hrefFor(new URLSearchParams(searchParams.toString()));
  const suggestionsHref = selectedAgentId ? agentSuggestionsHref(selectedAgentId) : AGENT_SUGGESTIONS_PATH;
  const selectedResourceName = activeTab === "agents" && creatingAgent
    ? `Create ${getConfig("appName")} Agent`
    : activeTab === "agents" && selectedAgentId
    ? selectedAgentName
    : activeTab === "mcp-servers" && selectedServerId
      ? selectedServerName
      : null;
  const switchFromBreadcrumb = (
    tab: string,
  ): React.MouseEventHandler<HTMLAnchorElement> => (event) => {
    if (
      event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.shiftKey
      || event.altKey
    ) return;
    event.preventDefault();
    setActiveTab(tab);
  };

  return (
    <>
      <WorkspaceShell
        header={(
          <WorkspacePageHeader
            actions={showSuggestionsShortcut ? (
              <Button asChild variant="outline" size="sm">
                <NavigationProgressLink
                  href={suggestionsHref}
                  onClick={(event) => {
                    if (!isSameTabNavigation(event) || !useUnsavedChangesStore.getState().hasUnsavedChanges) return;
                    event.preventDefault();
                    setPendingNavigation(() => () => pushWithNavigationProgress(router, suggestionsHref));
                  }}
                >
                  Prompt suggestions
                </NavigationProgressLink>
              </Button>
            ) : undefined}
            breadcrumbs={[
              { label: "Home",href: "/" },
              ...(activeTab === "agents"
                ? [{
                    label: "Agents",
                    href: selectedResourceName ? agentHomeHref : currentHref,
                  }]
                : [{
                    label: "Agents",
                    href: agentHomeHref,
                    onClick: switchFromBreadcrumb("agents"),
                  }]),
              ...(activeTab === "model-providers" || activeTab === "llm-models"
                ? [{
                    label: "Models",
                    href: modelsHref,
                    onClick: switchFromBreadcrumb("model-providers"),
                  }]
                : []),
              ...(activeTab === "agents"
                ? []
                : [{
                    label: activeNavigationItem.label,
                    href: selectedResourceName ? hrefForTab(activeTab) : currentHref,
                  }]),
              ...(selectedResourceName
                ? [{ label: selectedResourceName, href: currentHref }]
                : []),
            ]}
            actionsClassName={activeTab === "agents" ? "w-full xl:w-auto" : undefined}
            description={activeDescription}
            title={activeNavigationItem.label}
            titleId={activeTab === "mcp-servers" && !selectedServerId ? MCP_SERVERS_TITLE_ID : undefined}
          />
        )}
        navigation={(
          <WorkspaceNavigationList
            activeItemId={activeTab}
            ariaLabel="Agent sections"
            groups={navigationGroups}
          />
        )}
        navigationAreaKey="dynamic-agents"
        navigationVersion={`${activeTab}:${showConversations}:${searchParams.toString()}`}
      >
        {activeTab === "agents" ? (
          <DynamicAgentsTab
            selectedAgentId={selectedAgentId}
            creating={creatingAgent}
            onCreateAgent={startCreatingAgent}
            initialStep={agentStep}
            onSelectedAgentChange={(id) => selectResource("agents", "agent", id)}
            onSelectedAgentNameChange={setSelectedAgentName}
            onStepChange={setAgentStep}
          />
        ) : null}

        {activeTab === "mcp-servers" ? (
          <MCPServersTab
            openRemoteCatalog={searchParams.get("add") === "remote"}
            selectedServerId={selectedServerId}
            onSelectedServerChange={(id) => selectResource("mcp-servers", "server", id)}
            onSelectedServerNameChange={setSelectedServerName}
          />
        ) : null}

        {activeTab === "model-providers" ? <LLMProvidersTab /> : null}
        {activeTab === "remote-agents" ? <RemoteAgentsTab /> : null}

        {activeTab === "llm-models" ? (
          <LLMModelsTab
            selectedModelId={selectedModelId}
            onSelectedModelChange={(id) => selectResource("llm-models", "model", id)}
          />
        ) : null}

        {showConversations && activeTab === "conversations" ? <ConversationsTab /> : null}
      </WorkspaceShell>

      <UnsavedChangesDialog
        open={pendingNavigation !== null}
        onCancel={() => setPendingNavigation(null)}
        onDiscard={handleConfirmNavigation}
        title="Unsaved changes"
        description="You have unsaved changes in the agent editor. They will be lost if you leave the editor."
      />
    </>
  );
}

export default function DynamicAgentsPage() {
  return (
    <AuthGuard>
      <DynamicAgentsPageContent />
    </AuthGuard>
  );
}
