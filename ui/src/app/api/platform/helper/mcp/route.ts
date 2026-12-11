import type { NextRequest } from "next/server";

import { platformMcpGet, platformMcpPost } from "@/lib/platform-mcp/transport.server";

export function POST(request: NextRequest) { return platformMcpPost(request, true); }
export function GET(request: NextRequest) { return platformMcpGet(request, true); }
