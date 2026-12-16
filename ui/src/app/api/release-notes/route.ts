import { parseReleaseNotesMarkdown } from "@/lib/release-notes-markdown";
import { normalizeReleaseNotesOverride, validateReleaseNotesOverride, hasReleaseNotesOverride, MAX_RELEASE_NOTES_LENGTH } from "@/lib/release-notes-override";
import fs from "fs";
import { NextRequest,NextResponse } from "next/server";
import path from "path";

import { getCollection } from "@/lib/mongodb";
import { PLATFORM_CONFIG_ID } from "@/lib/platform-default-agent";
import { ApiError, getAuthFromBearerOrSession } from "@/lib/api-middleware";
import { isValidReleaseNotesRef, parseReleaseNotesRepository } from "@/lib/release-notes-ref";
import { approvedReleaseNotesRepository } from "@/lib/release-notes-config";
import { getOrLoad, type CachePolicy } from "@/lib/server-cache";

export const dynamic = "force-dynamic";

const GITHUB_OWNER = "caipe-io";
const GITHUB_REPO = "ai-platform-engineering";
const GITHUB_REF = "main";
const RELEASES_DIR = "docs/releases";
const CONTENTS_API_URL = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${RELEASES_DIR}?ref=${GITHUB_REF}`;
const RAW_BASE_URL = `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_REF}/${RELEASES_DIR}`;

// Curated posts include patch releases; an X-Y-0 post also covers its minor series.
const RELEASE_FILE_PATTERN = /release-(\d+)-(\d+)-(\d+)\.mdx?$/i;

const RELEASE_TTL_MS = 10 * 60 * 1000;
const RELEASE_CACHE = {
  freshMs: RELEASE_TTL_MS,
  staleMs: RELEASE_TTL_MS,
  loadPool: "routes",
  allowLocalOnContention: true,
} as const;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

interface ReleaseFile {
  name: string;
  version: string;
  localPath?: string;
}

interface GithubCompareCommit {
  sha: string;
  commit?: {
    message?: string;
    author?: { date?: string | null } | null;
    committer?: { date?: string | null } | null;
  };
}

interface GithubComparePage {
  commits?: GithubCompareCommit[];
}

interface CompareReleaseNotes {
  title: string;
  date: string;
  body: string;
  changelogUrl: string;
}

class ReleaseSourceUnavailable extends Error {}

// A missing source can trigger a fallback, but must remain retryable.
async function cachedReleaseSource<T>(
  policy: Pick<CachePolicy, "namespace" | "maxEntries" | "localOnly">,
  key: unknown,
  load: () => Promise<T | null>,
): Promise<T | null> {
  try {
    const result = await getOrLoad({ ...RELEASE_CACHE, ...policy }, key, async () => {
      const value = await load();
      if (value === null) throw new ReleaseSourceUnavailable();
      return value;
    });
    return result.value;
  } catch (error) {
    if (error instanceof ReleaseSourceUnavailable) return null;
    throw error;
  }
}

export interface ReleaseNotesResponse {
  requestedVersion: string;
  matchedVersion: string | null;
  title: string | null;
  date: string | null;
  body: string | null;
  source: "manual" | "repository-markdown" | "generated" | "github-compare" | "github" | "local" | "none";
  changelogUrl: string | null;
  markdownBaseUrl?: string;
  error?: string;
}

interface MainIncrementReleaseNotes {
  version: string;
  title: string;
  date: string;
  body: string;
  changelogUrl: string;
}

interface GithubRepository {
  owner: string;
  repository: string;
}

interface ConfiguredGithubCompare {
  repository: GithubRepository;
  previousCommit: string;
  latestCommit: string;
}

function parseGithubRepositoryUrl(value: string): GithubRepository | null {
  return parseReleaseNotesRepository(value);
}

async function readConfiguredGithubCompare(): Promise<ConfiguredGithubCompare | null> {
  const collection = await getCollection<{ _id: string; release_notes?: unknown }>("platform_config");
  const document = await collection.findOne({ _id: PLATFORM_CONFIG_ID } as never);
  if (!document?.release_notes || typeof document.release_notes !== "object") return null;
  const config = document.release_notes as Record<string, unknown>;
  const repositoryUrl = typeof config.repository_url === "string" ? config.repository_url.trim() : "";
  const previousCommit = typeof config.previous_commit === "string" ? config.previous_commit.trim() : "";
  const latestCommit = typeof config.latest_commit === "string" ? config.latest_commit.trim() : "";
  // Recheck deployment policy before consulting the compare cache or GitHub.
  // Existing DB settings must not retain access after a repository is removed.
  const approvedRepository = approvedReleaseNotesRepository(repositoryUrl);
  const repository = approvedRepository ? parseGithubRepositoryUrl(approvedRepository) : null;
  if (
    !repository ||
    !isValidReleaseNotesRef(previousCommit) ||
    !isValidReleaseNotesRef(latestCommit)
  ) {
    return null;
  }
  return { repository, previousCommit, latestCommit };
}

function markdownText(value: string): string {
  return value.replace(/([\\`*_[\]<>])/g, "\\$1");
}

