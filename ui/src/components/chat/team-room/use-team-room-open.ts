"use client";

import { useCallback, useState } from "react";
import type { SlimTeamActivitySummary } from "@/lib/chat-coordination";

interface RoomState {
  conversationId?: string;
  open: boolean;
  /** The turn the owner closed the room during; only that turn stays closed. */
  dismissedTurnId?: string;
}

/**
 * Whether the Team Room tab is selected in a chat.
 *
 * - Each live `@team` turn switches to the room.
 * - Closing the room, or choosing another tab, keeps it closed for that turn only.
 * - An auto-opened room stays open after the turn ends, so its replay stays in view.
 */
export function useTeamRoomOpen(
  conversationId: string | undefined,
  available: boolean,
  turns: SlimTeamActivitySummary[] | undefined,
): readonly [boolean, (open: boolean) => void] {
  const latestTurnId = turns?.[0]?.turnId;
  const liveTurnId = turns?.[0]?.live ? latestTurnId : undefined;
  const [room, setRoom] = useState<RoomState>({ conversationId, open: false });
  const state: RoomState = room.conversationId === conversationId ? room : { conversationId, open: false };
  const autoOpen = available && liveTurnId !== undefined && liveTurnId !== state.dismissedTurnId;
  if (autoOpen && !state.open) setRoom({ ...state, open: true });
  const setOpen = useCallback(
    (open: boolean) => setRoom({ conversationId, open, dismissedTurnId: open ? undefined : latestTurnId }),
    [conversationId, latestTurnId],
  );
  return [available && (state.open || autoOpen), setOpen] as const;
}
