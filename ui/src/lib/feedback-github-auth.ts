import { createPrivateKey, sign } from "node:crypto";

import { ApiError } from "@/lib/api-middleware";

export type FeedbackGitHubAuth =
  | { token: string }
  | { appId: string; privateKey: string };

export function feedbackGitHubAuth(token?: string): FeedbackGitHubAuth | undefined {
  const appId = process.env.FEEDBACK_GITHUB_APP_ID?.trim();
  const privateKey = process.env.FEEDBACK_GITHUB_APP_PRIVATE_KEY?.trim();
  if (appId || privateKey) {
    if (!appId || !/^[1-9][0-9]*$/.test(appId) || !privateKey) {
      throw new ApiError("Configure both the feedback GitHub App ID and private key", 503);
    }
    return { appId, privateKey };
  }
  const fallback = token?.trim();
  return fallback ? { token: fallback } : undefined;
}

function appJwt(appId: string, privateKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ iss: appId, iat: now - 60, exp: now + 5 * 60 })).toString("base64url");
  const input = `${header}.${claims}`;
  try {
    const key = createPrivateKey(privateKey.replace(/\\n/g, "\n"));
    if (key.asymmetricKeyType !== "rsa") throw new Error("Expected an RSA key");
    return `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`;
  } catch {
    throw new ApiError("The feedback GitHub App private key is invalid", 503);
  }
}

async function appRequest(path: string, jwt: string, signal: AbortSignal, body?: object) {
  signal.throwIfAborted();
  const operation = body ? "mint_installation_token" : "lookup_installation";
  const timeout = AbortSignal.timeout(15000);
  let failure: "transport" | "invalid_response" = "transport";
  try {
    const response = await fetch(`https://api.github.com${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json",
        "Content-Type": "application/json", "X-GitHub-Api-Version": "2026-03-10",
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.any([signal, timeout]),
    });
    if (response.ok) {
      failure = "invalid_response";
      return await response.json();
    }
    console.error("[feedback/github] GitHub App authentication failed", { operation, status: response.status });
  } catch (error) {
    if (signal.aborted) throw error;
    console.error("[feedback/github] GitHub App authentication failed", {
      operation,
      reason: timeout.aborted ? "timeout" : failure,
    });
  }
  throw new ApiError("GitHub could not authorize the feedback app for its repository", 502);
}

export async function feedbackGitHubToken(
  auth: FeedbackGitHubAuth, repo: string, permission: "issues" | "contents", signal: AbortSignal,
): Promise<string> {
  if ("token" in auth) return auth.token;
  const jwt = appJwt(auth.appId, auth.privateKey);
  const installation = await appRequest(`/repos/${repo}/installation`, jwt, signal);
  if (!Number.isSafeInteger(installation?.id) || installation.id < 1) {
    throw new ApiError("GitHub returned an invalid feedback app installation", 502);
  }
  const [, name] = repo.split("/");
  const result = await appRequest(`/app/installations/${installation.id}/access_tokens`, jwt, signal, {
    repositories: [name], permissions: { [permission]: "write" },
  });
  if (typeof result?.token !== "string" || !result.token.trim()) {
    throw new ApiError("GitHub did not return a feedback app installation token", 502);
  }
  return result.token;
}