function classifyCommitSubject(subject: string): {
  category: "features" | "fixes" | "security" | "performance" | "docs" | "maintenance";
  pullRequest: string | null;
  scope: string | null;
  text: string;
} {
  const pullRequestMatch = subject.match(/\s+\(#(\d+)\)$/);
  const pullRequest = pullRequestMatch?.[1] ?? null;
  const withoutPullRequest = pullRequestMatch
    ? subject.slice(0, pullRequestMatch.index).trim()
    : subject.trim();
  const conventional = withoutPullRequest.match(
    /^(feat|fix|docs|perf|security|refactor|chore|build|ci|test)(?:\(([^)]+)\))?:\s*(.+)$/i,
  );
  if (!conventional) {
    return { category: "maintenance", pullRequest, scope: null, text: withoutPullRequest };
  }

  const [, rawType, scope, text] = conventional;
  const type = rawType.toLowerCase();
  const category =
    type === "feat"
      ? "features"
      : type === "fix"
        ? "fixes"
        : type === "security"
          ? "security"
          : type === "docs"
            ? "docs"
            : type === "perf"
              ? "performance"
              : "maintenance";
  return { category, pullRequest, scope: scope ?? null, text };
}

function renderCompareMarkdown(
  commits: GithubCompareCommit[],
  repository: GithubRepository,
  previousCommit: string,
  latestCommit: string,
  compareUrl: string,
): string {
  const groups = new Map<
    ReturnType<typeof classifyCommitSubject>["category"],
    { heading: string; entries: string[] }
  >([
    ["features", { heading: "What's New", entries: [] }],
    ["fixes", { heading: "Bug Fixes", entries: [] }],
    ["security", { heading: "Security", entries: [] }],
    ["performance", { heading: "Performance", entries: [] }],
    ["docs", { heading: "Documentation", entries: [] }],
    ["maintenance", { heading: "Maintenance", entries: [] }],
  ]);

  for (const commit of commits) {
    const subject = commit.commit?.message?.split("\n", 1)[0]?.trim() || commit.sha;
    const change = classifyCommitSubject(subject);
    const scope = change.scope ? `**${markdownText(change.scope)}**: ` : "";
    const target = change.pullRequest
      ? `https://github.com/${repository.owner}/${repository.repository}/pull/${change.pullRequest}`
      : `https://github.com/${repository.owner}/${repository.repository}/commit/${commit.sha}`;
    const label = change.pullRequest ? `#${change.pullRequest}` : commit.sha.slice(0, 9);
    groups.get(change.category)?.entries.push(
      `- ${scope}${markdownText(change.text)} ([${label}](${target}))`,
    );
  }

  const sections = [
    `> Changes from \`${previousCommit.slice(0, 12)}\` through \`${latestCommit.slice(0, 12)}\`.`,
  ];
  for (const { heading, entries } of groups.values()) {
    if (entries.length > 0) sections.push(`## ${heading}\n\n${entries.join("\n")}`);
  }
  if (commits.length === 0) {
    sections.push("## Maintenance\n\nNo changes were found in the configured commit range.");
  }
  sections.push(`[Compare all changes](${compareUrl})`);
  return sections.join("\n\n");
}

async function readGithubCompareReleaseNotes(
  repository: GithubRepository,
  previousCommit: string,
  latestCommit: string,
): Promise<CompareReleaseNotes | null> {
  // The active comparison may include private commit subjects.
  return cachedReleaseSource(
    { namespace: "release-notes.compare", localOnly: true, maxEntries: 1 },
    { repository, previousCommit, latestCommit },
    () => fetchGithubCompareReleaseNotes(repository, previousCommit, latestCommit),
  );
}

async function fetchGithubCompareReleaseNotes(
  repository: GithubRepository,
  previousCommit: string,
  latestCommit: string,
): Promise<CompareReleaseNotes | null> {
  const commits: GithubCompareCommit[] = [];
  const compareRange = `${encodeURIComponent(previousCommit)}...${encodeURIComponent(latestCommit)}`;
  const compareUrl = `https://github.com/${repository.owner}/${repository.repository}/compare/${compareRange}`;
  // Prefer the UI's standard GitHub token. The PAT name remains a compatibility
  // fallback for older Compose deployments.
  const token =
    process.env.RELEASE_NOTES_GITHUB_TOKEN?.trim() ||
    process.env.GITHUB_TOKEN?.trim() ||
    process.env.GITHUB_PERSONAL_ACCESS_TOKEN?.trim();
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    for (let page = 1; page <= 10; page += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const apiUrl =
        `https://api.github.com/repos/${encodeURIComponent(repository.owner)}/` +
        `${encodeURIComponent(repository.repository)}/compare/${compareRange}` +
        `?per_page=100&page=${page}`;
      let response: Response;
      let payload: GithubComparePage;
      try {
        response = await fetch(apiUrl, {
          signal: controller.signal,
          headers,
          cache: "no-store",
          redirect: "error",
        });
        if (!response.ok) return null;
        payload = (await response.json()) as GithubComparePage;
      } finally {
        clearTimeout(timeout);
      }
      if (!Array.isArray(payload.commits)) return null;
      const pageCommits = payload.commits;
      commits.push(
        ...pageCommits.filter(
          (commit): commit is GithubCompareCommit =>
            typeof commit?.sha === "string" && COMMIT_SHA_PATTERN.test(commit.sha),
        ),
      );
      if (pageCommits.length < 100) break;
      // Do not publish a silently incomplete comparison at the bounded limit.
      if (page === 10) return null;
    }
  } catch (error) {
    console.warn("[Release Notes API] GitHub compare request failed:", error);
    return null;
  }

  const lastCommit = commits.at(-1);
  const dateValue = lastCommit?.commit?.committer?.date ?? lastCommit?.commit?.author?.date ?? null;
  const notes: CompareReleaseNotes = {
    title: `Changes ${previousCommit.slice(0, 9)} → ${latestCommit.slice(0, 9)}`,
    date: dateValue ? dateValue.slice(0, 10) : new Date().toISOString().slice(0, 10),
    body: renderCompareMarkdown(commits, repository, previousCommit, latestCommit, compareUrl),
    changelogUrl: compareUrl,
  };
  return notes;
}

