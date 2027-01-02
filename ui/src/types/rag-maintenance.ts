export type RagMaintenanceStatus =
  | { paused: false }
  | { paused: true; pause_id: string; writers: number; commands: number; claims: number; jobs: number; queued: number };

export type RagMaintenanceAction = { action: "pause" } | { action: "resume"; pause_id: string };
