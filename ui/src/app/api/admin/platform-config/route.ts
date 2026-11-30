import { isSeasonalSnowStyle, isSeasonalTheme, readSeasonalSnowStyle, readSeasonalTheme } from "@/lib/seasonal-theme";
import { isCaipeTourEnabled, normalizeEnabledTours } from "@/lib/caipe-tour-policy";
import { createHash, randomUUID } from "crypto";
import { normalizeReleaseNotesOverride, validateReleaseNotesOverride, type ReleaseNotesOverride } from "@/lib/release-notes-override";
// GET /api/admin/platform-config — read platform-wide config (any authenticated user)
// PATCH /api/admin/platform-config — update platform config (admin only)


import { ApiError,requireRbacPermission,withAuth,withErrorHandler } from '@/lib/api-middleware';
import { getCollection } from '@/lib/mongodb';
import { isValidReleaseNotesRef, parseReleaseNotesRepository } from '@/lib/release-notes-ref';
import { approvedReleaseNotesRepository, getReleaseNotesAllowedRepositories } from '@/lib/release-notes-config';
import {
normalizePlatformDefaultAgentId,
PLATFORM_AGENT_ID_PATTERN,
PLATFORM_CONFIG_ID,
type PlatformDefaultAgentDocument,
} from '@/lib/platform-default-agent';
import {
DEFAULT_DISCOVERY_CACHE_TTL_MINUTES,
MAX_DISCOVERY_CACHE_TTL_MINUTES,
MIN_DISCOVERY_CACHE_TTL_MINUTES,
normalizeDiscoveryCacheTtlMinutes,
} from '@/lib/rbac/discovery-cache-config';
import { writeOpenFgaTuples,type OpenFgaTupleKey } from '@/lib/rbac/openfga';
import { requireResourcePermission } from '@/lib/rbac/resource-authz';
import { envTtlMs, withRouteResponseCache } from '@/lib/server-response-cache';
import {
normalizeRagDefaultSearchTeamSlug,
RAG_TEAM_SLUG_PATTERN,
} from '@/lib/rag-settings';
import { normalizeRagIngestorLimits } from '@/lib/rag-ingestor-limits';
import { platformMcpOAuth,platformMcpOrigin } from '@/lib/platform-mcp/config';
import {
  isPlatformHelperRetentionDays,
  normalizePlatformHelperRetentionDays,
  platformHelperEnabled,
} from '@/lib/platform-mcp/helper-settings.server';
import { NextRequest,NextResponse } from 'next/server';

interface PlatformConfigDoc extends PlatformDefaultAgentDocument {
  bff_cache_revision?: string;
  schedule_editor_agent_id?: unknown;
  slack_victorops_escalation_agent_id?: unknown;
  release_notes?: unknown;
  slack_discovery_cache_ttl_minutes?: unknown;
  webex_discovery_cache_ttl_minutes?: unknown;
  remote_mcp_catalog?: unknown;
  rag_default_search_team_slug?: unknown;
  rag_ingestor_limits?: unknown;
  platform_llm?: unknown;
  seasonal_theme?: unknown;
  seasonal_theme_default_on?: unknown;
  seasonal_snow_style?: unknown;
  platform_helper_enabled?: unknown;
  platform_helper_retention_days?: unknown;
  caipe_tour?: { enabled?: unknown; enabled_tours?: unknown };
}

interface TeamConfigDoc {
  slug?: string;
}

export interface CustomMCPCatalogEntry {
  id: string;
  name: string;
  description: string;
  endpoint: string;
  logo_url?: string;
  provider_key: string;
}

export interface RemoteMCPCatalogConfig {
  enabled_providers: string[] | null;
  custom_entries: CustomMCPCatalogEntry[];
}

function normalizeCustomMCPEntry(entry: unknown, idx: number): CustomMCPCatalogEntry | null {
  if (!isRecord(entry)) return null;
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  if (!name) return null;
  const endpoint = typeof entry.endpoint === 'string' ? entry.endpoint.trim() : '';
  if (!endpoint) return null;
  try { new URL(endpoint); } catch { return null; }
  const provider_key = typeof entry.provider_key === 'string' ? entry.provider_key.trim().toLowerCase() : '';
  if (!provider_key) return null;
  const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `custom-${idx}`;
  return {
    id,
    name,
    description: typeof entry.description === 'string' ? entry.description.trim() : '',
    endpoint,
    logo_url: typeof entry.logo_url === 'string' && entry.logo_url.trim() ? entry.logo_url.trim() : undefined,
    provider_key,
  };
}

