import { notFound } from "next/navigation";

import { PlatformChangeReview } from "@/components/platform/PlatformChangeReview";
import { isPlatformChangeId } from "@/lib/platform-mcp/change-id";
import { platformMcpOrigin } from "@/lib/platform-mcp/config";

export default async function ChangeReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!platformMcpOrigin() || !isPlatformChangeId(id)) notFound();
  return (
    <main className="h-full overflow-y-auto p-6">
      <div className="mx-auto max-w-3xl">
        <h1 className="text-xl font-semibold">Platform change</h1>
        <PlatformChangeReview id={id} />
      </div>
    </main>
  );
}
