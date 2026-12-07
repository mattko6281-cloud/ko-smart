export function sha256HexSync(text: string): string;

export function evaluateRenderCompletionAdoption(params: {
  completedRevision: number;
  completedInputSha256: string;
  latestRequestedRevision: number;
  latestRequestedInputSha256: string;
}): {
  adopt: boolean;
  reasonCode: string;
};

export function evaluateEditorPreviewSyncState(params: {
  rawInput: string;
  editorRevision: number;
  requestedRenderRevision: number;
  adoptedPreviewRevision: number;
  adoptedInputSha256: string;
  isRendering: boolean;
  renderError: string;
}): {
  hasContent: boolean;
  editorInputSha256: string;
  adoptedInputSha256: string;
  isDebouncePending: boolean;
  isRenderInFlight: boolean;
  isPreviewSynced: boolean;
  isPreviewPendingSync: boolean;
  syncPhase: "empty" | "debounce-pending" | "rendering" | "synced" | "error";
};

export function buildAtomicExportSnapshot(params: {
  currentRawInput: string;
  editorRevision: number;
  renderEngine: string;
  getProcessedInput: (code: string) => string;
  buildKrokiUrl: (processedSource: string, format: "svg" | "png", engine: string) => string;
}): {
  ok: boolean;
  reasonCode: string;
  snapshotCode: string;
  snapshotSha256: string;
  processedCode: string;
  processedSha256: string;
  wasTransformedForRender?: boolean;
  editorRevision: number;
  exportSvgUrl: string;
  exportPngUrl: string;
};
