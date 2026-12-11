import type { AgenticAppManifest, AgenticAppAuthMode, AgenticAppPolicyAction } from "../../app-sdk/agentic-app-manifest.mjs";

export type { AgenticAppManifest, AgenticAppUiProfile, AgenticAppAuthMode, AgenticAppPolicyAction } from "../../app-sdk/agentic-app-manifest.mjs";
export type AgenticAppRuntimeKind = "proxied-next-zone";

export const DEFAULT_AGENTIC_APP_MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;
export const MAX_AGENTIC_APP_REQUEST_BODY_BYTES = 64 * 1024 * 1024;

/** Compatibility input for existing hosted deployments. */
export interface LegacyAgenticAppManifest {
  id: string;
  displayName: string;
  description: string;
  apiVersion: "1.0";
  auth: {
    mode: AgenticAppAuthMode;
  };
  runtime: {
    kind: AgenticAppRuntimeKind;
    origin?: string;
    mountPath: string;
    preserveMountPath?: boolean;
    chrome?: "iframe";
    maxRequestBodyBytes?: number;
  };
  surfaces: {
    showInHub: boolean;
    navOrder?: number;
    homeEligible?: boolean;
  };
  access: {
    requiredRoles?: string[];
    tokenScopes: string[];
    policyActions: AgenticAppPolicyAction[];
  };
  health?: {
    endpoint: string;
    timeoutMs?: number;
  };
  catalog?: {
    categories?: string[];
    capabilities?: string[];
    icon?: string;
    supportUrl?: string;
  };
}

export type AgenticAppTokenSigningAlgorithm = "HS256" | "RS256";

export interface AgenticAppInstallation {
  appId: string;
  packageId: string;
  installed: boolean;
  enabled: boolean;
  visible: boolean;
  tokenSigningAlgorithm?: AgenticAppTokenSigningAlgorithm;
  selectedUiProfile?: string;
  appVersion?: string;
  bindings?: {
    runtimeOrigin?: string;
    resources?: Record<string, string>;
    /** Client id of the service account this app uses to call the host. */
    serviceAccountClientId?: string;
    /** Keep app-selected recipients on the direct in-app delivery path after event registration. */
    appManagedNotificationInbox?: boolean;
  };
  runtimeMountPath?: string;
  runtimeOriginOverride?: string;
  /** Explicit operator approval of declared iframe host routes. */
  hostRouteClaims?: string[];
  /** App-owned feedback submission path, relative to its runtime origin. */
  feedbackPath?: string;
  /** Optional deployment-owned feature labels for the host report form. */
  feedbackFeatures?: string[];
  /** Server-owned GitHub handler; never accepts repository or token selection from a request. */
  feedbackGitHub?: { repository: string; tokenEnv: string; screenshotsRepository?: string; label?: string; style?: import("@/lib/feedback-issue-style").FeedbackIssueStyle };
  navigationOverrides?: {
    visible?: boolean;
    label?: string;
    order?: number;
    sections?: AgenticAppNavigationSectionConfig[];
  };
  accessOverrides?: {
    requiredRoles?: string[];
  };
}

export interface ConfiguredAgenticApp {
  manifest: AgenticAppManifest;
  installation: AgenticAppInstallation;
}

export interface AgenticAppNavigationSection {
  label: string;
  href: string;
}

export interface AgenticAppNavigationSectionConfig extends AgenticAppNavigationSection {
  /** The app must return this boolean field as true for the requesting user. */
  visibility?: { path: string; field: string };
}

export interface PublicAgenticApp {
  appId: string;
  icon?: string;
  displayName: string;
  description: string;
  href: string;
  canLaunch: boolean;
  blockedReasons: string[];
  categories: string[];
  capabilities: string[];
  uiMode?: "native-package" | "iframe";
  hostPaths?: string[];
  navigation?: {
    label: string;
    href: string;
    icon?: "book-open" | "folder-kanban" | "layout-grid";
    order?: number;
    sections?: AgenticAppNavigationSection[];
  };
  assistantOptions?: import("../../app-sdk/assistant-options.mjs").AssistantOptions;
  assistantOverlay?: "host" | "app";
  feedbackEnabled?: boolean;
  assistantEnabled?: boolean;
  assistantAgentId?: string;
  assistantLabel?: string;
  assistantAgentName?: string;
}

export interface AgenticAppAssistantContextRecord {
  contextId: string;
  appId: string;
  sessionId: string;
  schemaVersion: string;
  route: string;
  payloadSizeBytes: number;
  validationStatus: "accepted" | "ignored" | "rejected";
  createdAt: string;
  expiresAt: string;
  title?: string;
  summary?: string;
  selection?: string;
  resourceRefs?: Array<Record<string, string>>;
  suggestedPrompts?: string[];
  reasonCode?: string;
}
