import type { InputFile } from "@/lib/file-attachments";
import {
  setPendingFirstMessage,
  takePendingFirstMessage,
} from "@/lib/pending-first-message";

describe("pending first message",() => {
  it("hands text and attachments to the matching conversation once",() => {
    const files: InputFile[] = [{
      name: "example.txt",
      mime_type: "text/plain",
      data: "ZXhhbXBsZQ==",
    }];

    setPendingFirstMessage("conversation-primary","Summarize this",files);

    expect(takePendingFirstMessage("conversation-secondary")).toBeNull();
    expect(takePendingFirstMessage("conversation-primary")).toEqual({
      text: "Summarize this",
      files,
    });
    expect(takePendingFirstMessage("conversation-primary")).toBeNull();
  });
});

it("keeps the first file draft while a second text-only conversation opens", () => {
  const files = [{ name: "first.txt", mime_type: "text/plain", data: "YQ==" }];
  setPendingFirstMessage("first", "read", files);
  expect(takePendingFirstMessage("first", true)).toBeNull();
  setPendingFirstMessage("second", "hello");
  expect(takePendingFirstMessage("second", true)).toEqual({ text: "hello", files: [] });
  expect(takePendingFirstMessage("first")).toEqual({ text: "read", files });
  expect(takePendingFirstMessage("first")).toBeNull();
});