/** Strip a leading `v` and any pre-release / build suffix (`-dev.14`, `-rc.1`). */
function baseVersion(value: string): string {
  return value.trim().replace(/^v/i, "").split(/[-+]/)[0];
}

function readMainIncrementReleaseNotes(requestedVersion: string): MainIncrementReleaseNotes | null {
  const notesPath = path.join(process.cwd(), "public", "main-increment-release-notes.json");
  try {
    if (!fs.existsSync(notesPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(notesPath, "utf8")) as Partial<MainIncrementReleaseNotes>;
    if (
      parsed.version !== requestedVersion ||
      typeof parsed.title !== "string" ||
      typeof parsed.date !== "string" ||
      typeof parsed.body !== "string" ||
      typeof parsed.changelogUrl !== "string"
    ) {
      return null;
    }
    return parsed as MainIncrementReleaseNotes;
  } catch (error) {
    console.warn("[Release Notes API] Generated main increment notes are invalid:", error);
    return null;
  }
}

function buildReleaseFile(name: string, localPath?: string): ReleaseFile | null {
  const match = name.match(RELEASE_FILE_PATTERN);
  if (!match) return null;
  return {
    name,
    version: `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`,
    localPath,
  };
}

function listLocalReleaseFiles(): ReleaseFile[] | null {
  const candidateDirs = [
    path.join(process.cwd(), "..", RELEASES_DIR),
    path.join(process.cwd(), "..", "..", RELEASES_DIR),
    path.join(process.cwd(), RELEASES_DIR),
  ];
  for (const dir of candidateDirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      const entries = fs.readdirSync(dir);
      const files = entries
        .map((name) => buildReleaseFile(name, path.join(dir, name)))
        .filter((file): file is ReleaseFile => file !== null);
      if (files.length > 0) return files;
    } catch {
      // Try the next candidate directory.
    }
  }
  return null;
}

async function listGithubReleaseFiles(): Promise<ReleaseFile[] | null> {
  try {
    const response = await fetch(CONTENTS_API_URL, {
      signal: AbortSignal.timeout(10000),
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store",
    });
    if (!response.ok) return null;
    const entries: Array<{ name?: string; type?: string }> = await response.json();
    if (!Array.isArray(entries)) return null;
    const files = entries
      .filter((entry) => entry?.type === "file" && typeof entry.name === "string")
      .map((entry) => buildReleaseFile(entry.name as string))
      .filter((file): file is ReleaseFile => file !== null);
    return files.length > 0 ? files : null;
  } catch (err) {
    console.warn("[Release Notes API] GitHub listing failed:", err);
    return null;
  }
}

