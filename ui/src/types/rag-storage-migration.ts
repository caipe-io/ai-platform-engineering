export const RAG_MIGRATION_STATES = [
  "unconfigured", "not_needed", "blocked", "ready", "running", "failed", "verified", "live",
] as const;

export const RAG_MIGRATION_STAGES = ["snapshot", "import", "verify"] as const;

export const RAG_MIGRATION_REASONS = [
  "migration_disabled", "source_unconfigured", "writes_not_paused", "external_snapshot_required",
  "snapshot_unavailable",
] as const;

export const RAG_MIGRATION_FAILURES = [
  "interrupted", "legacy_source_unavailable", "legacy_source_empty", "active_legacy_jobs",
  "snapshot_invalid", "snapshot_unavailable", "destination_unavailable", "verification_failed",
  "migration_failed",
] as const;

export interface RagStorageMigrationStatus {
  state: (typeof RAG_MIGRATION_STATES)[number];
  writes_paused: boolean;
  stage?: (typeof RAG_MIGRATION_STAGES)[number];
  reason?: (typeof RAG_MIGRATION_REASONS)[number];
  failure_code?: (typeof RAG_MIGRATION_FAILURES)[number];
  verified_records?: number;
  verified_at?: string;
}
