export const RAG_MIGRATION_STATES = [
  "unconfigured", "not_needed", "blocked", "ready", "running", "stopped", "failed", "verified", "live",
] as const;

export const RAG_MIGRATION_STAGES = ["drain", "snapshot", "import", "verify"] as const;

export const RAG_MIGRATION_REASONS = [
  "migration_disabled", "source_unconfigured", "writes_not_paused", "external_snapshot_required",
  "snapshot_unavailable", "upgrade_required",
] as const;

export const RAG_MIGRATION_FAILURES = [
  "interrupted", "legacy_source_unavailable", "legacy_source_empty", "active_legacy_jobs",
  "snapshot_invalid", "snapshot_unavailable", "destination_unavailable", "verification_failed",
  "migration_failed", "source_changed", "legacy_clients_connected", "legacy_unpause_failed",
] as const;

export const RAG_MIGRATION_EVENTS = [...RAG_MIGRATION_STAGES, "drained", "stopping", "stopped", "failed", "verified"] as const;

export interface GuidedRagMigration {
  id: "redis-to-mongo";
  kind: "guided";
  rag_state: RagStorageMigrationStatus["state"];
  status: "not_started" | "running" | "failed" | "completed";
}

export interface RagStorageMigrationStatus {
  state: (typeof RAG_MIGRATION_STATES)[number];
  writes_paused: boolean;
  run_id?: string;
  stopping?: boolean;
  scanned?: number;
  progress?: { completed: number; total: number; entries: number; size: number };
  activity?: { name: (typeof RAG_MIGRATION_EVENTS)[number]; at: string }[];
  drained?: boolean;
  drain_id?: string;
  active_jobs?: number;
  stage?: (typeof RAG_MIGRATION_STAGES)[number];
  reason?: (typeof RAG_MIGRATION_REASONS)[number];
  failure_code?: (typeof RAG_MIGRATION_FAILURES)[number];
  verified_records?: number;
  verified_at?: string;
}
