"use client";

import { AuthGuard } from "@/components/auth-guard";
import { WorkspacePageHeader } from "@/components/layout/WorkspacePageHeader";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import {
  KNOWLEDGE_NAV_ITEMS,
  KnowledgeSidebar,
  knowledgeTabForPath,
} from "@/components/rag/KnowledgeSidebar";
import { Button } from "@/components/ui/button";
import { useRAGHealth } from "@/hooks/use-rag-health";
import { config } from "@/lib/config";
import { RAG_COLLECTIONS_TITLE_ID } from "@/lib/product-tour-catalog";
import { Loader2,RefreshCw,WifiOff } from "lucide-react";
import { notFound,usePathname } from "next/navigation";
import React from "react";

function KnowledgeBasesHeader({
  description,
  href,
  title,
  titleId,
}: {
  description: string;
  href: string;
  title: string;
  titleId?: string;
}): React.ReactElement {
  return (
    <WorkspacePageHeader
      breadcrumbs={[
        { label: "Home",href: "/" },
        { label: "Knowledge Bases",href: "/knowledge-bases/search" },
        { label: title,href },
      ]}
      description={description}
      title={title}
      titleId={titleId}
    />
  );
}

function KnowledgeBasesLayoutContent({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  // Use the shared RAG health hook
  const { status: ragHealth, graphRagEnabled, checkNow: checkRagHealth } = useRAGHealth();
  const activeTab = knowledgeTabForPath(pathname);
  const activeItem = KNOWLEDGE_NAV_ITEMS.find((item) => item.id === activeTab)
    ?? KNOWLEDGE_NAV_ITEMS[0];
  const pageDescriptions: Record<string,string> = {
    collections: "Group data sources once, then assign and update them together.",
    graph: "Explore entities and relationships across your knowledge sources.",
    ingest: "Ingest and manage the sources available to knowledge retrieval.",
    "mcp-tools": "Configure the knowledge search tools exposed through MCP.",
    search: "Search and explore your approved knowledge bases.",
  };

  if (ragHealth !== "connected") {
    return (
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex min-h-full w-full max-w-none flex-col px-4 pb-6 pt-3 sm:px-6 lg:pb-8">
          <KnowledgeBasesHeader
            description={pageDescriptions[activeItem.id]}
            href={activeItem.href ?? "/knowledge-bases/search"}
            title={activeItem.label}
          />
          <div className="flex flex-1 flex-col items-center justify-center p-4 text-center text-muted-foreground">
            {ragHealth === "checking" ? (
              <div className="flex items-center gap-2" role="status">
                <Loader2 aria-hidden="true" className="h-5 w-5 animate-spin" />
                Connecting to RAG server...
              </div>
            ) : (
              <>
                <WifiOff className="h-16 w-16 mb-4 text-destructive" />
                <h2 className="text-2xl font-bold mb-2 text-foreground">RAG Server Unavailable</h2>
                {config.ragEnabled ? (
                  <>
                    <p className="text-lg mb-4">Unable to connect to the RAG server.</p>
                    <Button onClick={checkRagHealth} className="mt-4 flex items-center gap-2">
                      <RefreshCw className="h-4 w-4" />
                      Retry Connection
                    </Button>
                  </>
                ) : (
                  <p className="text-lg mb-4">Knowledge Bases are disabled for this deployment.</p>
                )}
              </>
            )}
          </div>
        </div>
      </main>
    );
  }

  if (activeTab === "graph" && !graphRagEnabled) {
    notFound();
  }

  // Connected workspaces share the same responsive rail and contextual header.
  return (
    <WorkspaceShell
      className="xl:overflow-hidden"
      containerClassName="min-h-full xl:h-full"
      contentClassName="flex min-h-[42rem] flex-col overflow-hidden xl:min-h-0"
      header={(
        <KnowledgeBasesHeader
          description={pageDescriptions[activeItem.id]}
          href={activeItem.href ?? "/knowledge-bases/search"}
          title={activeItem.label}
          titleId={activeTab === "collections" ? RAG_COLLECTIONS_TITLE_ID : undefined}
        />
      )}
      navigation={<KnowledgeSidebar graphRagEnabled={graphRagEnabled} />}
      navigationAreaKey="knowledge"
      navigationVersion={`${activeTab}:${graphRagEnabled}`}
    >
      {children}
    </WorkspaceShell>
  );
}

export default function KnowledgeBasesLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <AuthGuard>
      <KnowledgeBasesLayoutContent>
        {children}
      </KnowledgeBasesLayoutContent>
    </AuthGuard>
  );
}
