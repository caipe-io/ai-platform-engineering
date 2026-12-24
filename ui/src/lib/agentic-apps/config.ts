import fs from "node:fs";
import { parseFeedbackIssueStyle } from "@/lib/feedback-issue-style";
import { parseFeedbackFeatures } from "@/lib/feedback-features";
import { RESERVED_HOST_PATHS, pathsOverlap } from "../../../app-sdk/reserved-paths.mjs";
import { agenticAppHostPaths } from "./host-routes";
import { load as loadYaml } from "js-yaml";
import {
  normalizeLegacyAgenticAppManifest,
  validateAgenticAppManifest,
  validateAgenticAppOwnership,
} from "../../../app-sdk/agentic-app-manifest.mjs";
import {
  installedAgenticAppManifests,
  installedLegacyNativeExtensionIds,
} from "@/native-extensions/manifests.generated";

import type {
  AgenticAppAuthMode,
  AgenticAppInstallation,
  AgenticAppManifest,
  LegacyAgenticAppManifest,
  AgenticAppPolicyAction,
  ConfiguredAgenticApp,
} from "@/types/agentic-app";
import { MAX_AGENTIC_APP_REQUEST_BODY_BYTES } from "@/types/agentic-app";

const APP_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const routingState = globalThis as typeof globalThis & {
  __caipeAgenticAppRoutingSnapshot?: { path: string; apps: ConfiguredAgenticApp[] };
};

/** Latest successful validation at this deployment path; refresh by loading the catalog. */
export function getAgenticAppRoutingSnapshot(): ConfiguredAgenticApp[] {
  if (!isAgenticAppsEnabled()) return [];
  const path = process.env.AGENTIC_APPS_CONFIG_PATH?.trim();
  const snapshot = routingState.__caipeAgenticAppRoutingSnapshot;
  if (!snapshot || snapshot.path !== path) return loadConfiguredAgenticApps();
  return snapshot.apps;
}

const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const AUTH_MODES = new Set<AgenticAppAuthMode>([
  "app-scoped-token",
  "forward-user-access-token",
]);

type RawPackage = {
  package_id?: unknown;
  manifest?: unknown;
};

type RawInstallation = {
  app_id?: unknown;
  package_id?: unknown;
  installed?: unknown;
  enabled?: unknown;
  visible?: unknown;
  runtime_mount_path?: unknown;
  public_app_slug?: unknown;
  runtime_origin_override?: unknown;
  access_overrides?: unknown;
  host_route_claims?: unknown;
  navigation_overrides?: unknown;
  feedback_path?: unknown;
  feedback_features?: unknown;
  selected_ui_profile?: unknown;
  app_version?: unknown;
  bindings?: unknown;
};

export function isAgenticAppsEnabled(): boolean {
  return process.env.AGENTIC_APPS_INSTALL_ENABLED === "true";
}

/**
 * Load the deployment-owned External Apps catalog.
 *
 * The file is intentionally read on demand. Kubernetes updates ConfigMap
 * mounts atomically, so a corrected catalog becomes visible without writing
 * deployment data into MongoDB or restarting every UI replica.
 */
