import { redactSecrets } from "@/lib/crawl-stream";
import { chatTurnStreamEvents } from "@/lib/chat-turn-stream-events";
import type { StreamEvent } from "@/lib/streaming/types";
import { deduplicateByKey } from "@/lib/utils";
import type { ChatStore } from "@/store/chat-store";

const MAX_ISSUES = 4;
const CHAT_ROUTE = /^\/chat\/([^/]+)$/;
const SERVER_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MCP_UNAVAILABLE = /^MCP server '([^']+)' is unavailable\. Tools from this server will not work\.$/;
const MCP_STARTING = /^MCP server '([^']+)' is starting up and not ready yet — it will be retried\.$/;
const ISSUE_CODES = [
  "mcp_server_unavailable",
  "mcp_server_starting",
  "agent_configuration_needed",
  "response_interrupted",
  "chat_warning",
  "chat_error",
] as const;

type IssueCode = (typeof ISSUE_CODES)[number];
export type HelperChatIssue = { code: IssueCode; server_name?: string };

export function sanitizeHelperChatIssues(
  input: unknown,
  screenText: (value: string) => string = redactSecrets,
): HelperChatIssue[] {
  return Array.isArray(input) ? collectIssues(input.slice(0, MAX_ISSUES * 2), screenText) : [];
}

function collectIssues(input: unknown[], screenText: (value: string) => string): HelperChatIssue[] {
  const issues = new Map<string, HelperChatIssue>();
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const code = ISSUE_CODES.find(value => value === Reflect.get(item, "code"));
    if (!code) continue;
    const server_name = Reflect.get(item, "server_name");
    const safeServer = (code === "mcp_server_unavailable" || code === "mcp_server_starting") &&
      typeof server_name === "string" && SERVER_NAME.test(server_name) && screenText(server_name) === server_name;
    const issue: HelperChatIssue = { code, ...(safeServer && { server_name }) };
    issues.set(JSON.stringify(issue), issue);
    if (issues.size === MAX_ISSUES) break;
  }
  return [...issues.values()];
}

function issueForEvent(event: StreamEvent): HelperChatIssue | undefined {
  if (event.type === "error") return { code: "chat_error" };
  if (event.type !== "warning") return;
  const warning = event.warningData?.message ?? event.displayContent ?? "";
  const unavailable = MCP_UNAVAILABLE.exec(warning);
  if (unavailable) return { code: "mcp_server_unavailable", server_name: unavailable[1] };
  const starting = MCP_STARTING.exec(warning);
  if (starting) return { code: "mcp_server_starting", server_name: starting[1] };
  return { code: "chat_warning" };
}

type ChatSnapshot = Pick<ReturnType<ChatStore["getState"]>,
  "activeConversationId" | "conversations" | "streamingConversations" | "externalActivity">;

export function helperChatIssuesForPage(pathname: string, state: ChatSnapshot): HelperChatIssue[] {
  const routeId = CHAT_ROUTE.exec(pathname)?.[1];
  if (!routeId || !state.activeConversationId) return [];
  try {
    if (decodeURIComponent(routeId) !== state.activeConversationId) return [];
  } catch {
    return [];
  }
  const conversation = state.conversations.find(item => item.id === state.activeConversationId);
  if (!conversation || conversation.source === "autonomous" || conversation.accessLevel === "admin_audit") return [];
  const messages = deduplicateByKey(conversation.messages, message => message.id);
  const index = messages.findLastIndex(message => message.role === "assistant");
  const message = messages[index];
  if (!message) return [];
  const stream = state.streamingConversations.get(conversation.id);
  const remote = state.externalActivity[conversation.id];
  const streaming = stream
    ? stream.messageId === message.id
    : !!remote && index === messages.length - 1 && !message.isFinal && (!remote.turnId || remote.turnId === message.turnId);
  const events = chatTurnStreamEvents(conversation.streamEvents, messages, index, streaming);
  const visibleIssues = events.map(issueForEvent);
  if (!streaming && (message.turnStatus === "interrupted" || message.isInterrupted)) {
    if (message.error === "HARNESS_AGENT_NOT_READY") visibleIssues.push({ code: "agent_configuration_needed" });
    else visibleIssues.push({ code: "response_interrupted" });
  }
  return collectIssues(visibleIssues, redactSecrets);
}