async function getReleaseFiles(): Promise<ReleaseFile[]> {
  const files = await cachedReleaseSource(
    { namespace: "release-notes.listing", maxEntries: 1 }, CONTENTS_API_URL, listGithubReleaseFiles,
  );
  // Only the local checkout can supply filesystem paths.
  return files?.map(({ name, version }) => ({ name, version })) ?? listLocalReleaseFiles() ?? [];
}

/** The `x.y.0` post that covers a version's whole minor series. */
function seriesVersion(value: string): string {
  const [major = "0", minor = "0"] = value.split(".");
  return `${Number(major)}.${Number(minor)}.0`;
}

/**
 * Prefer the deployed patch's post, including for its prerelease builds. If no
 * exact post exists, use only the same minor series' X-Y-0 post.
 */
function selectReleaseCandidates(files: ReleaseFile[], requestedBase: string): ReleaseFile[] {
  const versions = new Set([requestedBase, seriesVersion(requestedBase)]);
  return [...versions].flatMap(version => files.filter(file => file.version === version));
}

async function fetchPublicReleaseContent(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(10000),
      headers: { Accept: "text/plain" },
      cache: "no-store",
    });
    if (!response.ok) return null;
    const body = await response.text();
    return parseReleaseNotesMarkdown(body).body ? body : null;
  } catch (err) {
    console.warn("[Release Notes API] GitHub raw fetch failed, trying local:", err);
    return null;
  }
}

async function readReleaseContent(file: ReleaseFile): Promise<{ body: string; source: "github" | "local" } | null> {
  const url = `${RAW_BASE_URL}/${encodeURIComponent(file.name)}`;
  const body = await cachedReleaseSource(
    { namespace: "release-notes.content", maxEntries: 64 }, url, () => fetchPublicReleaseContent(url),
  );
  if (body) return { body, source: "github" };

  if (file.localPath) {
    try {
      return { body: fs.readFileSync(file.localPath, "utf-8"), source: "local" };
    } catch {
      // fall through
    }
  }
  return null;
}


type RepositoryMarkdownResult = { body: string } | { error: string };

