import type { SmartLabelBetaResponse } from "./kroki-recommend";

export const WEB_CENTRAL_BRIDGE_VERSION: string;

export interface CentralEngineConnectionConfig {
  configured: boolean;
  urlValid: boolean;
  hasUrl: boolean;
  hasToken: boolean;
  baseUrl: string | null;
  bearerToken: string | null;
  timeoutMs: number;
  explicitLegacyFallback: boolean;
}

export interface CentralSelectionCapabilities {
  canAutoApply: boolean;
  canPreviewCandidates: boolean;
  canConfirmAndApply: boolean;
}

export interface CentralEngineBridgeMetadata {
  used: boolean;
  connectionState:
    | "CONNECTED"
    | "CONFIGURED"
    | "UNCONFIGURED"
    | "INVALID_ENDPOINT_SCHEME"
    | "TIMEOUT"
    | "UNREACHABLE"
    | "AUTH_FAILED"
    | "UPSTREAM_ERROR";
  bridgeVersion: string;
  requestId?: string | null;
  engineFingerprint: string | null;
  centralStatus?: string;
  decisionCode?: string;
  cacheHit?: boolean;
  geometryEngineVersion?: string | null;
  adapterVersion?: string | null;
  figureDomain?: string | null;
  selectionCapabilities?: CentralSelectionCapabilities | null;
  selectionOutcome?: Record<string, any> | null;
  appliedFixesCount?: number;
  appliedFixes?: Array<{ ruleId: string; description: string }>;
  leaderCount?: number;
  leaderDiagnostics?: Array<Record<string, any>>;
  reviewReasons?: Array<{ stage: string; code: string; message: string }>;
  qualityGates?: Record<string, string> | null;
  printDimensionsMm?: {
    skeletonWidthMm: number | null;
    totalFigureWidthMm: number | null;
    maxColumnWidthMm: number | null;
  } | null;
  pngSha256?: string | null;
}

export function resolveCentralFigureFactoryConfig(
  env?: Record<string, string | undefined>
): CentralEngineConnectionConfig;

export function handleSmartLabelCentralGet(deps: {
  getSession: () => Promise<any>;
  env?: Record<string, string | undefined>;
}): Promise<{ httpStatus: number; body: Record<string, any> }>;

export function handleSmartLabelCentralPost(
  requestBody: any,
  deps: {
    getSession: () => Promise<any>;
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    krokiBaseUrl?: string;
    timeoutMs?: number;
  }
): Promise<{
  httpStatus: number;
  body:
    | (SmartLabelBetaResponse & {
        canAutoApply?: boolean;
        canPreviewCandidates?: boolean;
        canConfirmAndApply?: boolean;
        requiresCentralConfirmOnApply?: boolean;
        candidateSelectionPayload?: Record<string, any> | null;
        centralConfirmationVerified?: boolean;
        centralEngine?: CentralEngineBridgeMetadata;
      })
    | Record<string, any>;
}>;