// `defaultEnabledProviders` only applies when the input has no
// `enabled_providers` key at all (e.g. no config document has ever been
// saved). An explicit `enabled_providers: null` — the "Enable all" admin
// action — always means "show every built-in provider", not "unset".
function normalizeRemoteMCPCatalog(
  input: unknown,
  defaultEnabledProviders: string[] | null = null,
): RemoteMCPCatalogConfig {
  const source = isRecord(input) ? input : {};
  let enabled_providers: string[] | null = defaultEnabledProviders;
  if (Array.isArray(source.enabled_providers)) {
    enabled_providers = (source.enabled_providers as unknown[])
      .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
      .map((v) => v.trim().toLowerCase());
  } else if (Object.prototype.hasOwnProperty.call(source, 'enabled_providers')) {
    enabled_providers = null;
  }
  const custom_entries: CustomMCPCatalogEntry[] = [];
  if (Array.isArray(source.custom_entries)) {
    for (let i = 0; i < (source.custom_entries as unknown[]).length; i++) {
      const entry = normalizeCustomMCPEntry((source.custom_entries as unknown[])[i], i);
      if (entry) custom_entries.push(entry);
    }
  }
  return { enabled_providers, custom_entries };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeVictoropsAgentId(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') {
    throw new ApiError('slack_victorops_escalation_agent_id must be a string or null', 400, 'INVALID_VICTOROPS_AGENT_ID');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!PLATFORM_AGENT_ID_PATTERN.test(trimmed)) {
    throw new ApiError('slack_victorops_escalation_agent_id is not a valid OpenFGA object id', 400, 'INVALID_VICTOROPS_AGENT_ID');
  }
  return trimmed;
}

function normalizeScheduleEditorAgentId(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') {
    throw new ApiError(
      'schedule_editor_agent_id must be a string or null',
      400,
      'INVALID_SCHEDULE_EDITOR_AGENT_ID',
    );
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!PLATFORM_AGENT_ID_PATTERN.test(trimmed)) {
    throw new ApiError(
      'schedule_editor_agent_id is not a valid OpenFGA object id',
      400,
      'INVALID_SCHEDULE_EDITOR_AGENT_ID',
    );
  }
  return trimmed;
}

/**
 * The Platform LLM: a registry model id plus its provider, or null to clear it
 * and let each feature fall back to its own defaults.
 */
function normalizePlatformLlm(value: unknown): { id: string; provider: string } | null {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(
      'platform_llm must be an object with id and provider, or null',
      400,
      'INVALID_PLATFORM_LLM',
    );
  }
  const candidate = value as { id?: unknown; provider?: unknown };
  const idIsStringish = candidate.id == null || typeof candidate.id === 'string';
  const providerIsStringish = candidate.provider == null || typeof candidate.provider === 'string';
  if (!idIsStringish || !providerIsStringish) {
    throw new ApiError(
      'platform_llm id and provider must be strings',
      400,
      'INVALID_PLATFORM_LLM',
    );
  }
  const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
  const provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : '';
  if (!id && !provider) return null;
  if (!id || !provider) {
    throw new ApiError(
      'platform_llm requires both id and provider',
      400,
      'INVALID_PLATFORM_LLM',
    );
  }
  if (id.length > 200 || provider.length > 100) {
    throw new ApiError(
      'platform_llm id or provider is too long',
      400,
      'INVALID_PLATFORM_LLM',
    );
  }
  return { id, provider };
}

function defaultAgentTuple(agentId: string): OpenFgaTupleKey {
  return { user: 'user:*', relation: 'user', object: `agent:${agentId}` };
}

async function reconcileDefaultAgentGrant(previousAgentId: string | null, nextAgentId: string | null): Promise<void> {
  const writes = nextAgentId ? [defaultAgentTuple(nextAgentId)] : [];
  const deletes = previousAgentId && previousAgentId !== nextAgentId ? [defaultAgentTuple(previousAgentId)] : [];
  if (writes.length === 0 && deletes.length === 0) return;
  await writeOpenFgaTuples({ writes, deletes });
}

