import { Terminal } from "lucide-react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CopyButton } from "@/components/ui/copy-button";
import { getConfig } from "@/lib/config";
import { platformMcpName } from "@/lib/platform-mcp/branding";

export function PlatformConnectionSettings({ endpoint }: { endpoint: string | null }) {
  const appName = getConfig("appName");
  const alias = platformMcpName(appName);
  const clients = endpoint ? [
    { name: "Codex", copyLabel: "Copy Codex commands", snippet: `codex mcp add ${alias} --url ${JSON.stringify(endpoint)}

# Sign in again if prompted
codex mcp login ${alias}` },
    { name: "Claude Code", copyLabel: "Copy Claude Code commands", snippet: `claude mcp add --transport http ${alias} ${JSON.stringify(endpoint)}
claude mcp login ${alias}` },
    {
      name: "OpenCode",
      copyLabel: "Copy OpenCode configuration",
      instructions: (
        <>
          Copy the configuration into your project’s <code>opencode.json</code> or <code>opencode.jsonc</code> file.
          If the file already exists, merge the <code>{alias}</code> entry into <code>mcp.servers</code>.
          Run <code>opencode mcp auth {alias}</code> from the project to sign in or reconnect.
        </>
      ),
      snippet: JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        mcp: { servers: { [alias]: { type: "remote", url: endpoint } } },
      }, null, 2),
    },
  ] : [];

  return (
    <div data-tour="platform-mcp-connect">
      <Card data-tour="platform-mcp-client-config">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Terminal className="size-4" /> Connect to {appName} MCP</CardTitle>
          <CardDescription>
            {endpoint
              ? `Sign in to ${appName} in your browser when prompted. Your client stays connected between sign-ins.`
              : "External client sign-in is unavailable on this deployment."}
          </CardDescription>
        </CardHeader>
        {endpoint && (
          <CardContent className="space-y-5">
            {clients.map(({ name, copyLabel, instructions, snippet }) => (
              <div key={name} className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-medium">{name}</h2>
                  <CopyButton value={snippet} label={copyLabel} />
                </div>
                {instructions && <p className="text-sm text-muted-foreground">{instructions}</p>}
                <pre className="overflow-auto rounded-md bg-muted p-3 text-xs"><code>{snippet}</code></pre>
              </div>
            ))}
          </CardContent>
        )}
      </Card>
    </div>
  );
}