export function loadConfiguredAgenticApps(
  configPath = process.env.AGENTIC_APPS_CONFIG_PATH?.trim(),
): ConfiguredAgenticApp[] {
  if (!isAgenticAppsEnabled()) return [];
  if (!configPath) {
    throw new Error(
      "AGENTIC_APPS_CONFIG_PATH is required when AGENTIC_APPS_INSTALL_ENABLED=true",
    );
  }
  if (!fs.existsSync(configPath)) {
    throw new Error(`External Apps config does not exist: ${configPath}`);
  }

  const root = asRecord(
    loadYaml(fs.readFileSync(configPath, "utf8")),
    "config",
  );
  const section = asRecord(root.agentic_apps, "agentic_apps");
  const rawPackages = asArray(section.packages ?? [], "agentic_apps.packages");
  const rawInstallations = asArray(
    section.installations,
    "agentic_apps.installations",
  );

  const compiled = new Map(
    (installedAgenticAppManifests ?? []).map((manifest) => [
      manifest.id,
      manifest,
    ]),
  );
  const packages = new Map<string, AgenticAppManifest>(compiled);
  const configuredPackages = new Set<string>();
  rawPackages.forEach((entry, index) => {
    const raw = asRecord(
      entry,
      `agentic_apps.packages[${index}]`,
    ) as RawPackage;
    const packageId = requiredString(
      raw.package_id,
      `agentic_apps.packages[${index}].package_id`,
    );
    if (configuredPackages.has(packageId)) {
      throw new Error(`Duplicate External App package_id: ${packageId}`);
    }
    configuredPackages.add(packageId);
    const manifest = parseManifest(
      raw.manifest,
      `agentic_apps.packages[${index}].manifest`,
    );
    if (manifest.id !== packageId) {
      throw new Error(
        `External App package "${packageId}" must use the same manifest id`,
      );
    }
    const native = compiled.get(packageId);
    if (native) {
      const legacy = asRecord(raw.manifest, "manifest").apiVersion === "1.0";
      if (
        !legacy ||
        !(installedLegacyNativeExtensionIds ?? []).includes(packageId)
      )
        throw new Error(
          `${packageId}: compiled application manifest must come from its pinned package; configure only the installation`,
        );
      if (native.auth.mode !== manifest.auth.mode)
        throw new Error(
          `${packageId}: native extension auth mode does not match deployment`,
        );
      packages.set(packageId, {
        ...manifest,
        version: native.version,
        ui: {
          ...native.ui,
          profiles: [...native.ui.profiles, ...manifest.ui.profiles],
        },
        api: native.api,
        provides: native.provides,
        consumes: native.consumes,
        requestedPermissions: native.requestedPermissions,
      });
    } else {
      packages.set(packageId, manifest);
    }
  });

  const feedbackHandlers = process.env.FEEDBACK_COMPONENTS_JSON === undefined ? {} :
    asRecord(JSON.parse(process.env.FEEDBACK_COMPONENTS_JSON), "FEEDBACK_COMPONENTS_JSON");
  const apps: ConfiguredAgenticApp[] = rawInstallations.map((entry, index) => {
    const path = `agentic_apps.installations[${index}]`;
    const raw = asRecord(entry, path) as RawInstallation;
    const appId = requiredAppId(raw.app_id, `${path}.app_id`);
    const packageId =
      raw.package_id === undefined
        ? appId
        : requiredString(raw.package_id, `${path}.package_id`);
    const manifest = packages.get(packageId);
    if (!manifest) {
      throw new Error(
        `${path} references package "${packageId}" that is not configured`,
      );
    }
    if (appId !== manifest.id) {
      throw new Error(`${path}.app_id must match manifest id "${manifest.id}"`);
    }

    const installation: AgenticAppInstallation = {
      appId,
      packageId,
      installed: optionalBoolean(raw.installed, true, `${path}.installed`),
      enabled: optionalBoolean(raw.enabled, true, `${path}.enabled`),
      visible: optionalBoolean(raw.visible, true, `${path}.visible`),
      selectedUiProfile:
        raw.selected_ui_profile === undefined
          ? manifest.ui.profiles[0]?.id
          : requiredString(
              raw.selected_ui_profile,
              `${path}.selected_ui_profile`,
            ),
      ...(raw.app_version !== undefined
        ? { appVersion: requiredString(raw.app_version, `${path}.app_version`) }
        : {}),
      ...(raw.bindings !== undefined
        ? { bindings: parseBindings(raw.bindings, `${path}.bindings`) }
        : {}),
      ...(raw.runtime_mount_path !== undefined
        ? {
            runtimeMountPath: requiredMountPath(
              raw.runtime_mount_path,
              `${path}.runtime_mount_path`,
            ),
          }
        : {}),
      ...(raw.public_app_slug !== undefined
        ? { publicAppSlug: requiredAppId(raw.public_app_slug, `${path}.public_app_slug`) }
        : {}),
      ...(raw.runtime_origin_override !== undefined
        ? {
            runtimeOriginOverride: requiredHttpOrigin(
              raw.runtime_origin_override,
              `${path}.runtime_origin_override`,
            ),
          }
        : {}),
      ...(raw.host_route_claims !== undefined
        ? { hostRouteClaims: requiredStringArray(raw.host_route_claims, `${path}.host_route_claims`, true) } : {}),
      ...(raw.feedback_features !== undefined
        ? { feedbackFeatures: parseFeedbackFeatures(raw.feedback_features, `${path}.feedback_features`) } : {}),
      ...(raw.feedback_path !== undefined
        ? { feedbackPath: requiredFeedbackPath(raw.feedback_path, `${path}.feedback_path`) } : {}),
      ...(raw.navigation_overrides !== undefined
        ? { navigationOverrides: parseNavigationOverrides(raw.navigation_overrides, `${path}.navigation_overrides`) } : {}),
      ...(raw.access_overrides !== undefined
        ? {
            accessOverrides: parseAccessOverrides(
              raw.access_overrides,
              `${path}.access_overrides`,
            ),
          }
        : {}),
    };
    if (installation.appVersion && installation.appVersion !== manifest.version)
      throw new Error(
        `${path}: app_version does not match the declared artifact`,
      );
    if (
      manifest.ui.profiles.length > 1 &&
      raw.selected_ui_profile === undefined &&
      !(installedLegacyNativeExtensionIds ?? []).includes(appId)
    )
      throw new Error(
        `${path}: select an explicit UI profile for a multi-profile application`,
      );
    if (Object.hasOwn(feedbackHandlers, appId)) {
      const feedback = asRecord(feedbackHandlers[appId], `Feedback component ${appId}`);
      if (feedback.handler !== "github") throw new Error(`Unsupported feedback handler for ${appId}`);
      const repository = requiredString(feedback.repository, "Feedback repository");
      const tokenEnv = requiredString(feedback.tokenEnv, "Feedback token environment key");
      const validRepo = (value: string) => /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(value) && ![".", ".."].includes(value.split("/")[1]);
      if (!validRepo(repository) || !/^FEEDBACK_[A-Z][A-Z0-9_]*_TOKEN$/.test(tokenEnv)) throw new Error(`Invalid feedback destination for ${appId}`);
      const screenshotsRepository = feedback.screenshotsRepository === undefined ? undefined : requiredString(feedback.screenshotsRepository, "Feedback screenshots repository");
      if (screenshotsRepository && !validRepo(screenshotsRepository)) throw new Error(`Invalid feedback screenshots repository for ${appId}`);
      installation.feedbackGitHub = { repository, tokenEnv, screenshotsRepository,
        ...(feedback.style === undefined ? {} : { style: parseFeedbackIssueStyle(feedback.style) }),
        ...(feedback.label === undefined ? {} : { label: requiredString(feedback.label, "Feedback label") }) };
      installation.feedbackFeatures = parseFeedbackFeatures(feedback.features, `Feedback features for ${appId}`);
      delete installation.feedbackPath;
    }
    if (
      installation.bindings?.runtimeOrigin &&
      installation.runtimeOriginOverride &&
      installation.bindings.runtimeOrigin !== installation.runtimeOriginOverride
    )
      throw new Error(`${path}: runtime origin bindings disagree`);
    const profile = manifest.ui.profiles.find(
      (candidate) => candidate.id === installation.selectedUiProfile,
    );
    if (
      (installation.selectedUiProfile && !profile) ||
      (manifest.ui.profiles.length && !profile)
    )
      throw new Error(`${path}: selected UI profile is not declared`);
    if (
      profile?.mode !== "native-package" &&
      manifest.consumes.platformApis.some(
        (api) => api.required && api.id.startsWith("host.") && api.id !== "host.notifications",
      )
    )
      throw new Error(
        `${path}: selected UI profile does not support required host SDK capabilities`,
      );
    if (
      installation.installed &&
      installation.enabled &&
      profile?.mode === "native-package" &&
      !compiled.has(appId)
    )
      throw new Error(
        `${path}: native package is not compiled into this image`,
      );
    if (installation.publicAppSlug && (profile?.mode !== "iframe" || installation.hostRouteClaims?.length)) {
      throw new Error(`${path}: public_app_slug requires an iframe app without host route claims`);
    }
    for (const claim of installation.hostRouteClaims ?? []) {
      if (!manifest.ui.routes.some(route => route.path === claim) ||
          RESERVED_HOST_PATHS.some(root => claim === root || claim.startsWith(`${root}/`)))
        throw new Error(`${path}: host_route_claims must approve non-reserved declared routes`);
    }
    // Resource identities belong to the installation, not the publisher artifact.
    const assistantId = installation.bindings?.resources?.assistant;
    if (assistantId && !APP_ID_PATTERN.test(assistantId)) throw new Error(`${path}: invalid assistant agent ID`);
    if (assistantId && !manifest.ui.assistant) {
      throw new Error(`${path}: assistant binding requires a declared assistant`);
    }
    const boundManifest = assistantId ? {
      ...manifest,
      ui: { ...manifest.ui, assistant: { ...manifest.ui.assistant!, agentId: assistantId } },
    } : manifest;
    return { manifest: boundManifest, installation };
  });

  const assistantIds = new Map<string, boolean>();
  const appIds = new Set<string>();
  const mountPaths = new Map<string, string>();
  const serviceAccountClients = new Map<string, string>();
  for (const app of apps) {
    const clientId = app.installation.bindings?.serviceAccountClientId;
    if (clientId) {
      const owner = serviceAccountClients.get(clientId);
      if (owner) {
        throw new Error(
          `serviceAccountClientId "${clientId}" is bound to both "${owner}" and "${app.installation.appId}"`,
        );
      }
      serviceAccountClients.set(clientId, app.installation.appId);
    }
    const assistant = app.manifest.ui.assistant;
    const assistantId = assistant?.agentId;
    if (assistantId) {
      const appOwned = Boolean(assistant.streamPath);
      // An app-owned stream must resolve to one app. Platform agents may be
      // shared by multiple app overlays without claiming their chat runtime.
      if (assistantIds.has(assistantId) && (appOwned || assistantIds.get(assistantId))) {
        throw new Error("Multiple installed apps claim the assistant");
      }
      assistantIds.set(assistantId, appOwned);
    }
    if (appIds.has(app.installation.appId)) {
      throw new Error(
        `Duplicate External App installation: ${app.installation.appId}`,
      );
    }
    appIds.add(app.installation.appId);
    const mountPath =
      app.installation.runtimeMountPath ?? app.manifest.runtime?.mountPath;
    const expectedMountPath = `/apps/${app.installation.appId}`;
    if (mountPath !== undefined && mountPath !== expectedMountPath) {
      throw new Error(
        `External App "${app.installation.appId}" must use mount path "${expectedMountPath}"`,
      );
    }
    const owner = mountPath ? mountPaths.get(mountPath) : undefined;
    if (owner) {
      throw new Error(
        `External App mount path "${mountPath}" is used by both "${owner}" and "${app.installation.appId}"`,
      );
    }
    if (mountPath) mountPaths.set(mountPath, app.installation.appId);
    const origin =
      app.installation.bindings?.runtimeOrigin ??
      app.installation.runtimeOriginOverride ??
      app.manifest.runtime?.origin;
    if (
      (app.manifest.runtime || app.manifest.api.mounts.length > 0 || app.installation.feedbackPath) &&
      app.installation.installed &&
      app.installation.enabled &&
      !origin
    ) {
      throw new Error(
        `External App "${app.installation.appId}" requires a runtime origin when enabled`,
      );
    }
  }

  const publicSlugs = new Set<string>(["embed", ...appIds]);
  for (const { installation } of apps) {
    const slug = installation.publicAppSlug;
    if (!slug) continue;
    if (publicSlugs.has(slug)) throw new Error(`Conflicting public_app_slug "${slug}"`);
    publicSlugs.add(slug);
  }

  const activeApps = apps.filter(app => app.installation.installed && app.installation.enabled);
  const claims = activeApps.flatMap(app => agenticAppHostPaths(app).map(path => ({ appId: app.installation.appId, path })));
  for (let index = 0; index < claims.length; index++) {
    for (const other of claims.slice(index + 1)) {
      if (other.appId !== claims[index].appId && pathsOverlap(claims[index].path, other.path))
        throw new Error("Conflicting application host route claims");
    }
  }
  validateAgenticAppOwnership(activeApps.map(app => ({
    ...app.manifest,
    ui: { ...app.manifest.ui,
      routes: app.manifest.ui.profiles.find(p => p.id === app.installation.selectedUiProfile)?.mode === "iframe"
        ? [{ id: "home", path: `/apps/${app.installation.publicAppSlug ?? app.manifest.id}` }] : app.manifest.ui.routes,
    },
  })));

  const sorted = apps.sort((left, right) => {
    const leftOrder =
      left.manifest.surfaces.navOrder ?? Number.MAX_SAFE_INTEGER;
    const rightOrder =
      right.manifest.surfaces.navOrder ?? Number.MAX_SAFE_INTEGER;
    return (
      leftOrder - rightOrder ||
      left.manifest.displayName.localeCompare(right.manifest.displayName)
    );
  });
  routingState.__caipeAgenticAppRoutingSnapshot = { path: configPath, apps: sorted };
  return sorted;
}

