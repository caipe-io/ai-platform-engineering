import { AuthGuard } from "@/components/auth-guard";
import { AgentSuggestions } from "@/components/dynamic-agents/AgentSuggestions";

interface PageProps {
  searchParams: Promise<{ agentId?: string | string[]; id?: string | string[] }>;
}

export default async function AgentSuggestionsPage({ searchParams }: PageProps) {
  const { agentId, id } = await searchParams;
  const filter = {
    agentId: typeof agentId === "string" ? agentId : undefined,
    id: typeof id === "string" ? id : undefined,
  };

  return (
    <AuthGuard>
      <AgentSuggestions key={JSON.stringify([filter.agentId, filter.id])} {...filter} />
    </AuthGuard>
  );
}