async function readRepositoryMarkdown(url: string): Promise<RepositoryMarkdownResult> {
  try {
    const result = await getOrLoad({
      ...RELEASE_CACHE, namespace: "release-notes.repository-markdown", localOnly: true, maxEntries: 16,
    }, url, async () => {
      const token = process.env.RELEASE_NOTES_GITHUB_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || process.env.GITHUB_PERSONAL_ACCESS_TOKEN?.trim();
      const response = await fetch(url, {
        signal: AbortSignal.timeout(10000), cache: "no-store", redirect: "error",
        headers: { Accept: "application/vnd.github.raw+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      });
      if (!response.ok) throw new ReleaseSourceUnavailable(`Release Markdown could not be fetched (HTTP ${response.status}). Check the file, ref, and repository access.`);
      const reader = response.body?.getReader();
      if (!reader) throw new ReleaseSourceUnavailable("Release Markdown is empty.");
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_RELEASE_NOTES_LENGTH) {
            await reader.cancel();
            throw new ReleaseSourceUnavailable("Release Markdown exceeds 128 KiB.");
          }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      const body = Buffer.concat(chunks).toString("utf8");
      if (!parseReleaseNotesMarkdown(body).body) throw new ReleaseSourceUnavailable("Release Markdown has no content.");
      return { body };
    });
    return result.value;
  } catch (error) {
    return { error: error instanceof ReleaseSourceUnavailable
      ? error.message
      : "Release Markdown could not be fetched. Check repository access and try again." };
  }
}

export async function GET(request: NextRequest) {
  const requestedVersionRaw = request.nextUrl.searchParams.get("version") ?? "";
  const requestedVersion = requestedVersionRaw.trim();
  const useConfiguredCompare = request.nextUrl.searchParams.get("compare") === "platform";
  const empty: ReleaseNotesResponse = {
    requestedVersion,
    matchedVersion: null,
    title: null,
    date: null,
    body: null,
    source: "none",
    changelogUrl: null,
  };

  if (!requestedVersion) {
    return NextResponse.json(empty, { status: 400 });
  }

  try {
    if (useConfiguredCompare) {
      // Authenticate on every read, before configuration, cache or GitHub work.
      // This deliberately allows ordinary admitted users, not just admins.
      await getAuthFromBearerOrSession(request);
      const collection = await getCollection<{ _id: string; release_notes?: { override?: unknown } }>("platform_config");
      const document = await collection.findOne({ _id: PLATFORM_CONFIG_ID } as never);
      const override = normalizeReleaseNotesOverride(document?.release_notes?.override);
      if (hasReleaseNotesOverride({ override }, requestedVersion)) {
        const headers = { "Cache-Control": "private, no-store" };
        const invalid = validateReleaseNotesOverride(override);
        if (invalid) return NextResponse.json({ ...empty, error: invalid }, { status: 400, headers });
        let content = override.markdown;
        let changelogUrl: string | null = override.changelog_url || null;
        let markdownBaseUrl: string | undefined;
        if (override.source === "repository") {
          const repository = approvedReleaseNotesRepository(override.markdown_repository);
          if (!repository) return NextResponse.json({ ...empty, error: "Release notes repository is not approved." }, { status: 400, headers });
          const coords = parseReleaseNotesRepository(repository)!;
          const encodedPath = override.markdown_path.split("/").map(encodeURIComponent).join("/");
          const ref = encodeURIComponent(override.markdown_ref);
          const url = `https://api.github.com/repos/${coords.owner}/${coords.repository}/contents/${encodedPath}?ref=${ref}`;
          const result = await readRepositoryMarkdown(url);
          if ("error" in result) return NextResponse.json({ ...empty, error: result.error }, { status: 502, headers });
          content = result.body;
          changelogUrl = `${repository}/blob/${ref}/${encodedPath}`;
          markdownBaseUrl = `https://raw.githubusercontent.com/${coords.owner}/${coords.repository}/${ref}/${encodedPath}`;
        }
        const parsed = parseReleaseNotesMarkdown(content);
        if (!parsed.body.trim()) return NextResponse.json({ ...empty, error: "Release Markdown has no content." }, { status: 502, headers });
        return NextResponse.json({ ...empty, ...parsed, matchedVersion: requestedVersion,
          source: override.source === "manual" ? "manual" : "repository-markdown", changelogUrl, markdownBaseUrl,
        }, { headers });
      }
      const configuredCompare = await readConfiguredGithubCompare();
      const headers = { "Cache-Control": "private, no-store" };
      if (!configuredCompare) return NextResponse.json(empty, { status: 400, headers });
      const { repository, previousCommit, latestCommit } = configuredCompare;
      const compareNotes = await readGithubCompareReleaseNotes(
        repository,
        previousCommit,
        latestCommit,
      );
      if (!compareNotes) return NextResponse.json(empty, { status: 502, headers });
      return NextResponse.json({
        requestedVersion,
        matchedVersion: requestedVersion,
        title: compareNotes.title,
        date: compareNotes.date,
        body: compareNotes.body,
        source: "github-compare",
        changelogUrl: compareNotes.changelogUrl,
      } satisfies ReleaseNotesResponse, { headers });
    }

    const generated = readMainIncrementReleaseNotes(requestedVersion);
    if (generated) {
      return NextResponse.json({
        requestedVersion,
        matchedVersion: generated.version,
        title: generated.title,
        date: generated.date,
        body: generated.body,
        source: "generated",
        changelogUrl: generated.changelogUrl,
      } satisfies ReleaseNotesResponse);
    }

    const files = await getReleaseFiles();
    for (const selected of selectReleaseCandidates(files, baseVersion(requestedVersion))) {
      const content = await readReleaseContent(selected);
      if (!content) continue;
      const { title, date, body } = parseReleaseNotesMarkdown(content.body);
      if (!body) continue;
      return NextResponse.json({
        requestedVersion,
        matchedVersion: selected.version,
        title,
        date,
        body,
        source: content.source,
        changelogUrl: null,
      } satisfies ReleaseNotesResponse);
    }
    return NextResponse.json(empty);
  } catch (error) {
    if (useConfiguredCompare && error instanceof ApiError) {
      return NextResponse.json(empty, {
        status: error.statusCode, headers: { "Cache-Control": "private, no-store" },
      });
    }
    if (useConfiguredCompare) {
      console.error("[Release Notes API] Configured release notes unavailable");
      return NextResponse.json({ ...empty, error: "Configured release notes are unavailable. Check repository access and try again." }, { status: 500, headers: { "Cache-Control": "private, no-store" } });
    }
    console.error("[Release Notes API] Error resolving release notes:", error);
    return NextResponse.json(empty, { status: 500 });
  }
}
