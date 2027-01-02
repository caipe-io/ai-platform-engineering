/**
 * Unit tests for shared utility functions.
 *
 * Tests cover:
 * - deduplicateByKey: Message deduplication for React key collision prevention
 * - formatTimestamp: Date formatting for chat messages
 * - formatDate: Date formatting for headers
 * - generateId: UUID generation
 * - truncateText: Text truncation with ellipsis
 * - parseSSELine: SSE line parsing
 *
 * @jest-environment node
 */

import {
  deduplicateByKey,
  formatTimestamp,
  formatDate,
  generateId,
  truncateText,
  parseSSELine,
} from "../utils";

// ─────────────────────────────────────────────────────────────────────────────
// deduplicateByKey
// ─────────────────────────────────────────────────────────────────────────────
describe("deduplicateByKey", () => {
  // Minimal message type matching the chat store's Message shape
  interface TestMessage {
    id: string;
    role: "user" | "assistant";
    content: string;
    created_at?: string;
  }

  it("should return an empty array when given an empty array", () => {
    const result = deduplicateByKey<TestMessage>([], (m) => m.id);
    expect(result).toEqual([]);
    expect(result).toHaveLength(0);
  });

  it("should return the same array when there are no duplicates", () => {
    const messages: TestMessage[] = [
      { id: "a", role: "user", content: "hello" },
      { id: "b", role: "assistant", content: "hi" },
      { id: "c", role: "user", content: "how are you?" },
    ];

    const result = deduplicateByKey(messages, (m) => m.id);
    expect(result).toHaveLength(3);
    expect(result).toEqual(messages);
  });

  it("should keep the first occurrence of duplicate IDs", () => {
    const messages: TestMessage[] = [
      { id: "a", role: "user", content: "first version" },
      { id: "b", role: "assistant", content: "reply" },
      { id: "a", role: "user", content: "second version (dup)" },
    ];

    const result = deduplicateByKey(messages, (m) => m.id);
    expect(result).toHaveLength(2);
    expect(result[0].content).toBe("first version");
    expect(result[1].content).toBe("reply");
  });

  it("should handle multiple duplicates of the same ID", () => {
    const messages: TestMessage[] = [
      { id: "x", role: "user", content: "v1" },
      { id: "x", role: "user", content: "v2" },
      { id: "x", role: "user", content: "v3" },
      { id: "y", role: "assistant", content: "response" },
    ];

    const result = deduplicateByKey(messages, (m) => m.id);
    expect(result).toHaveLength(2);
    expect(result[0].id).toBe("x");
    expect(result[0].content).toBe("v1");
    expect(result[1].id).toBe("y");
  });

  it("should handle the exact React key collision scenario from the bug report", () => {
    // Simulates the actual bug: duplicate message ID fab23966-3d2e-417d-bcb9-379517858bd2
    const duplicateId = "fab23966-3d2e-417d-bcb9-379517858bd2";
    const messages: TestMessage[] = [
      { id: "msg-1", role: "user", content: "howdy" },
      { id: duplicateId, role: "assistant", content: "Hello! How can I help?" },
      { id: "msg-2", role: "user", content: "what's up?" },
      { id: duplicateId, role: "assistant", content: "Hello! How can I help? (duplicate from localStorage)" },
    ];

    const result = deduplicateByKey(messages, (m) => m.id);
    expect(result).toHaveLength(3);

    // Verify the first occurrence is kept
    const kept = result.find((m) => m.id === duplicateId);
    expect(kept).toBeDefined();
    expect(kept!.content).toBe("Hello! How can I help?");

    // Verify no duplicate keys exist
    const ids = result.map((m) => m.id);
    const uniqueIds = new Set(ids);
    expect(ids.length).toBe(uniqueIds.size);
  });

  it("should handle all messages being duplicates", () => {
    const messages: TestMessage[] = [
      { id: "same-id", role: "user", content: "v1" },
      { id: "same-id", role: "user", content: "v2" },
      { id: "same-id", role: "user", content: "v3" },
    ];

    const result = deduplicateByKey(messages, (m) => m.id);
    expect(result).toHaveLength(1);
    expect(result[0].content).toBe("v1");
  });

  it("should work with a custom key function (not just .id)", () => {
    interface Item {
      name: string;
      value: number;
    }

    const items: Item[] = [
      { name: "alpha", value: 1 },
      { name: "beta", value: 2 },
      { name: "alpha", value: 3 },
      { name: "gamma", value: 4 },
      { name: "beta", value: 5 },
    ];

    const result = deduplicateByKey(items, (item) => item.name);
    expect(result).toHaveLength(3);
    expect(result.map((i) => i.name)).toEqual(["alpha", "beta", "gamma"]);
    expect(result[0].value).toBe(1);
    expect(result[1].value).toBe(2);
    expect(result[2].value).toBe(4);
  });

  it("should not mutate the original array", () => {
    const original: TestMessage[] = [
      { id: "a", role: "user", content: "hello" },
      { id: "a", role: "user", content: "duplicate" },
    ];

    const originalLength = original.length;
    const result = deduplicateByKey(original, (m) => m.id);

    // Original should be untouched
    expect(original).toHaveLength(originalLength);
    expect(original[1].content).toBe("duplicate");

    // Result should be deduplicated
    expect(result).toHaveLength(1);
  });

  it("should handle a single-element array", () => {
    const messages: TestMessage[] = [
      { id: "only-one", role: "user", content: "solo" },
    ];

    const result = deduplicateByKey(messages, (m) => m.id);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(messages[0]);
  });

  it("should handle large arrays efficiently", () => {
    // Simulate a realistic conversation with 200 messages, some duplicates
    const messages: TestMessage[] = [];
    for (let i = 0; i < 200; i++) {
      messages.push({
        id: `msg-${i % 150}`, // Creates duplicates for indices 0-49
        role: i % 2 === 0 ? "user" : "assistant",
        content: `message ${i}`,
      });
    }

    const start = performance.now();
    const result = deduplicateByKey(messages, (m) => m.id);
    const elapsed = performance.now() - start;

    expect(result).toHaveLength(150);
    // Should complete in well under 100ms even for 200 messages
    expect(elapsed).toBeLessThan(100);
  });

  it("should preserve original ordering of first occurrences", () => {
    const messages: TestMessage[] = [
      { id: "c", role: "user", content: "third" },
      { id: "a", role: "assistant", content: "first" },
      { id: "b", role: "user", content: "second" },
      { id: "a", role: "assistant", content: "first duplicate" },
      { id: "c", role: "user", content: "third duplicate" },
    ];

    const result = deduplicateByKey(messages, (m) => m.id);
    expect(result.map((m) => m.id)).toEqual(["c", "a", "b"]);
  });

  it("should handle concurrent duplicate pairs (localStorage + MongoDB sync race)", () => {
    // This simulates the actual race condition that causes React key collisions:
    // localStorage rehydrates messages, then MongoDB sync adds the same messages
    const localMessages: TestMessage[] = [
      { id: "msg-1", role: "user", content: "hello", created_at: "2026-02-08T10:00:00.000Z" },
      { id: "msg-2", role: "assistant", content: "hi there", created_at: "2026-02-08T10:00:01.000Z" },
    ];

    const mongoMessages: TestMessage[] = [
      { id: "msg-1", role: "user", content: "hello", created_at: "2026-02-08T10:00:00.000Z" },
      { id: "msg-2", role: "assistant", content: "hi there", created_at: "2026-02-08T10:00:01.000Z" },
    ];

    // Both sources merged (simulating the race condition)
    const merged = [...localMessages, ...mongoMessages];
    expect(merged).toHaveLength(4);

    const result = deduplicateByKey(merged, (m) => m.id);
    expect(result).toHaveLength(2);
    expect(result[0].id).toBe("msg-1");
    expect(result[1].id).toBe("msg-2");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// formatTimestamp
// ─────────────────────────────────────────────────────────────────────────────
describe("formatTimestamp", () => {
  it("should format a date to HH:MM:SS in 24-hour format", () => {
    // Note: exact output depends on locale, but structure should be consistent
    const date = new Date("2026-02-08T14:30:45.000Z");
    const result = formatTimestamp(date);
    // Should contain two colons (HH:MM:SS)
    expect(result.split(":")).toHaveLength(3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// formatDate
// ─────────────────────────────────────────────────────────────────────────────
describe("formatDate", () => {
  it("should format a date with month, day, and year", () => {
    const date = new Date("2026-02-08T00:00:00.000Z");
    const result = formatDate(date);
    // Should contain the year
    expect(result).toContain("2026");
    expect(typeof result).toBe("string");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// generateId
// ─────────────────────────────────────────────────────────────────────────────
describe("generateId", () => {
  it("should generate unique IDs on each call", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      ids.add(generateId());
    }
    expect(ids.size).toBe(100);
  });

  it("returns a lowercase version 4 UUID", () => {
    const id = generateId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// truncateText
// ─────────────────────────────────────────────────────────────────────────────
describe("truncateText", () => {
  it("should return the original text if shorter than maxLength", () => {
    expect(truncateText("hello", 10)).toBe("hello");
  });

  it("should return the original text if exactly maxLength", () => {
    expect(truncateText("hello", 5)).toBe("hello");
  });

  it("should truncate and add ellipsis if longer than maxLength", () => {
    expect(truncateText("hello world", 5)).toBe("hello...");
  });

  it("should handle empty string", () => {
    expect(truncateText("", 5)).toBe("");
  });

  it("should handle maxLength of 0", () => {
    expect(truncateText("hello", 0)).toBe("...");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// parseSSELine
// ─────────────────────────────────────────────────────────────────────────────
describe("parseSSELine", () => {
  it("should return null for empty string", () => {
    expect(parseSSELine("")).toBeNull();
  });

  it("should return null for comment lines (starting with ':')", () => {
    expect(parseSSELine(": this is a comment")).toBeNull();
  });

  it("should parse event lines", () => {
    expect(parseSSELine("event: custom_type")).toEqual({ event: "custom_type" });
  });

  it("should parse data lines", () => {
    expect(parseSSELine("data: {\"key\":\"value\"}")).toEqual({
      data: '{"key":"value"}',
    });
  });

  it("should return null for lines that are neither event, data, nor comment", () => {
    expect(parseSSELine("id: 123")).toBeNull();
    expect(parseSSELine("retry: 5000")).toBeNull();
    expect(parseSSELine("random text")).toBeNull();
  });

  it("should trim whitespace from event value", () => {
    expect(parseSSELine("event:   spaced  ")).toEqual({ event: "spaced" });
  });

  it("should trim whitespace from data value", () => {
    expect(parseSSELine("data:   spaced  ")).toEqual({ data: "spaced" });
  });

  it("should handle event with no value", () => {
    expect(parseSSELine("event:")).toEqual({ event: "" });
  });

  it("should handle data with no value", () => {
    expect(parseSSELine("data:")).toEqual({ data: "" });
  });

  it("should handle data containing colons", () => {
    expect(parseSSELine("data: http://example.com:8080")).toEqual({
      data: "http://example.com:8080",
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// formatRelativeTimeCompact
// ─────────────────────────────────────────────────────────────────────────────
import { formatRelativeTimeCompact } from "../utils";

describe("formatRelativeTimeCompact", () => {
  it("buckets seconds-old timestamps as 'Just now'", () => {
    const thirtySecondsAgo = new Date(Date.now() - 30_000);
    expect(formatRelativeTimeCompact(thirtySecondsAgo)).toBe("Just now");
  });

  it("buckets minute-scale timestamps as Nm ago and hour-scale as Nh ago", () => {
    const ninetyMinutesAgo = new Date(Date.now() - 90 * 60_000);
    // 90 min = 1h (floor)
    expect(formatRelativeTimeCompact(ninetyMinutesAgo)).toBe("1h ago");

    const fortyMinutesAgo = new Date(Date.now() - 40 * 60_000);
    expect(formatRelativeTimeCompact(fortyMinutesAgo)).toBe("40m ago");
  });

  it("treats numeric input as Unix seconds and converts correctly", () => {
    // 2 days ago expressed as Unix seconds
    const twoDaysAgoSec = Math.floor(Date.now() / 1000) - 2 * 86400;
    expect(formatRelativeTimeCompact(twoDaysAgoSec)).toBe("2d ago");
  });

  it("falls back to toLocaleDateString for dates older than 7 days", () => {
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
    const result = formatRelativeTimeCompact(tenDaysAgo);
    // Should NOT end with "ago" — it's a locale date string
    expect(result).not.toContain("ago");
    expect(result).not.toBe("Just now");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// formatFreshUntil / formatNextReload / isRefreshOverdue
// ─────────────────────────────────────────────────────────────────────────────
import { formatFreshUntil, formatNextReload, isRefreshOverdue } from "../utils";

describe("formatFreshUntil", () => {
  it("returns 'Fresh for ...' when timestamp is in the future", () => {
    const oneHourFromNow = Math.floor(Date.now() / 1000) + 3600;
    const result = formatFreshUntil(oneHourFromNow);
    expect(result).toMatch(/^Fresh for /);
  });

  it("returns 'Stale ... ago' when timestamp is in the past", () => {
    const twoHoursAgo = Math.floor(Date.now() / 1000) - 7200;
    const result = formatFreshUntil(twoHoursAgo);
    expect(result).toMatch(/^Stale .+ ago$/);
  });
});

describe("formatNextReload", () => {
  it("returns 'Never updated' when lastUpdated is null", () => {
    expect(formatNextReload(null, 86400)).toBe("Never updated");
    expect(formatNextReload(undefined, 86400)).toBe("Never updated");
  });

  it("returns 'Reloads in ...' when next reload is in the future", () => {
    const justNow = Math.floor(Date.now() / 1000);
    // reload interval = 1 hour → next reload is 1h from now
    const result = formatNextReload(justNow, 3600);
    expect(result).toMatch(/^Reloads in /);
  });

  it("returns 'Refresh overdue by ...' when past the reload window", () => {
    const longAgo = Math.floor(Date.now() / 1000) - 200_000;
    // reload interval = 3600 → overdue by ~54h
    const result = formatNextReload(longAgo, 3600);
    expect(result).toMatch(/^Refresh overdue by /);
  });
});

describe("isRefreshOverdue", () => {
  it("returns false for null/undefined (never updated datasource)", () => {
    expect(isRefreshOverdue(null, 86400)).toBe(false);
    expect(isRefreshOverdue(undefined, 86400)).toBe(false);
  });

  it("returns false when within the reload window", () => {
    const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 300;
    expect(isRefreshOverdue(fiveMinutesAgo, 86400)).toBe(false);
  });

  it("returns true when past the reload window", () => {
    const twoDaysAgo = Math.floor(Date.now() / 1000) - 2 * 86400;
    // reload interval = 1 day → overdue by 1 day
    expect(isRefreshOverdue(twoDaysAgo, 86400)).toBe(true);
  });
});
