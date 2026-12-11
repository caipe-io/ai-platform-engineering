import { act, renderHook } from "@testing-library/react";

import type { SlimTeamActivitySummary } from "@/lib/chat-coordination";
import { useTeamRoomOpen } from "../use-team-room-open";

type Props = { conversationId: string; available: boolean; turns?: SlimTeamActivitySummary[] };

function turn(turnId: string, live: boolean): SlimTeamActivitySummary {
  return { turnId, participantCount: 2, deliveries: 0, ...(live ? { live: {} as SlimTeamActivitySummary["live"] } : {}) };
}

function setup(initial: Props) {
  return renderHook(({ conversationId, available, turns }: Props) => useTeamRoomOpen(conversationId, available, turns), { initialProps: initial });
}

describe("useTeamRoomOpen", () => {
  it("stays closed until a team turn is live", () => {
    const { result } = setup({ conversationId: "chat-1", available: true, turns: [turn("t1", false)] });
    expect(result.current[0]).toBe(false);
  });

  it("switches to the room for a live turn and keeps it open after the turn ends", () => {
    const { result, rerender } = setup({ conversationId: "chat-1", available: true, turns: [turn("t1", true)] });
    expect(result.current[0]).toBe(true);
    rerender({ conversationId: "chat-1", available: true, turns: [turn("t1", false)] });
    expect(result.current[0]).toBe(true);
  });

  it("keeps the room closed for the dismissed turn and switches back on the next turn", () => {
    const { result, rerender } = setup({ conversationId: "chat-1", available: true, turns: [turn("t1", true)] });
    act(() => result.current[1](false));
    expect(result.current[0]).toBe(false);
    rerender({ conversationId: "chat-1", available: true, turns: [turn("t1", true)] });
    expect(result.current[0]).toBe(false);
    rerender({ conversationId: "chat-1", available: true, turns: [turn("t2", true), turn("t1", false)] });
    expect(result.current[0]).toBe(true);
  });

  it("switches on the next turn after the room was closed between turns", () => {
    const { result, rerender } = setup({ conversationId: "chat-1", available: true, turns: [turn("t1", false)] });
    act(() => result.current[1](true));
    act(() => result.current[1](false));
    expect(result.current[0]).toBe(false);
    rerender({ conversationId: "chat-1", available: true, turns: [turn("t2", true), turn("t1", false)] });
    expect(result.current[0]).toBe(true);
  });

  it("never opens when the room is unavailable", () => {
    const { result } = setup({ conversationId: "chat-1", available: false, turns: [turn("t1", true)] });
    expect(result.current[0]).toBe(false);
  });

  it("starts closed in another chat", () => {
    const { result, rerender } = setup({ conversationId: "chat-1", available: true, turns: [turn("t1", false)] });
    act(() => result.current[1](true));
    rerender({ conversationId: "chat-2", available: true, turns: [] });
    expect(result.current[0]).toBe(false);
  });
});