export interface ReleaseNotesNotificationConfig {
  override: ReleaseNotesOverride;
  override_revision: string;
  enabled: boolean;
  repository_url: string | null;
  previous_commit: string | null;
  latest_commit: string | null;
}

function optionalTrimmedString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function releaseNotesOverrideRevision(override: ReleaseNotesOverride): string {
  const active = override.source === 'manual'
    ? { source: override.source, release_version: override.release_version, markdown: override.markdown, changelog_url: override.changelog_url }
    : override.source === 'repository'
      ? { source: override.source, release_version: override.release_version, markdown_repository: override.markdown_repository, markdown_ref: override.markdown_ref, markdown_path: override.markdown_path }
      : { source: override.source };
  return createHash('sha256').update(JSON.stringify(active)).digest('hex').slice(0, 24);
}

function normalizeReleaseNotesConfig(input: unknown = {}): ReleaseNotesNotificationConfig {
  const source = isRecord(input) ? input : {};
  return {
    override: normalizeReleaseNotesOverride(source.override),
    override_revision: releaseNotesOverrideRevision(normalizeReleaseNotesOverride(source.override)),
    enabled: source.enabled !== false,
    repository_url: optionalTrimmedString(source.repository_url),
    previous_commit: optionalTrimmedString(source.previous_commit),
    latest_commit: optionalTrimmedString(source.latest_commit),
  };
}

function validateReleaseNotesConfig(config: ReleaseNotesNotificationConfig): void {
  const rangeValues = [config.repository_url, config.previous_commit, config.latest_commit];
  const configuredValues = rangeValues.filter(Boolean).length;
  if (configuredValues !== 0 && configuredValues !== rangeValues.length) {
    throw new ApiError(
      'repository_url, previous_commit, and latest_commit must all be set or all be empty',
      400,
      'INCOMPLETE_RELEASE_NOTES_COMPARE',
    );
  }
  if (configuredValues === 0) return;

  if (!parseReleaseNotesRepository(config.repository_url as string)) {
    throw new ApiError(
      'release notes repository_url must be an https://github.com/<owner>/<repository> URL',
      400,
      'INVALID_RELEASE_NOTES_REPOSITORY',
    );
  }

  const repository = approvedReleaseNotesRepository(config.repository_url as string);
  if (!repository) {
    throw new ApiError(
      'Choose a release notes repository approved by the deployment configuration',
      400,
      'RELEASE_NOTES_REPOSITORY_NOT_ALLOWED',
    );
  }
  config.repository_url = repository;

  if (!isValidReleaseNotesRef(config.previous_commit as string)) {
    throw new ApiError(
      'release notes previous_commit must be a valid Git ref',
      400,
      'INVALID_RELEASE_NOTES_PREVIOUS_COMMIT',
    );
  }
  if (!isValidReleaseNotesRef(config.latest_commit as string)) {
    throw new ApiError(
      'release notes latest_commit must be a valid Git ref',
      400,
      'INVALID_RELEASE_NOTES_LATEST_COMMIT',
    );
  }
}

export const GET = withErrorHandler(async (request: NextRequest) => {
  return await withAuth(request, async (_req, _user, session) => {
    await requireResourcePermission(session, {
      type: 'system_config',
      id: PLATFORM_CONFIG_ID,
      action: 'read',
    });
    const col = await getCollection<PlatformConfigDoc>('platform_config');
    const filter = { _id: PLATFORM_CONFIG_ID } as never;
    const freshMs = envTtlMs('PLATFORM_CONFIG_CACHE_TTL_MS', 10_000);
    const defaults = platformConfigDefaults();
    if (freshMs === 0 || request.nextUrl.searchParams.get('refresh') === 'true') {
      return platformConfigResponse(await col.findOne(filter), defaults);
    }

    // The Mongo revision versions both Redis and local fallback entries, including
    // a write racing a loader or occurring during a Redis outage.
    const versioned = await col.findOne(filter, { projection: { bff_cache_revision: 1 }, readPreference: 'primary' });
    return withRouteResponseCache(request, {
      namespace: 'platform.config',
      freshMs,
      maxEntries: 512,
    }, { revision: versioned?.bff_cache_revision ?? null, defaults }, async () =>
      platformConfigResponse(await col.findOne(filter, { readPreference: 'primary' }), defaults));
  });
});