export function getConfiguredAgenticApp(
  appId: string,
): ConfiguredAgenticApp | null {
  return (
    loadConfiguredAgenticApps().find(
      (app) => app.installation.appId === appId,
    ) ?? null
  );
}

export function agenticAppIdForPublicSlug(slug: string): string | null {
  const apps = getAgenticAppRoutingSnapshot();
  const match = apps.find(({ installation }) =>
    installation.installed && installation.enabled && installation.publicAppSlug === slug,
  );
  if (match) return match.installation.appId;

  // Keep the shell's usual app lookup and error handling for all other IDs.
  const original = apps.find(({ installation }) => installation.appId === slug);
  return original?.installation.publicAppSlug ? null : slug;
}

function parseManifest(value: unknown, path: string): AgenticAppManifest {
  const raw = asRecord(value, path);
  if (raw.apiVersion === "2.0") return validateAgenticAppManifest(raw);
  return normalizeLegacyAgenticAppManifest(parseLegacyManifest(value, path));
}

function parseLegacyManifest(
  value: unknown,
  path: string,
): LegacyAgenticAppManifest {
  const raw = asRecord(value, path);
  const id = requiredAppId(raw.id, `${path}.id`);
  if (raw.apiVersion !== "1.0") {
    throw new Error(`${path}.apiVersion must be "1.0"`);
  }

  const runtimeRaw = asRecord(raw.runtime, `${path}.runtime`);
  assertKnownKeys(
    runtimeRaw,
    [
      "kind",
      "origin",
      "mountPath",
      "preserveMountPath",
      "chrome",
      "maxRequestBodyBytes",
    ],
    `${path}.runtime`,
  );
  if (runtimeRaw.kind !== "proxied-next-zone") {
    throw new Error(`${path}.runtime.kind must be "proxied-next-zone"`);
  }
  if (runtimeRaw.chrome !== undefined && runtimeRaw.chrome !== "iframe") {
    throw new Error(`${path}.runtime.chrome must be "iframe" when set`);
  }

  const authRaw =
    raw.auth === undefined ? undefined : asRecord(raw.auth, `${path}.auth`);
  if (authRaw) {
    assertKnownKeys(authRaw, ["mode"], `${path}.auth`);
  }
  const authMode =
    authRaw?.mode === undefined
      ? "app-scoped-token"
      : requiredString(authRaw.mode, `${path}.auth.mode`);
  if (!AUTH_MODES.has(authMode as AgenticAppAuthMode)) {
    throw new Error(
      `${path}.auth.mode must be "app-scoped-token" or "forward-user-access-token"`,
    );
  }

  const surfacesRaw = asRecord(raw.surfaces, `${path}.surfaces`);
  const accessRaw = asRecord(raw.access, `${path}.access`);
  assertKnownKeys(
    accessRaw,
    [
      "requiredRoles",
      "tokenScopes",
      "policyActions",
      // Accepted catalog metadata from the existing manifest contract. This
      // config-only runtime does not otherwise consume it.
      "canUseCustomAgents",
    ],
    `${path}.access`,
  );
  const tokenScopes = requiredStringArray(
    accessRaw.tokenScopes,
    `${path}.access.tokenScopes`,
  );
  const policyActions = asArray(
    accessRaw.policyActions,
    `${path}.access.policyActions`,
  ).map((entry, index) =>
    parsePolicyAction(entry, `${path}.access.policyActions[${index}]`),
  );
  if (policyActions.length === 0) {
    throw new Error(
      `${path}.access.policyActions must declare at least one action`,
    );
  }
  const declaredScopes = new Set(tokenScopes);
  for (const policy of policyActions) {
    const undeclaredScope = policy.requiredScopes?.find(
      (scope) => !declaredScopes.has(scope),
    );
    if (undeclaredScope) {
      throw new Error(
        `${path}.access policy "${policy.action}" requires undeclared scope "${undeclaredScope}"`,
      );
    }
  }

  const catalogRaw =
    raw.catalog === undefined
      ? undefined
      : asRecord(raw.catalog, `${path}.catalog`);
  const healthRaw =
    raw.health === undefined
      ? undefined
      : asRecord(raw.health, `${path}.health`);

  return {
    id,
    displayName: requiredString(raw.displayName, `${path}.displayName`),
    description: requiredString(raw.description, `${path}.description`),
    apiVersion: "1.0",
    auth: { mode: authMode as AgenticAppAuthMode },
    runtime: {
      kind: "proxied-next-zone",
      mountPath: requiredMountPath(
        runtimeRaw.mountPath,
        `${path}.runtime.mountPath`,
      ),
      ...(runtimeRaw.origin !== undefined
        ? {
            origin: requiredHttpOrigin(
              runtimeRaw.origin,
              `${path}.runtime.origin`,
            ),
          }
        : {}),
      ...(runtimeRaw.preserveMountPath !== undefined
        ? {
            preserveMountPath: optionalBoolean(
              runtimeRaw.preserveMountPath,
              false,
              `${path}.runtime.preserveMountPath`,
            ),
          }
        : {}),
      ...(runtimeRaw.chrome === "iframe" ? { chrome: "iframe" as const } : {}),
      ...(runtimeRaw.maxRequestBodyBytes !== undefined
        ? {
            maxRequestBodyBytes: requiredRequestBodyLimit(
              runtimeRaw.maxRequestBodyBytes,
              `${path}.runtime.maxRequestBodyBytes`,
            ),
          }
        : {}),
    },
    surfaces: {
      showInHub: optionalBoolean(
        surfacesRaw.showInHub,
        true,
        `${path}.surfaces.showInHub`,
      ),
      ...(surfacesRaw.navOrder !== undefined
        ? {
            navOrder: requiredNumber(
              surfacesRaw.navOrder,
              `${path}.surfaces.navOrder`,
            ),
          }
        : {}),
      ...(surfacesRaw.homeEligible !== undefined
        ? {
            homeEligible: optionalBoolean(
              surfacesRaw.homeEligible,
              false,
              `${path}.surfaces.homeEligible`,
            ),
          }
        : {}),
    },
    access: {
      tokenScopes,
      policyActions,
      ...(accessRaw.requiredRoles !== undefined
        ? {
            requiredRoles: requiredStringArray(
              accessRaw.requiredRoles,
              `${path}.access.requiredRoles`,
              true,
            ),
          }
        : {}),
    },
    ...(healthRaw
      ? {
          health: {
            endpoint: requiredAbsolutePath(
              healthRaw.endpoint,
              `${path}.health.endpoint`,
            ),
            ...(healthRaw.timeoutMs !== undefined
              ? {
                  timeoutMs: requiredNumber(
                    healthRaw.timeoutMs,
                    `${path}.health.timeoutMs`,
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(catalogRaw
      ? {
          catalog: {
            ...(catalogRaw.categories !== undefined
              ? {
                  categories: requiredStringArray(
                    catalogRaw.categories,
                    `${path}.catalog.categories`,
                    true,
                  ),
                }
              : {}),
            ...(catalogRaw.capabilities !== undefined
              ? {
                  capabilities: requiredStringArray(
                    catalogRaw.capabilities,
                    `${path}.catalog.capabilities`,
                    true,
                  ),
                }
              : {}),
            ...(catalogRaw.icon !== undefined
              ? {
                  icon: requiredString(catalogRaw.icon, `${path}.catalog.icon`),
                }
              : {}),
            ...(catalogRaw.supportUrl !== undefined
              ? {
                  supportUrl: requiredHttpOrigin(
                    catalogRaw.supportUrl,
                    `${path}.catalog.supportUrl`,
                    true,
                  ),
                }
              : {}),
          },
        }
      : {}),
  };
}

function parsePolicyAction(
  value: unknown,
  path: string,
): AgenticAppPolicyAction {
  const raw = asRecord(value, path);
  assertKnownKeys(
    raw,
    [
      "action",
      "description",
      "defaultEffect",
      "reasonCode",
      "requiredScopes",
      "method",
      "path",
    ],
    path,
  );
  const method =
    raw.method === undefined
      ? undefined
      : requiredString(raw.method, `${path}.method`).toUpperCase();
  if (method && !HTTP_METHODS.has(method)) {
    throw new Error(`${path}.method is not supported`);
  }
  if ((raw.method === undefined) !== (raw.path === undefined)) {
    throw new Error(
      `${path}.method and ${path}.path must be declared together`,
    );
  }
  const defaultEffect = raw.defaultEffect ?? "deny";
  if (defaultEffect !== "allow" && defaultEffect !== "deny") {
    throw new Error(`${path}.defaultEffect must be "allow" or "deny"`);
  }
  return {
    action: requiredString(raw.action, `${path}.action`),
    defaultEffect,
    ...(raw.description !== undefined
      ? { description: requiredString(raw.description, `${path}.description`) }
      : {}),
    ...(raw.reasonCode !== undefined
      ? { reasonCode: requiredString(raw.reasonCode, `${path}.reasonCode`) }
      : {}),
    ...(raw.requiredScopes !== undefined
      ? {
          requiredScopes: requiredStringArray(
            raw.requiredScopes,
            `${path}.requiredScopes`,
          ),
        }
      : {}),
    ...(method ? { method: method as AgenticAppPolicyAction["method"] } : {}),
    ...(raw.path !== undefined
      ? { path: requiredAbsolutePath(raw.path, `${path}.path`) }
      : {}),
  };
}

function parseAccessOverrides(
  value: unknown,
  path: string,
): AgenticAppInstallation["accessOverrides"] {
  const raw = asRecord(value, path);
  const unknown = Object.keys(raw).find(
    (key) => key !== "requiredRoles" && key !== "required_roles",
  );
  if (unknown) throw new Error(`${path} has unknown key "${unknown}"`);
  const roles = raw.requiredRoles ?? raw.required_roles;
  return {
    ...(roles !== undefined
      ? {
          requiredRoles: requiredStringArray(
            roles,
            `${path}.requiredRoles`,
            true,
          ),
        }
      : {}),
  };
}

function parseNavigationOverrides(value: unknown, path: string): AgenticAppInstallation["navigationOverrides"] {
  const raw = asRecord(value, path);
  assertKnownKeys(raw, ["visible", "label", "order", "sections"], path);
  const sections = raw.sections;
  if (sections !== undefined && !Array.isArray(sections))
    throw new Error(`${path}.sections must be an array`);
  if (raw.order !== undefined && (typeof raw.order !== "number" || !Number.isFinite(raw.order)))
    throw new Error(`${path}.order must be finite`);
  return {
    ...(raw.visible !== undefined ? { visible: optionalBoolean(raw.visible, true, `${path}.visible`) } : {}),
    ...(raw.label !== undefined ? { label: requiredString(raw.label, `${path}.label`) } : {}),
    ...(raw.order !== undefined ? { order: raw.order as number } : {}),
    ...(Array.isArray(sections) ? {
      sections: sections.map((entry, index) => {
        const field = `${path}.sections[${index}]`;
        const section = asRecord(entry, field);
        assertKnownKeys(section, ["label", "href", "visibility"], field);
        const href = requiredAbsolutePath(section.href, `${field}.href`);
        const [pathname] = href.split("?", 1);
        if (/[\\#\u0000-\u0020\u007f]/.test(href) ||
          /\/{2}|%(?:2f|5c|2e)|(?:^|\/)\.{1,2}(?:\/|$)/i.test(pathname)) {
          throw new Error(`${field}.href must be a safe app path`);
        }
        const item = { label: requiredString(section.label, `${field}.label`), href };
        if (section.visibility === undefined) return item;
        const visibility = asRecord(section.visibility, `${field}.visibility`);
        assertKnownKeys(visibility, ["path", "field"], `${field}.visibility`);
        const checkPath = requiredString(visibility.path, `${field}.visibility.path`);
        const key = requiredString(visibility.field, `${field}.visibility.field`);
        if (!/^\/api(?:\/[A-Za-z0-9_-]+)+$/.test(checkPath) || !/^[A-Za-z][A-Za-z0-9_]*$/.test(key)) {
          throw new Error(`${field}.visibility requires an app API path and a simple JSON field name`);
        }
        return { ...item, visibility: { path: checkPath, field: key } };
      }),
    } : {}),
  };
}

function parseBindings(
  value: unknown,
  path: string,
): NonNullable<AgenticAppInstallation["bindings"]> {
  const raw = asRecord(value, path);
  assertKnownKeys(raw, ["runtimeOrigin", "resources", "serviceAccountClientId", "appManagedNotificationInbox"], path);
  const resources =
    raw.resources === undefined
      ? undefined
      : asRecord(raw.resources, `${path}.resources`);
  return {
    ...(raw.runtimeOrigin !== undefined
      ? {
          runtimeOrigin: requiredHttpOrigin(
            raw.runtimeOrigin,
            `${path}.runtimeOrigin`,
          ),
        }
      : {}),
    ...(raw.serviceAccountClientId !== undefined
      ? {
          serviceAccountClientId: requiredString(
            raw.serviceAccountClientId,
            `${path}.serviceAccountClientId`,
          ),
        }
      : {}),
    ...(raw.appManagedNotificationInbox !== undefined
      ? { appManagedNotificationInbox: optionalBoolean(raw.appManagedNotificationInbox, false, `${path}.appManagedNotificationInbox`) }
      : {}),
    ...(resources
      ? {
          resources: Object.fromEntries(
            Object.entries(resources).map(([key, value]) => [
              requiredAppId(key, `${path}.resources key`),
              requiredString(value, `${path}.resources.${key}`),
            ]),
          ),
        }
      : {}),
  };
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
  return value;
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowedKeys: readonly string[],
  path: string,
): void {
  const allowed = new Set(allowedKeys);
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown) throw new Error(`${path} has unknown key "${unknown}"`);
}

function requiredString(value: unknown, path: string): string {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result) throw new Error(`${path} must be a non-empty string`);
  return result;
}

function requiredAppId(value: unknown, path: string): string {
  const result = requiredString(value, path);
  if (!APP_ID_PATTERN.test(result)) {
    throw new Error(`${path} must be a lowercase DNS-style identifier`);
  }
  return result;
}

function optionalBoolean(
  value: unknown,
  fallback: boolean,
  path: string,
): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`${path} must be a boolean`);
  return value;
}

function requiredNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${path} must be a finite number`);
  }
  return value;
}

function requiredRequestBodyLimit(value: unknown, path: string): number {
  const result = requiredNumber(value, path);
  if (!Number.isSafeInteger(result) || result < 1) {
    throw new Error(`${path} must be a positive integer number of bytes`);
  }
  if (result > MAX_AGENTIC_APP_REQUEST_BODY_BYTES) {
    throw new Error(
      `${path} must not exceed ${MAX_AGENTIC_APP_REQUEST_BODY_BYTES} bytes`,
    );
  }
  return result;
}

function requiredStringArray(
  value: unknown,
  path: string,
  allowEmpty = false,
): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new Error(
      `${path} must be ${allowEmpty ? "an" : "a non-empty"} array`,
    );
  }
  return value.map((entry, index) =>
    requiredString(entry, `${path}[${index}]`),
  );
}

function requiredAbsolutePath(value: unknown, path: string): string {
  const result = requiredString(value, path);
  if (!result.startsWith("/") || result.startsWith("//")) {
    throw new Error(`${path} must be an absolute path`);
  }
  return result;
}

function requiredMountPath(value: unknown, path: string): string {
  const result = requiredAbsolutePath(value, path).replace(/\/+$/, "");
  if (!result.startsWith("/apps/")) {
    throw new Error(`${path} must be below /apps/`);
  }
  return result;
}

function requiredHttpOrigin(
  value: unknown,
  path: string,
  allowPath = false,
): string {
  const raw = requiredString(value, path);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${path} must be an absolute HTTP(S) URL`);
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    (!allowPath && parsed.pathname !== "/") ||
    (!allowPath && (parsed.search || parsed.hash))
  ) {
    throw new Error(`${path} must be an HTTP(S) origin without credentials`);
  }
  return allowPath ? parsed.toString() : parsed.origin;
}

function requiredFeedbackPath(value: unknown, label: string): string {
  const path = requiredString(value, label);
  if (!/^\/[a-zA-Z0-9_/-]+$/.test(path) || path.includes("//")) {
    throw new Error(`${label} must be a canonical app-relative path without query parameters`);
  }
  return path;
}
