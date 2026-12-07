// ============================================================================
// K-SMART — 에디터 원문 · 라이브 미리보기 · PNG/TikZ 내보내기 리비전 동기화 컨트롤러
// ============================================================================
// 보장 불변식 (Section 3):
//   1. 에디터 코드 변경마다 단조 증가하는 editorRevision 과 UTF-8 SHA-256(editorInputSha256)을 부여한다.
//   2. 스마트 라벨 후보 적용·원본 복원·템플릿 로드 등 확정적 전환은 800ms 디바운스를 기다리지 않고
//      즉시 렌더 요청 리비전으로 승격(flush)한다.
//   3. 늦게 도착한 이전 리비전의 렌더링 응답(completedRevision < latestRequestedRevision)은
//      절대 최신 채택 미리보기(adoptedPreview)를 덮어쓰지 못한다.
//   4. PNG 저장 및 HWP 자동복사(+ 선택적 .txt 저장)는 항상 클릭 시점의 단일 에디터 원문 스냅샷으로부터
//      전처리 입력(processedCode), 렌더링 URL(exportSvgUrl/exportPngUrl), 저장 텍스트(snapshotCode)를
//      원자적으로 함께 생성하여 새 TikZ와 이전 PNG가 한 출력 묶음에 섞이는 현상을 원천 차단한다.
// ============================================================================

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * 브라우저/Node 공용 동기식 UTF-8 SHA-256 hex 계산기.
 * @param {string} text
 * @returns {string}
 */
export function sha256HexSync(text) {
  const bytes = new TextEncoder().encode(String(text ?? ""));
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const paddedLen = (((bytes.length + 9 + 63) >> 6) << 6);
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, bitLenHi, false);
  dv.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667,
    h1 = 0xbb67ae85,
    h2 = 0x3c6ef372,
    h3 = 0xa54ff53a,
    h4 = 0x510e527f,
    h5 = 0x9b05688c,
    h6 = 0x1f83d9ab,
    h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const y = w[i - 2];
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0,
      b = h1,
      c = h2,
      d = h3,
      e = h4,
      f = h5,
      g = h6,
      h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K256[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * 완료된 렌더링 응답이 최신 요청 리비전과 정확히 일치할 때만 미리보기 채택을 허용한다.
 * 늦게 도착한 이전 리비전(completedRevision < latestRequestedRevision)은 거부한다.
 */
export function evaluateRenderCompletionAdoption({
  completedRevision,
  completedInputSha256,
  latestRequestedRevision,
  latestRequestedInputSha256,
}) {
  if (
    typeof completedRevision !== "number" ||
    !Number.isInteger(completedRevision) ||
    completedRevision <= 0
  ) {
    return { adopt: false, reasonCode: "invalid-revision" };
  }
  if (completedRevision !== latestRequestedRevision) {
    return { adopt: false, reasonCode: "stale-render-revision" };
  }
  if (
    completedInputSha256 &&
    latestRequestedInputSha256 &&
    completedInputSha256 !== latestRequestedInputSha256
  ) {
    return { adopt: false, reasonCode: "render-input-hash-mismatch" };
  }
  return { adopt: true, reasonCode: "latest-revision-matched" };
}

/**
 * 에디터 현재 원문과 채택된 미리보기 사이의 동기화 상태를 판정한다.
 */
export function evaluateEditorPreviewSyncState({
  rawInput,
  editorRevision,
  requestedRenderRevision,
  adoptedPreviewRevision,
  adoptedInputSha256,
  isRendering,
  renderError,
}) {
  const trimmed = String(rawInput ?? "").trim();
  const editorInputSha256 = trimmed ? sha256HexSync(rawInput) : "";
  if (!trimmed) {
    return {
      hasContent: false,
      editorInputSha256: "",
      adoptedInputSha256: "",
      isDebouncePending: false,
      isRenderInFlight: false,
      isPreviewSynced: true,
      isPreviewPendingSync: false,
      syncPhase: "empty",
    };
  }
  const isDebouncePending = editorRevision > requestedRenderRevision;
  const hashMatches = Boolean(adoptedInputSha256 && adoptedInputSha256 === editorInputSha256);
  const revMatches = adoptedPreviewRevision === editorRevision;
  const hasError = Boolean(renderError);
  const isPreviewSynced = Boolean(!isDebouncePending && !isRendering && !hasError && revMatches && hashMatches);
  const isPreviewPendingSync = Boolean(!hasError && !isPreviewSynced);

  let syncPhase = "synced";
  if (hasError) syncPhase = "error";
  else if (isDebouncePending) syncPhase = "debounce-pending";
  else if (isRendering || !revMatches || !hashMatches) syncPhase = "rendering";

  return {
    hasContent: true,
    editorInputSha256,
    adoptedInputSha256: adoptedInputSha256 || "",
    isDebouncePending,
    isRenderInFlight: Boolean(isRendering),
    isPreviewSynced,
    isPreviewPendingSync,
    syncPhase,
  };
}

/**
 * PNG 저장 / HWP 클립보드 자동복사 / .txt 동시 저장 시 사용할 원자적 출력 스냅샷을 생성한다.
 * 디바운스 대기 중(debouncedInput !== rawInput)에 클릭하더라도 항상 현재 에디터 원문(currentRawInput)
 * 하나에서만 SVG/PNG URL과 .txt 본문을 생성하므로 새 TikZ와 이전 PNG가 절대 섞이지 않는다.
 */
export function buildAtomicExportSnapshot({
  currentRawInput,
  editorRevision,
  renderEngine,
  getProcessedInput,
  buildKrokiUrl,
}) {
  const snapshotCode = String(currentRawInput ?? "");
  if (!snapshotCode.trim()) {
    return {
      ok: false,
      reasonCode: "empty-input",
      snapshotCode: "",
      snapshotSha256: "",
      processedCode: "",
      processedSha256: "",
      editorRevision: Number(editorRevision || 0),
      exportSvgUrl: "",
      exportPngUrl: "",
    };
  }
  const snapshotSha256 = sha256HexSync(snapshotCode);
  const processedCode = getProcessedInput(snapshotCode);
  const processedSha256 = sha256HexSync(processedCode);
  const exportSvgUrl = buildKrokiUrl(processedCode, "svg", renderEngine);
  const exportPngUrl = buildKrokiUrl(processedCode, "png", renderEngine);

  return {
    ok: true,
    reasonCode: "atomic-snapshot-ready",
    snapshotCode,
    snapshotSha256,
    processedCode,
    processedSha256,
    wasTransformedForRender: processedCode !== snapshotCode,
    editorRevision: Number(editorRevision || 0),
    exportSvgUrl,
    exportPngUrl,
  };
}