function platformConfigDefaults() {
  return {
    helperAvailable: Boolean(platformMcpOrigin()),
    externalMcpAvailable: Boolean(platformMcpOAuth()),
    defaultAgentId: process.env.DEFAULT_AGENT_ID || null,
    scheduleEditorAgentId: process.env.SCHEDULE_EDITOR_AGENT_ID?.trim() || null,
    victoropsAgentId: process.env.SLACK_INTEGRATION_VICTOROPS_AGENT_ID || null,
    slackDiscoveryTtlMinutes:
      normalizeDiscoveryCacheTtlMinutes(process.env.SLACK_DISCOVERY_CACHE_TTL_MINUTES) ??
      DEFAULT_DISCOVERY_CACHE_TTL_MINUTES,
    webexDiscoveryTtlMinutes:
      normalizeDiscoveryCacheTtlMinutes(process.env.WEBEX_DISCOVERY_CACHE_TTL_MINUTES) ??
      DEFAULT_DISCOVERY_CACHE_TTL_MINUTES,
    releaseNotesAllowedRepositories: getReleaseNotesAllowedRepositories(),
  };
}

function platformConfigResponse(doc: PlatformConfigDoc | null, defaults: ReturnType<typeof platformConfigDefaults>): NextResponse {
  const defaultAgentId = normalizePlatformDefaultAgentId(doc?.default_agent_id);
  const scheduleEditorAgentId = normalizeScheduleEditorAgentId(
    doc?.schedule_editor_agent_id,
  );
  const slackDiscoveryTtlMinutes =
    normalizeDiscoveryCacheTtlMinutes(doc?.slack_discovery_cache_ttl_minutes) ??
    defaults.slackDiscoveryTtlMinutes;
  const webexDiscoveryTtlMinutes =
    normalizeDiscoveryCacheTtlMinutes(doc?.webex_discovery_cache_ttl_minutes) ??
    defaults.webexDiscoveryTtlMinutes;

  const victoropsAgentId = normalizeVictoropsAgentId(doc?.slack_victorops_escalation_agent_id);
  const ragIngestorLimits = normalizeRagIngestorLimits(doc?.rag_ingestor_limits);
  const platformLlm = normalizePlatformLlm(doc?.platform_llm);
  const seasonalTheme = readSeasonalTheme(doc?.seasonal_theme);

  return NextResponse.json({
    success: true,
    data: {
      default_agent_id: defaultAgentId ?? defaults.defaultAgentId,
      source: defaultAgentId ? 'db' : (defaults.defaultAgentId ? 'env' : 'fallback'),
      schedule_editor_agent_id: scheduleEditorAgentId ?? defaults.scheduleEditorAgentId,
      schedule_editor_agent_source: scheduleEditorAgentId
        ? 'db'
        : (defaults.scheduleEditorAgentId ? 'env' : 'fallback'),
      platform_llm: platformLlm,
      platform_helper_available: defaults.helperAvailable,
      platform_helper_enabled: platformHelperEnabled(doc?.platform_helper_enabled),
      platform_helper_retention_days: normalizePlatformHelperRetentionDays(doc?.platform_helper_retention_days),
      platform_mcp_external_available: defaults.externalMcpAvailable,
      seasonal_theme: seasonalTheme,
      seasonal_theme_default_on: seasonalTheme === "holidays" && doc?.seasonal_theme_default_on === true,
      seasonal_snow_style: readSeasonalSnowStyle(doc?.seasonal_snow_style),
      platform_llm_source: platformLlm ? 'db' : 'fallback',
      slack_victorops_escalation_agent_id: victoropsAgentId ?? defaults.victoropsAgentId,
      slack_victorops_escalation_agent_source: victoropsAgentId ? 'db' : (defaults.victoropsAgentId ? 'env' : 'fallback'),
      release_notes: normalizeReleaseNotesConfig(doc?.release_notes),
      caipe_tour: { enabled: isCaipeTourEnabled(doc?.caipe_tour?.enabled), enabled_tours: normalizeEnabledTours(doc?.caipe_tour?.enabled_tours) },
      release_notes_allowed_repositories: defaults.releaseNotesAllowedRepositories,
      slack_discovery_cache_ttl_minutes: slackDiscoveryTtlMinutes,
      webex_discovery_cache_ttl_minutes: webexDiscoveryTtlMinutes,
      // Default (no config saved yet) is "enable all" so built-in providers
      // appear in the Add Server catalog without requiring admin setup.
      remote_mcp_catalog: normalizeRemoteMCPCatalog(doc?.remote_mcp_catalog),
      rag_default_search_team_slug:
        ragIngestorLimits.shared.max_search_teams > 0
          ? normalizeRagDefaultSearchTeamSlug(doc?.rag_default_search_team_slug)
          : null,
      rag_ingestor_limits: ragIngestorLimits,
    },
  });
}

