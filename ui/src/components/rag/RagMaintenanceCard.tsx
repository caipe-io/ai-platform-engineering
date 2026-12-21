"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useRagAdminStatus } from "@/hooks/useRagAdminStatus";
import type { RagMaintenanceAction, RagMaintenanceStatus } from "@/types/rag-maintenance";

const isPaused = (status: RagMaintenanceStatus) => status.paused;

export function RagMaintenanceCard() {
  const { status: gate, unavailable, error, setError, checking, starting, checkStatus, post } = useRagAdminStatus(
    "/api/admin/rag/maintenance", isPaused, "Could not check the RAG maintenance status.",
  );
  const [confirm, setConfirm] = useState<RagMaintenanceAction | null>(null);
  if (!gate) {
    if (unavailable || !error) return null;
    return (
      <div className="mb-4 flex items-center gap-2">
        <p role="alert">{error}</p>
        <Button type="button" variant="outline" onClick={checkStatus} disabled={checking}>Refresh status</Button>
      </div>
    );
  }

  async function submit() {
    if (!confirm || starting || checking) return;
    setConfirm(null);
    const { accepted, data } = await post(confirm);
    if (!accepted && data) setError("Could not confirm the requested action. Refresh status before retrying.");
  }

  const action = gate.paused ? "Resume RAG writes" : "Pause and drain RAG";
  const confirming = gate.paused ? confirm?.action === "resume" && confirm.pause_id === gate.pause_id : confirm?.action === "pause";
  return (
    <Card className="mb-4">
      <CardHeader>
        <CardTitle className="text-base">RAG maintenance</CardTitle>
        <CardDescription>Pause new ingestion, cleanup and ontology work across upgraded services. Active work can finish. Queued commands wait for resume.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && <p role="alert">{error}</p>}
        {gate.paused && !error && (
          <p role="status">
            {gate.writers + gate.commands + gate.claims + gate.jobs > 0 ? "Draining" : "Drained"}. Writers {gate.writers}, claimed commands {gate.commands}, datasource leases {gate.claims}, active jobs {gate.jobs}, queued commands {gate.queued}.
          </p>
        )}
        <div className="flex gap-2">
          <Button type="button" disabled={!!error || starting || checking}
            onClick={() => setConfirm(gate.paused ? { action: "resume", pause_id: gate.pause_id } : { action: "pause" })}>
            {action}
          </Button>
          <Dialog open={confirming} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{action}?</DialogTitle>
                <DialogDescription>
                  {gate.paused
                    ? "All upgraded RAG services will accept new work. Ingestors will claim queued commands and scheduled processing can run again."
                    : "This pauses all upgraded ingestors, cleanup, ontology processing and new writes. Active work finishes and queued commands wait for resume. Direct searches remain available. MCP requests and tool calls may be unavailable."}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setConfirm(null)}>Cancel</Button>
                <Button type="button" disabled={!!error || starting || checking} onClick={submit}>Confirm {gate.paused ? "resume" : "pause"}</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          <Button type="button" variant="outline" onClick={checkStatus} disabled={checking || starting}>Refresh status</Button>
        </div>
      </CardContent>
    </Card>
  );
}