export const PATCH = withErrorHandler(async (request: NextRequest) => {
  return await withAuth(request, async (_req, user, session) => {
    await requireRbacPermission(session, 'admin_ui', 'admin');
    await requireResourcePermission(session, {
      type: 'system_config',
      id: PLATFORM_CONFIG_ID,
      action: 'admin',
    });

    const rawBody = await request.json().catch(() => ({}));
    const body = isRecord(rawBody) ? rawBody : {};
    const update: Record<string, unknown> = {
      updated_at: new Date(),
      updated_by: user.email,
    };
    let releaseNotesUpdate: Partial<ReleaseNotesNotificationConfig> | undefined;

    const hasDefaultAgentUpdate = Object.prototype.hasOwnProperty.call(body, 'default_agent_id');
    const nextDefaultAgentId = hasDefaultAgentUpdate ? normalizePlatformDefaultAgentId(body.default_agent_id) : null;
    if (hasDefaultAgentUpdate) update.default_agent_id = nextDefaultAgentId;

    // The scheduler editor agent only selects which existing agent opens when
    // an admin clicks "Chat with agent". It does not grant agent access.
    const hasScheduleEditorUpdate = Object.prototype.hasOwnProperty.call(
      body,
      'schedule_editor_agent_id',
    );
    const nextScheduleEditorAgentId = hasScheduleEditorUpdate
      ? normalizeScheduleEditorAgentId(body.schedule_editor_agent_id)
      : null;
    if (hasScheduleEditorUpdate) update.schedule_editor_agent_id = nextScheduleEditorAgentId;

    // The Platform LLM is the default model server-side AI features call when
    // they have no model of their own. It grants no access to the model itself.
    const hasPlatformLlmUpdate = Object.prototype.hasOwnProperty.call(body, 'platform_llm');
    const nextPlatformLlm = hasPlatformLlmUpdate
      ? normalizePlatformLlm(body.platform_llm)
      : null;
    if (hasPlatformLlmUpdate) update.platform_llm = nextPlatformLlm;

    if (Object.prototype.hasOwnProperty.call(body, 'platform_helper_enabled')) {
      if (typeof body.platform_helper_enabled !== 'boolean') {
        throw new ApiError('platform_helper_enabled must be a boolean', 400, 'INVALID_PLATFORM_HELPER_SETTING');
      }
      if (body.platform_helper_enabled && !platformMcpOrigin()) {
        throw new ApiError('Enable Platform MCP in the deployment configuration first.', 409, 'PLATFORM_MCP_UNAVAILABLE');
      }
      update.platform_helper_enabled = body.platform_helper_enabled;
    }

    if (Object.prototype.hasOwnProperty.call(body, 'platform_helper_retention_days')) {
      const days = body.platform_helper_retention_days;
      if (!isPlatformHelperRetentionDays(days)) {
        throw new ApiError('Enter a positive whole number of days.', 400, 'INVALID_PLATFORM_HELPER_SETTING');
      }
      update.platform_helper_retention_days = days;
    }

    // Slack VictorOps escalation agent (Admin → Integrations → Slack →
    // Advanced). Unlike the platform default this does NOT grant any user
    // access — it is only the agent the Slack bot queries for on-call
    // lookups — so there is no `user:*` tuple to reconcile or ack to require.
    const hasVictoropsUpdate = Object.prototype.hasOwnProperty.call(body, 'slack_victorops_escalation_agent_id');
    const nextVictoropsAgentId = hasVictoropsUpdate
      ? normalizeVictoropsAgentId(body.slack_victorops_escalation_agent_id)
      : null;
    if (hasVictoropsUpdate) update.slack_victorops_escalation_agent_id = nextVictoropsAgentId;

    if (Object.prototype.hasOwnProperty.call(body, 'release_notes')) {
      if (!isRecord(body.release_notes)) throw new ApiError('release_notes must be an object', 400);
      const input = body.release_notes;
      releaseNotesUpdate = {};
      if (Object.prototype.hasOwnProperty.call(input, 'enabled')) {
        if (typeof input.enabled !== 'boolean') throw new ApiError('release_notes.enabled must be a boolean', 400);
        releaseNotesUpdate.enabled = input.enabled;
      }
      const rangeKeys = ['repository_url', 'previous_commit', 'latest_commit'] as const;
      if (rangeKeys.some((key) => Object.prototype.hasOwnProperty.call(input, key))) {
        if (rangeKeys.some((key) => input[key] !== null && typeof input[key] !== 'string')) {
          throw new ApiError('Set all compare fields to strings or null', 400, 'INCOMPLETE_RELEASE_NOTES_COMPARE');
        }
        const config = normalizeReleaseNotesConfig(input);
        validateReleaseNotesConfig(config);
        for (const key of rangeKeys) releaseNotesUpdate[key] = config[key];
      }
      if (Object.prototype.hasOwnProperty.call(input, 'override')) {
        if (!isRecord(input.override) || !['automatic', 'manual', 'repository'].includes(input.override.source as string) ||
            Object.entries(input.override).some(([key, value]) => key !== 'source' && typeof value !== 'string')) {
          throw new ApiError('Invalid release notes override fields', 400);
        }
        const override = normalizeReleaseNotesOverride(input.override);
        const error = validateReleaseNotesOverride(override);
        if (error) throw new ApiError(error, 400);
        if (override.source === 'repository') {
          const repository = approvedReleaseNotesRepository(override.markdown_repository);
          if (!repository) throw new ApiError('Choose an approved release notes repository', 400);
          override.markdown_repository = repository;
        }
        releaseNotesUpdate.override = override;
      }
      // Independent toggle/range writes cannot overwrite each other's values.
      for (const [key, value] of Object.entries(releaseNotesUpdate)) {
        update[`release_notes.${key}`] = value;
      }
    }

    if ('seasonal_theme' in body) {
      if (!isSeasonalTheme(body.seasonal_theme)) throw new ApiError('Unknown seasonal theme', 400);
      update.seasonal_theme = body.seasonal_theme;
    }
    if ('seasonal_theme_default_on' in body) {
      if (typeof body.seasonal_theme_default_on !== 'boolean') {
        throw new ApiError('seasonal_theme_default_on must be a boolean', 400);
      }
      update.seasonal_theme_default_on = body.seasonal_theme_default_on;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'seasonal_snow_style')) {
      if (!isSeasonalSnowStyle(body.seasonal_snow_style)) throw new ApiError('Unknown seasonal snow style', 400);
      update.seasonal_snow_style = body.seasonal_snow_style;
    }

    if (Object.prototype.hasOwnProperty.call(body, 'caipe_tour')) {
      if (!isRecord(body.caipe_tour)) throw new ApiError('caipe_tour must be an object', 400);
      const hasEnabled = Object.prototype.hasOwnProperty.call(body.caipe_tour, 'enabled');
      const hasSelection = Object.prototype.hasOwnProperty.call(body.caipe_tour, 'enabled_tours');
      if (!hasEnabled && !hasSelection) throw new ApiError('Provide enabled or enabled_tours', 400, 'INVALID_TOUR_POLICY');
      if (hasEnabled) {
        if (typeof body.caipe_tour.enabled !== 'boolean') throw new ApiError('enabled must be a boolean', 400, 'INVALID_TOUR_POLICY');
        update['caipe_tour.enabled'] = body.caipe_tour.enabled;
      }
      if (hasSelection) {
        try {
          update['caipe_tour.enabled_tours'] = normalizeEnabledTours(body.caipe_tour.enabled_tours, true);
        } catch (error) {
          throw new ApiError(error instanceof Error ? error.message : 'Invalid tour selection', 400, 'INVALID_TOUR_POLICY');
        }
      }
    }

    // Slack and Webex discovery caches are configured independently.
    if (Object.prototype.hasOwnProperty.call(body, 'remote_mcp_catalog')) {
      update.remote_mcp_catalog = normalizeRemoteMCPCatalog(body.remote_mcp_catalog);
    }

    for (const field of [
      'slack_discovery_cache_ttl_minutes',
      'webex_discovery_cache_ttl_minutes',
    ] as const) {
      if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
      const raw = body[field];
      if (raw === null) {
        update[field] = null;
        continue;
      }
      const asNumber = typeof raw === 'number' ? raw : Number(raw);
      if (
        !Number.isFinite(asNumber) ||
        !Number.isInteger(asNumber) ||
        asNumber < MIN_DISCOVERY_CACHE_TTL_MINUTES ||
        asNumber > MAX_DISCOVERY_CACHE_TTL_MINUTES
      ) {
        throw new ApiError(
          `${field} must be an integer between ${MIN_DISCOVERY_CACHE_TTL_MINUTES} and ${MAX_DISCOVERY_CACHE_TTL_MINUTES}`,
          400,
          'INVALID_DISCOVERY_CACHE_TTL',
        );
      }
      update[field] = asNumber;
    }

    if (Object.prototype.hasOwnProperty.call(body, 'rag_default_search_team_slug')) {
      const rawTeamSlug = body.rag_default_search_team_slug;
      if (
        rawTeamSlug !== null &&
        rawTeamSlug !== '' &&
        (typeof rawTeamSlug !== 'string' || !RAG_TEAM_SLUG_PATTERN.test(rawTeamSlug.trim()))
      ) {
        throw new ApiError(
          'rag_default_search_team_slug must be a valid team slug or null',
          400,
          'INVALID_RAG_DEFAULT_SEARCH_TEAM',
        );
      }
      const teamSlug = normalizeRagDefaultSearchTeamSlug(rawTeamSlug);
      if (teamSlug) {
        const teams = await getCollection<TeamConfigDoc>('teams');
        const existingTeam = await teams.findOne({ slug: teamSlug } as never);
        if (!existingTeam) {
          throw new ApiError(
            'The selected default RAG search team does not exist',
            404,
            'RAG_DEFAULT_SEARCH_TEAM_NOT_FOUND',
          );
        }
      }
      update.rag_default_search_team_slug = teamSlug;
    }

    if (Object.prototype.hasOwnProperty.call(body, 'rag_ingestor_limits')) {
      try {
        const nextLimits = normalizeRagIngestorLimits(
          body.rag_ingestor_limits,
          { strict: true },
        );
        update.rag_ingestor_limits = nextLimits;
        if (nextLimits.shared.max_search_teams === 0) {
          update.rag_default_search_team_slug = null;
        }
      } catch (error) {
        throw new ApiError(
          error instanceof Error ? error.message : 'rag_ingestor_limits is invalid',
          400,
          'INVALID_RAG_INGESTOR_LIMITS',
        );
      }
    }

    const col = await getCollection<PlatformConfigDoc>('platform_config');
    const previousDoc = hasDefaultAgentUpdate
      ? await col.findOne({ _id: PLATFORM_CONFIG_ID } as never)
      : null;
    const previousDefaultAgentId = normalizePlatformDefaultAgentId(previousDoc?.default_agent_id);
    const defaultAgentChanged = hasDefaultAgentUpdate && previousDefaultAgentId !== nextDefaultAgentId;

    // Selecting a non-null default agent grants `user:*` `can_use` on it,
    // i.e. every signed-in user can chat with that agent. Require an
    // explicit ack from the caller so scripts/curl/MCP tools can't flip
    // an agent public by accident. Clearing the default (next=null) is
    // safe — we just revoke the previous wildcard — so we don't require
    // the ack there.
    if (defaultAgentChanged && nextDefaultAgentId !== null) {
      if (body.acknowledge_public_access !== true) {
        throw new ApiError(
          'Setting a platform default agent makes it available to all signed-in users. Confirm in the UI before saving.',
          400,
          'PUBLIC_ACCESS_NOT_ACKNOWLEDGED',
        );
      }
    }

    if (hasDefaultAgentUpdate) {
      await reconcileDefaultAgentGrant(previousDefaultAgentId, nextDefaultAgentId);
      if (defaultAgentChanged) {
        // No shared audit helper exists in this codebase yet; emit a
        // structured console line so existing log shippers (loki, etc.)
        // can grep on `[AUDIT] platform_default_agent_changed`.
        console.info(
          '[AUDIT] platform_default_agent_changed',
          JSON.stringify({
            actor: user.email ?? null,
            previous: previousDefaultAgentId,
            next: nextDefaultAgentId,
            at: new Date().toISOString(),
          }),
        );
      }
    }
    await col.updateOne(
      { _id: PLATFORM_CONFIG_ID } as never,
      {
        $set: { ...update, bff_cache_revision: randomUUID() },
      },
      { upsert: true },
    );

    return NextResponse.json({
      success: true,
      data: {
        ...(Object.prototype.hasOwnProperty.call(update, 'default_agent_id')
          ? { default_agent_id: update.default_agent_id }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(update, 'schedule_editor_agent_id')
          ? {
              schedule_editor_agent_id:
                update.schedule_editor_agent_id ??
                process.env.SCHEDULE_EDITOR_AGENT_ID?.trim() ??
                null,
              schedule_editor_agent_source: update.schedule_editor_agent_id
                ? 'db'
                : (process.env.SCHEDULE_EDITOR_AGENT_ID?.trim() ? 'env' : 'fallback'),
            }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(update, 'platform_llm')
          ? {
              platform_llm: update.platform_llm ?? null,
              platform_llm_source: update.platform_llm ? 'db' : 'fallback',
            }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(update, 'slack_victorops_escalation_agent_id')
          ? { slack_victorops_escalation_agent_id: update.slack_victorops_escalation_agent_id }
          : {}),
        ...('seasonal_theme' in update ? { seasonal_theme: update.seasonal_theme } : {}),
        ...('seasonal_theme_default_on' in update ? { seasonal_theme_default_on: update.seasonal_theme_default_on } : {}),
        ...('seasonal_snow_style' in update ? { seasonal_snow_style: update.seasonal_snow_style } : {}),
        ...(Object.prototype.hasOwnProperty.call(update, 'platform_helper_enabled')
          ? { platform_helper_enabled: platformHelperEnabled(update.platform_helper_enabled) }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(update, 'platform_helper_retention_days')
          ? { platform_helper_retention_days: update.platform_helper_retention_days }
          : {}),
        ...((Object.prototype.hasOwnProperty.call(update, 'caipe_tour.enabled') || Object.prototype.hasOwnProperty.call(update, 'caipe_tour.enabled_tours'))
          ? { caipe_tour: {
              ...(Object.prototype.hasOwnProperty.call(update, 'caipe_tour.enabled') ? { enabled: update['caipe_tour.enabled'] } : {}),
              ...(Object.prototype.hasOwnProperty.call(update, 'caipe_tour.enabled_tours') ? { enabled_tours: update['caipe_tour.enabled_tours'] } : {}),
            } } : {}),
        ...(releaseNotesUpdate ? { release_notes: { ...releaseNotesUpdate, ...(releaseNotesUpdate.override ? { override_revision: releaseNotesOverrideRevision(releaseNotesUpdate.override) } : {}) } } : {}),
        ...(Object.prototype.hasOwnProperty.call(update, 'slack_discovery_cache_ttl_minutes')
          ? { slack_discovery_cache_ttl_minutes: update.slack_discovery_cache_ttl_minutes }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(update, 'webex_discovery_cache_ttl_minutes')
          ? { webex_discovery_cache_ttl_minutes: update.webex_discovery_cache_ttl_minutes }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(update, 'remote_mcp_catalog')
          ? { remote_mcp_catalog: update.remote_mcp_catalog }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(update, 'rag_default_search_team_slug')
          ? { rag_default_search_team_slug: update.rag_default_search_team_slug }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(update, 'rag_ingestor_limits')
          ? { rag_ingestor_limits: update.rag_ingestor_limits }
          : {}),
      },
    });
  });
});
