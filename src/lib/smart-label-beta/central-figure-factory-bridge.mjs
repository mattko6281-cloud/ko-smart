// ============================================================================
// KO-SMART 웹앱 <-> 중앙 Figure Factory 스마트정제 서버 측 연동 어댑터
// ============================================================================
// 설계 및 보안 원칙:
//   1. 기하·스마트정제 알고리즘을 웹앱에 중복 복제하지 않고, 서버 측에서만
//      중앙 Figure Factory(`POST /v1/figures/process`)를 인증 호출한다.
//   2. 중앙 서버 주소(KOSMART_CENTRAL_FIGURE_API_URL)와 비밀 토큰(KOSMART_CENTRAL_FIGURE_API_TOKEN)은
//      오직 Next.js 서버 런타임(env)에서만 읽으며 브라우저 응답·로그에 절대 노출하지 않는다.
//   3. 중앙 서버 미설정·연결 실패·인증 실패를 성공으로 위장하거나, 안내 없이 구 로컬 엔진 결과로
//      조용히 대체하지 않는다.
//   4. 비공개 코어 44개 모듈(kroki-recommend.mjs 등)의 바이트 무결성은 100% 보존한다.
//   5. 자동 적용 가능(canAutoApply), 후보 미리보기 가능(canPreviewCandidates),
//      사용자 대응 확인 후 적용 가능(canConfirmAndApply) 상태를 분리하고,
//      후보 확인 적용 시 중앙 서버에 inputHash + candidateId + 명시적 1:1 매핑 + engineFingerprint를 전달해 재검증한다.
// ============================================================================

import crypto from "node:crypto";
import {
  computeInputHash,
  extractTikzpictureBlock,
  handleSmartLabelGet,
  isSmartLabelBetaServerEnabled,
  renderTikzViaKroki,
  verifyDeveloperSession,
} from "./kroki-recommend.mjs";

export const WEB_CENTRAL_BRIDGE_VERSION = "1.1.0-central-candidate-selection-bridge";

function svgToDataUri(svgText) {
  return `data:image/svg+xml;base64,${Buffer.from(String(svgText || ""), "utf8").toString("base64")}`;
}

function sanitizeBridgeErrorText(raw) {
  return String(raw || "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[CENTRAL_API_ENDPOINT]")
    .slice(0, 360);
}

export function resolveCentralFigureFactoryConfig(env = process.env) {
  const rawUrl = String(
    env?.KOSMART_CENTRAL_FIGURE_API_URL || env?.KOSMART_FIGURE_API_URL || ""
  ).trim();
  const rawToken = String(
    env?.KOSMART_CENTRAL_FIGURE_API_TOKEN || env?.KOSMART_FIGURE_API_TOKEN || ""
  ).trim();
  const explicitLegacyFallback =
    String(env?.KOSMART_ALLOW_EXPLICIT_LOCAL_LEGACY_FALLBACK || "")
      .trim()
      .toLowerCase() === "true";
  const timeoutMsRaw = Number(env?.KOSMART_CENTRAL_FIGURE_TIMEOUT_MS || 28_000);
  const timeoutMs =
    Number.isFinite(timeoutMsRaw) && timeoutMsRaw >= 3000 && timeoutMsRaw <= 60_000
      ? timeoutMsRaw
      : 28_000;

  let normalizedBaseUrl = "";
  let urlValid = false;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (
        parsed.protocol === "https:" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost"
      ) {
        normalizedBaseUrl = parsed.origin;
        urlValid = true;
      }
    } catch {
      urlValid = false;
    }
  }

  const configured = Boolean(urlValid && rawToken.length >= 12);
  return {
    configured,
    urlValid,
    hasUrl: Boolean(rawUrl),
    hasToken: Boolean(rawToken),
    baseUrl: configured ? normalizedBaseUrl : null,
    bearerToken: configured ? rawToken : null,
    timeoutMs,
    explicitLegacyFallback,
  };
}

function detectNonTikzInputKind(rawInput) {
  const s = String(rawInput || "").trim();
  if (!s) return { ok: false, code: "empty-input", message: "정리할 TikZ 코드가 비어 있습니다." };
  if (s.length > 64 * 1024) {
    return {
      ok: false,
      code: "input-too-large",
      message: "TikZ 입력 크기가 허용 한도(64KB)를 초과했습니다.",
    };
  }
  if (/^data:image\//i.test(s) || /^<svg[\s>]/i.test(s)) {
    return {
      ok: false,
      code: "non-tikz-image-input",
      message:
        "이미지(PNG/SVG) 데이터는 곧바로 TikZ 정제 엔진으로 처리할 수 없습니다. \\begin{tikzpicture}...\\end{tikzpicture} 형식의 TikZ 코드를 입력해 주세요.",
    };
  }
  if (!/\\begin\{tikzpicture\}/.test(s) || !/\\end\{tikzpicture\}/.test(s)) {
    return {
      ok: false,
      code: "missing-tikzpicture-block",
      message:
        "유효한 \\begin{tikzpicture} ... \\end{tikzpicture} 블록이 확인되지 않아 중앙 정제를 실행할 수 없습니다.",
    };
  }
  return { ok: true, code: null, message: null };
}

export async function handleSmartLabelCentralGet(deps) {
  const env = deps?.env ?? process.env;
  const baseRes = await handleSmartLabelGet({
    getSession: deps.getSession,
    env,
  });
  if (!baseRes?.body?.ok) {
    return baseRes;
  }

  const centralCfg = resolveCentralFigureFactoryConfig(env);
  return {
    httpStatus: baseRes.httpStatus,
    body: {
      ...baseRes.body,
      centralBridgeVersion: WEB_CENTRAL_BRIDGE_VERSION,
      centralEngine: {
        configured: centralCfg.configured,
        connectionState: centralCfg.configured
          ? "CONFIGURED"
          : centralCfg.hasUrl && !centralCfg.urlValid
          ? "INVALID_ENDPOINT_SCHEME"
          : "UNCONFIGURED",
        explicitLegacyFallbackEnabled: centralCfg.explicitLegacyFallback,
      },
    },
  };
}

async function postCentralProcessOnce({
  baseUrl,
  bearerToken,
  payload,
  timeoutMs,
  fetchImpl,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl}/v1/figures/process`, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return {
      ok: res.ok,
      httpStatus: res.status,
      retryAfterHeader: res.headers.get("retry-after"),
      json,
      rawTextPreview: text.slice(0, 240),
    };
  } finally {
    clearTimeout(timer);
  }
}

function adaptCorrespondenceRowsForModal(rows, kind) {
  if (!Array.isArray(rows)) return [];
  return rows.map((r, idx) => {
    const rec = r.recommend || null;
    const swap = r.swapAlternative || r.swap || null;
    const nodeId = r.labelId || r.nodeId || `${kind}-row-${idx}`;
    const origShift = Array.isArray(r.origShiftPt)
      ? r.origShiftPt
      : Array.isArray(r.origShift)
      ? r.origShift
      : [0, 0];
    return {
      nodeId,
      labelId: nodeId,
      label: String(r.label || ""),
      ...(r.cleanLabel ? { cleanLabel: String(r.cleanLabel) } : {}),
      origShift,
      recommend: rec
        ? {
            targetId: rec.targetId || null,
            targetDisplayKo: rec.targetDisplayKo || rec.curveShape || "추천 그래프",
            targetShortKo: rec.targetShortKo || rec.curveShape || "추천 그래프",
            strokeIndex: rec.strokeIndex ?? null,
            plotExpr: rec.plotExpr || "",
            readableExpr: rec.readableExpr || "",
            domain: Array.isArray(rec.domain) ? rec.domain : null,
            lineEndsMath: Array.isArray(rec.lineEndsMath) ? rec.lineEndsMath : null,
            curveShape: rec.curveShape || "",
            commentHint: rec.commentHint || "",
            distLinePt: rec.distLinePt ?? null,
            shift: Array.isArray(rec.shiftPt) ? rec.shiftPt : Array.isArray(rec.shift) ? rec.shift : [0, 0],
            movedPt: rec.movedPt ?? 0,
            autoModified: Boolean(rec.autoModified),
            placementDisplayKo: rec.placementDisplayKo || "대응 그래프 주변 여백 배치",
          }
        : null,
      swap: swap
        ? {
            targetId: swap.targetId || null,
            targetDisplayKo: swap.targetDisplayKo || swap.curveShape || "대안 그래프",
            targetShortKo: swap.targetShortKo || swap.curveShape || "대안 그래프",
            strokeIndex: swap.strokeIndex ?? null,
            plotExpr: swap.plotExpr || "",
            readableExpr: swap.readableExpr || "",
            domain: Array.isArray(swap.domain) ? swap.domain : null,
            lineEndsMath: Array.isArray(swap.lineEndsMath) ? swap.lineEndsMath : null,
            curveShape: swap.curveShape || "",
            commentHint: swap.commentHint || "",
            distLinePt: swap.distLinePt ?? null,
            shift: Array.isArray(swap.shiftPt) ? swap.shiftPt : Array.isArray(swap.shift) ? swap.shift : [0, 0],
            movedPt: swap.movedPt ?? 0,
            autoModified: Boolean(swap.autoModified ?? true),
            placementDisplayKo: swap.placementDisplayKo || "대안 그래프 주변 여백 배치",
          }
        : null,
      hold: {
        strokeIndex: null,
        shift: origShift,
        movedPt: 0,
        autoModified: false,
      },
    };
  });
}

function buildSelectionPayloadFromCentralCandidate(
  cand,
  selectionContract,
  engineFingerprint,
  webEditorInputHash
) {
  if (!cand || !selectionContract) return null;
  return {
    selectionSchema: "kosmart-candidate-selection-v1",
    sourceInputSha256: selectionContract.sourceInputSha256,
    ...(webEditorInputHash ? { webEditorInputHash } : {}),
    expectedEngineFingerprint: engineFingerprint || selectionContract.engineFingerprint || null,
    expectedPolicyVersion: selectionContract.policyAdapterVersion || null,
    candidateId: cand.candidateId,
    multiAbstractAction: cand.multiAbstractAction || "hold",
    lineNameAction: cand.lineNameAction || "hold",
    mappings: Array.isArray(cand.mappings)
      ? cand.mappings.map((m) => ({
          role: m.role || "multi-abstract-function",
          label: m.label,
          targetId: m.targetId,
          ...(m.targetExpr ? { targetExpr: m.targetExpr } : {}),
          ...(Array.isArray(m.targetDomain) ? { targetDomain: m.targetDomain } : {}),
        }))
      : [],
  };
}

function buildVariantFromCentralCandidate({
  actionMode,
  cand,
  rawTikz,
  extracted,
  originalSvgDataUri,
  svgByFullCode,
  centralPngDataUri,
  selectionContract,
  engineFingerprint,
  webEditorInputHash,
  holdReviewReasons,
}) {
  if (!cand) {
    // 선택 불가 또는 변경 없음(원본 그대로 유지) 상태의 hold 폴백 변형
    if (actionMode !== "hold") return null;
    const unresCount = Array.isArray(holdReviewReasons) ? holdReviewReasons.length : 0;
    return {
      actionMode: "hold",
      ok: true,
      status: "unchanged",
      reasonCode: "KEPT_ORIGINAL_HOLD",
      message: "함수·직선 라벨을 이동하지 않고 원본 배치를 그대로 유지합니다.",
      canApply: false,
      canAutoApply: false,
      canPreviewCandidates: Boolean(selectionContract?.selectionCapabilities?.canPreviewCandidates),
      canConfirmAndApply: false,
      requiresCentralConfirmOnApply: false,
      candidateSelectionPayload: null,
      verified: unresCount === 0,
      recommendedCode: rawTikz,
      movedCount: 0,
      fnMovedCount: 0,
      tickMovedCount: 0,
      originMovedCount: 0,
      pointLabelMovedCount: 0,
      axisLetterMovedCount: 0,
      lineNameMovedCount: 0,
      heldCount: unresCount,
      axisOption: { requested: true, applied: false, editsCount: 0 },
      collisionDiagnostics: {
        measurementComplete: true,
        hasUnresolvedCollisions: false,
        allCollisionsResolved: unresCount === 0,
        counts: {
          resolved: 0,
          newlyIntroduced: 0,
          preExistingUnresolved: 0,
          unmeasuredNodes: 0,
          finalTotal: 0,
        },
        resolvedCollisions: [],
        preExistingUnresolvedCollisions: [],
        newlyIntroducedCollisions: [],
        unmeasuredNodes: [],
      },
      preview: {
        originalSvgDataUri,
        recommendedSvgDataUri: originalSvgDataUri,
      },
    };
  }

  const fullCode = `${extracted.prefix}${cand.tikzCode}${extracted.suffix}`;
  const hasDiff = fullCode.trim() !== rawTikz.trim();
  const previewUri = !hasDiff
    ? originalSvgDataUri
    : svgByFullCode.get(fullCode) || centralPngDataUri || originalSvgDataUri;
  const col = cand.collisionSummary || {};
  const finalTotal = Number(col.finalTotalCount ?? 0);
  const preExisting = Number(col.preExistingUnresolvedCount ?? finalTotal);
  const resolved = Number(col.resolvedCount ?? cand.counts?.totalMoved ?? 0);
  const newlyIntro = Number(col.newlyIntroducedCount ?? 0);
  const counts = cand.counts || {};
  const payload = buildSelectionPayloadFromCentralCandidate(
    cand,
    selectionContract,
    engineFingerprint,
    webEditorInputHash
  );

  const resolvedItems = (Array.isArray(cand.mappings) ? cand.mappings : []).map((m, idx) => ({
    key: `${cand.candidateId}-map-${idx}`,
    nodeLabel: m.label,
    description: `${m.targetDisplayKo || m.targetShortKo} 대응 · ${m.placementDisplayKo || "여백 배치"}`,
  }));
  if (Number(counts.axisLetterMoved ?? 0) > 0) {
    resolvedItems.push({
      key: `${cand.candidateId}-axis-letter`,
      nodeLabel: "축 문자 눈금",
      description: `축 문자 눈금 ${counts.axisLetterMoved}건 겹침 자동 정돈`,
    });
  }
  if (cand.axisApplied) {
    resolvedItems.push({
      key: `${cand.candidateId}-axis-fit`,
      nodeLabel: "좌표축 길이",
      description: "라벨 여백에 맞춰 좌표축 화살표 끝 길이 정돈",
    });
  }

  const unresolvedItems =
    cand.isIndependentPartialHold && preExisting > 0
      ? [
          {
            key: `${cand.candidateId}-held-fn-overlap`,
            nodeLabel: "고정된 함수·직선 라벨",
            nodeRole: "confirmed-partial-hold",
            autoMoveTarget: true,
            description:
              "함수·직선 라벨을 원본 위치에 고정했으므로 원본부터 있던 그래프 겹침은 그대로 남습니다 (추천 또는 대안 후보 선택 시 함께 해소됨)",
            reason: "함수 이름 원본 위치 고정 선택",
          },
        ]
      : [];

  return {
    actionMode,
    candidateId: cand.candidateId,
    ok: true,
    status: hasDiff ? "recommended" : "unchanged",
    reasonCode: cand.isIndependentPartialHold
      ? "CANDIDATE_PARTIAL_HOLD_READY"
      : cand.isSwapAlternative
      ? "CANDIDATE_SWAP_ALTERNATIVE_READY"
      : "CANDIDATE_RECOMMEND_PRIMARY_READY",
    message: cand.summaryKo || cand.titleKo,
    canApply: Boolean(hasDiff && cand.verified && cand.canConfirmAndApply && newlyIntro === 0),
    canAutoApply: Boolean(
      selectionContract?.selectionCapabilities?.canAutoApply && cand.isRecommendedPrimary
    ),
    canPreviewCandidates: true,
    canConfirmAndApply: Boolean(hasDiff && cand.verified && cand.canConfirmAndApply && newlyIntro === 0),
    requiresCentralConfirmOnApply: true,
    candidateSelectionPayload: payload,
    verified: Boolean(cand.verified),
    recommendedCode: hasDiff ? fullCode : rawTikz,
    movedCount: Number(counts.totalMoved ?? 0),
    fnMovedCount: Number(counts.fnMoved ?? 0),
    tickMovedCount: Number(counts.tickMoved ?? 0),
    originMovedCount: Number(counts.originMoved ?? 0),
    pointLabelMovedCount: Number(counts.pointLabelMoved ?? 0),
    axisLetterMovedCount: Number(counts.axisLetterMoved ?? 0),
    lineNameMovedCount: Number(counts.lineNameMoved ?? 0),
    heldCount: Number(counts.totalHeld ?? 0),
    axisOption: {
      requested: true,
      applied: Boolean(cand.axisApplied),
      editsCount: Number(cand.axisEditsCount ?? (cand.axisApplied ? 1 : 0)),
    },
    collisionDiagnostics: {
      measurementComplete: true,
      hasUnresolvedCollisions: finalTotal > 0 || preExisting > 0,
      allCollisionsResolved: finalTotal === 0 && newlyIntro === 0,
      counts: {
        resolved,
        newlyIntroduced: newlyIntro,
        preExistingUnresolved: preExisting,
        unmeasuredNodes: 0,
        finalTotal,
        origTrueInk: col.origTrueInkCount,
        finalTrueInk: col.finalTrueInkCount,
      },
      resolvedCollisions: resolvedItems,
      preExistingUnresolvedCollisions: unresolvedItems,
      newlyIntroducedCollisions: [],
      unmeasuredNodes: [],
    },
    preview: {
      originalSvgDataUri,
      recommendedSvgDataUri: previewUri,
    },
  };
}

export async function handleSmartLabelCentralPost(requestBody, deps) {
  const env = deps?.env ?? process.env;
  const fetchImpl = deps?.fetchImpl ?? globalThis.fetch;

  const session = await deps.getSession();
  const authCheck = verifyDeveloperSession(session, { env });
  if (!authCheck.allowed) {
    return {
      httpStatus: authCheck.httpStatus,
      body: {
        ok: false,
        status: "failed",
        reasonCode: authCheck.code,
        message: authCheck.error,
        canApply: false,
      },
    };
  }

  const serverFlag = isSmartLabelBetaServerEnabled({ env });
  if (!serverFlag.enabled) {
    return {
      httpStatus: 503,
      body: {
        ok: false,
        status: "failed",
        reasonCode: "BETA_DISABLED",
        message: serverFlag.reason,
        canApply: false,
      },
    };
  }

  if (!requestBody || typeof requestBody !== "object") {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        status: "failed",
        reasonCode: "INVALID_BODY",
        message: "유효하지 않은 요청 본문입니다.",
        canApply: false,
      },
    };
  }

  if (
    requestBody.force === true ||
    requestBody.bypassSafety === true ||
    requestBody.candidateSelection?.force === true ||
    requestBody.candidateSelection?.bypassSafety === true
  ) {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        status: "failed",
        reasonCode: "SAFETY_BYPASS_FORBIDDEN",
        message: "안전 검증이나 보류(Hold)를 임의 플래그로 강제 우회할 수 없습니다.",
        canApply: false,
      },
    };
  }

  const rawTikz = typeof requestBody.tikz === "string" ? requestBody.tikz : "";
  const clientInputHash = typeof requestBody.inputHash === "string" ? requestBody.inputHash : null;
  const payloadEditorHash =
    typeof requestBody.candidateSelection?.webEditorInputHash === "string"
      ? requestBody.candidateSelection.webEditorInputHash
      : null;
  const serverInputHash = computeInputHash(rawTikz);

  if (
    (clientInputHash && clientInputHash !== serverInputHash) ||
    (payloadEditorHash && payloadEditorHash !== serverInputHash)
  ) {
    return {
      httpStatus: 409,
      body: {
        ok: false,
        status: "failed",
        reasonCode: "INPUT_HASH_MISMATCH",
        message: "후보 확인 도중 에디터 코드가 변경되었습니다. 최신 코드로 다시 스마트 정리를 실행해 주세요.",
        canApply: false,
        inputHash: serverInputHash,
      },
    };
  }

  const inputKind = detectNonTikzInputKind(rawTikz);
  if (!inputKind.ok) {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        status: "failed",
        reasonCode: inputKind.code,
        message: inputKind.message,
        canApply: false,
        verified: false,
        originalCode: rawTikz,
        recommendedCode: rawTikz,
        inputHash: serverInputHash,
      },
    };
  }

  // standalone/preamble(\documentclass ... \begin{document} ... \end{document}) 및 circle 1:1 전처리 보존
  const extracted = extractTikzpictureBlock(rawTikz);
  if (!extracted.ok) {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        status: "failed",
        reasonCode: extracted.reasonCode,
        message: extracted.message,
        canApply: false,
        verified: false,
        originalCode: rawTikz,
        recommendedCode: rawTikz,
        inputHash: serverInputHash,
      },
    };
  }

  const centralCfg = resolveCentralFigureFactoryConfig(env);
  if (!centralCfg.configured || !centralCfg.baseUrl || !centralCfg.bearerToken) {
    return {
      httpStatus: 503,
      body: {
        ok: false,
        status: "failed",
        reasonCode: "CENTRAL_ENGINE_UNCONFIGURED",
        message:
          "중앙 Figure Factory 서버 연결 설정(KOSMART_CENTRAL_FIGURE_API_URL / KOSMART_CENTRAL_FIGURE_API_TOKEN)이 구성되지 않아 정제를 실행할 수 없습니다. 구버전 로컬 엔진으로 임의 대체하지 않고 원본 코드를 그대로 유지합니다.",
        canApply: false,
        verified: false,
        originalCode: rawTikz,
        recommendedCode: rawTikz,
        inputHash: serverInputHash,
        centralEngine: {
          used: false,
          connectionState:
            centralCfg.hasUrl && !centralCfg.urlValid ? "INVALID_ENDPOINT_SCHEME" : "UNCONFIGURED",
          bridgeVersion: WEB_CENTRAL_BRIDGE_VERSION,
          engineFingerprint: null,
        },
      },
    };
  }

  const rawIncomingSel =
    requestBody.candidateSelection &&
    typeof requestBody.candidateSelection === "object" &&
    !Array.isArray(requestBody.candidateSelection)
      ? requestBody.candidateSelection
      : null;
  let incomingCandidateSelection = null;
  if (rawIncomingSel) {
    const { webEditorInputHash: _omitWebHash, ...cleanCentralSel } = rawIncomingSel;
    incomingCandidateSelection = cleanCentralSel;
  }

  const reqNonce = crypto.randomBytes(4).toString("hex");
  const requestId = incomingCandidateSelection
    ? `websel-${Date.now()}-${reqNonce}`
    : `websl-${Date.now()}-${reqNonce}`;
  const rawFigureId =
    typeof requestBody.figureId === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(requestBody.figureId)
      ? requestBody.figureId
      : incomingCandidateSelection
      ? "WEB-CANDIDATE-CONFIRM"
      : "WEB-SMART-REFINE";
  const requestedHold = requestBody.labelPolicy === "hold-default";
  const effectiveLabelPolicy = requestedHold ? "hold-default" : "recommend-first";

  const centralPayload = {
    requestId,
    figureId: rawFigureId,
    sourceTikz: extracted.effectiveBody,
    styleProfileVersion: "inf-tikz-260806",
    processingMode: "auto-mode-a",
    labelPolicy: effectiveLabelPolicy,
    ...(incomingCandidateSelection ? { candidateSelection: incomingCandidateSelection } : {}),
  };

  const timeoutMs = deps?.timeoutMs ?? centralCfg.timeoutMs;
  let centralHttp;
  try {
    centralHttp = await postCentralProcessOnce({
      baseUrl: centralCfg.baseUrl,
      bearerToken: centralCfg.bearerToken,
      payload: centralPayload,
      timeoutMs,
      fetchImpl,
    });
    if (centralHttp.httpStatus === 429) {
      const retrySec = Number(centralHttp.retryAfterHeader || 1);
      const waitMs = Math.min(3000, Math.max(400, Number.isFinite(retrySec) ? retrySec * 1000 : 1000));
      await new Promise((r) => setTimeout(r, waitMs));
      centralHttp = await postCentralProcessOnce({
        baseUrl: centralCfg.baseUrl,
        bearerToken: centralCfg.bearerToken,
        payload: { ...centralPayload, requestId: `${requestId}-r1` },
        timeoutMs,
        fetchImpl,
      });
    }
  } catch (err) {
    const isTimeout = err?.name === "AbortError";
    return {
      httpStatus: isTimeout ? 504 : 502,
      body: {
        ok: false,
        status: "failed",
        reasonCode: isTimeout ? "CENTRAL_ENGINE_TIMEOUT" : "CENTRAL_ENGINE_UNREACHABLE",
        message: isTimeout
          ? "중앙 Figure Factory 서버 응답 제한 시간을 초과했습니다. 원본 코드는 안전하게 유지됩니다."
          : `중앙 Figure Factory 서버에 연결할 수 없습니다(${sanitizeBridgeErrorText(
              err?.message || "network-error"
            )}). 구 엔진 결과로 대체하지 않고 원본을 유지합니다.`,
        canApply: false,
        verified: false,
        originalCode: rawTikz,
        recommendedCode: rawTikz,
        inputHash: serverInputHash,
        centralEngine: {
          used: true,
          connectionState: isTimeout ? "TIMEOUT" : "UNREACHABLE",
          bridgeVersion: WEB_CENTRAL_BRIDGE_VERSION,
          engineFingerprint: null,
        },
      },
    };
  }

  if (!centralHttp.ok || !centralHttp.json) {
    const errCode =
      centralHttp.json?.error?.code || centralHttp.json?.code || `HTTP_${centralHttp.httpStatus}`;
    const errMsg = sanitizeBridgeErrorText(
      centralHttp.json?.error?.message ||
        centralHttp.json?.message ||
        centralHttp.rawTextPreview ||
        "중앙 Figure Factory 처리 실패"
    );
    const outStatus =
      centralHttp.httpStatus === 400
        ? 400
        : centralHttp.httpStatus === 409
        ? 409
        : centralHttp.httpStatus === 422
        ? 422
        : centralHttp.httpStatus === 401 || centralHttp.httpStatus === 403
        ? 502
        : centralHttp.httpStatus === 429
        ? 429
        : 502;
    return {
      httpStatus: outStatus,
      body: {
        ok: false,
        status: "failed",
        reasonCode: `CENTRAL_${errCode}`,
        message:
          centralHttp.httpStatus === 401 || centralHttp.httpStatus === 403
            ? "중앙 Figure Factory 서버 인증(토큰/권한)에 실패했습니다. 관리자에게 서버 환경변수 점검을 요청해 주세요."
            : centralHttp.httpStatus === 409 || centralHttp.httpStatus === 422
            ? errMsg
            : `중앙 Figure Factory 처리 오류(${errCode}): ${errMsg}`,
        canApply: false,
        verified: false,
        originalCode: rawTikz,
        recommendedCode: rawTikz,
        inputHash: serverInputHash,
        centralEngine: {
          used: true,
          connectionState:
            centralHttp.httpStatus === 401 || centralHttp.httpStatus === 403
              ? "AUTH_FAILED"
              : "UPSTREAM_ERROR",
          bridgeVersion: WEB_CENTRAL_BRIDGE_VERSION,
          httpStatus: centralHttp.httpStatus,
          errorCode: errCode,
          engineFingerprint: null,
        },
      },
    };
  }

  const centralRes = centralHttp.json;
  const confirmedRequestId = centralRes.requestId || requestId;
  const engineFingerprint = centralRes.engineFingerprint || null;
  const cleanedBody =
    centralRes.tikz?.cleanedTikz || centralRes.tikz?.standardizedTikz || extracted.effectiveBody;
  const candidateFullCode = `${extracted.prefix}${cleanedBody}${extracted.suffix}`;
  const centralStatus = String(centralRes.status || "UNCHANGED").toUpperCase();
  const recReport = centralRes.recommendationReport || null;
  const geoReport = centralRes.geometryAnnotationReport || null;
  const slSummary = centralRes.smartLabelSummary || null;
  const selectionContract = centralRes.selectionContract || null;
  const selectionOutcome = centralRes.selectionOutcome || null;
  const rawReviewReasons = Array.isArray(centralRes.reviewReasons) ? centralRes.reviewReasons : [];
  const hasGeometryStageReviews = rawReviewReasons.some((r) =>
    String(r?.stage || "").startsWith("geometry-") || String(r?.stage || "").startsWith("solids-")
  );

  const reviewReasons = rawReviewReasons.map((r) => {
    if (geoReport && r?.stage === "smart-label" && r?.code === "unsupported-figure-type") {
      if (geoReport.supported || hasGeometryStageReviews) {
        return {
          ...r,
          stage: "axis-stage-scope",
          code: "AXIS_STAGE_BYPASSED_FOR_PLANAR_GEOMETRY",
          message:
            "[검사 범위 구분] 좌표축 함수 그래프 전용 1단계 검사기는 건너뛰고, 중앙 기하 엔진(2단계)이 이 무축 도형을 직접 검사하여 아래 귀속·안전 보류 사유로 원본을 유지했습니다.",
        };
      }
      return {
        ...r,
        stage: "geometry-preserved-scope",
        code: "PRESERVED_NON_AXIS_GEOMETRY_SCOPE",
        message: `[검사 범위 구분] 좌표축 함수 그래프가 아니며 중앙 기하 보존 대상(${
          geoReport.reasonCode || "원본 유지"
        })에 해당하므로 자동 재배치 없이 원본 구조를 안전 보존합니다.`,
      };
    }
    return r;
  });

  const decisionCode =
    recReport?.decisionCode || geoReport?.decisionCode || geoReport?.reasonCode || centralStatus;

  // 명시적 후보 확인 요청(Mode 2)이 중앙 검증을 통과해 반환된 경우
  if (incomingCandidateSelection && selectionOutcome?.selectionApplied === true) {
    const hasConfirmedDiff = candidateFullCode.trim() !== rawTikz.trim();
    const slCountsConfirmed = slSummary?.counts || {};
    const finalColConfirmed = Number(slSummary?.collisionDiagnostics?.finalTotalCount ?? 0);
    return {
      httpStatus: 200,
      body: {
        ok: true,
        status: hasConfirmedDiff ? "recommended" : "unchanged",
        canApply: hasConfirmedDiff,
        canAutoApply: false,
        canPreviewCandidates: true,
        canConfirmAndApply: hasConfirmedDiff,
        centralConfirmationVerified: true,
        verified: true,
        reasonCode: decisionCode,
        message: recReport?.reasonKo || "선택한 후보 대응이 중앙 검증을 통과하여 적용 준비되었습니다.",
        algorithmVersion: centralRes.processingMode || "central-figure-factory",
        engineVersion: "v0.2.2-beta",
        inputHash: serverInputHash,
        originalCode: rawTikz,
        recommendedCode: hasConfirmedDiff ? candidateFullCode : rawTikz,
        movedCount: Number(slCountsConfirmed.totalMoved ?? 0),
        heldCount: Number(slCountsConfirmed.totalHeld ?? 0),
        fnMovedCount: Number(slCountsConfirmed.fnMoved ?? 0),
        tickMovedCount: Number(slCountsConfirmed.tickMoved ?? 0),
        originMovedCount: Number(slCountsConfirmed.originMoved ?? 0),
        pointLabelMovedCount: Number(slCountsConfirmed.pointLabelMoved ?? 0),
        axisLetterMovedCount: Number(slCountsConfirmed.axisLetterMoved ?? 0),
        lineNameMovedCount: Number(slCountsConfirmed.lineNameMoved ?? 0),
        selectionOutcome,
        centralEngine: {
          used: true,
          connectionState: "CONNECTED",
          bridgeVersion: WEB_CENTRAL_BRIDGE_VERSION,
          requestId: confirmedRequestId,
          engineFingerprint,
          centralStatus,
          decisionCode,
          cacheHit: Boolean(centralRes.cacheHit),
          adapterVersion: recReport?.adapterVersion || null,
          selectionCapabilities: selectionContract?.selectionCapabilities || null,
          selectionOutcome,
          pngSha256: centralRes.png?.sha256 || null,
          reviewReasons: reviewReasons.map((r) => ({
            stage: r.stage || "central",
            code: r.code || "REVIEW",
            message: sanitizeBridgeErrorText(r.message || r.code || ""),
          })),
        },
      },
    };
  }

  const isUnsupportedGeometry =
    geoReport && geoReport.supported === false && decisionCode === "PURE_GEOMETRY_EXISTING_POLICY_KEPT";
  const hasCodeDiff = candidateFullCode.trim() !== rawTikz.trim();
  const circleAdjustedClean =
    Boolean(extracted.circleAdjusted) && centralStatus === "UNCHANGED" && reviewReasons.length === 0;
  const geoPassedOrNonGeo = geoReport
    ? Boolean(geoReport.applied && geoReport.verification?.invariantsOk && geoReport.verification?.allPassed)
    : Boolean(slSummary?.secondPassVerified !== false);

  const isAutoVerifiedApplicable =
    hasCodeDiff &&
    !isUnsupportedGeometry &&
    (centralStatus === "APPLIED" ||
      circleAdjustedClean ||
      (centralStatus === "REVIEW" && geoPassedOrNonGeo && !String(decisionCode).startsWith("KEPT_HOLD")));

  const maMeta = recReport?.multiAbstract || slSummary?.multiAbstractPolicy || null;
  const lnMeta = recReport?.lineName || slSummary?.lineNamePolicy || null;
  const hasMultiCandidateContract = Boolean(
    selectionContract &&
      Array.isArray(selectionContract.candidates) &&
      (maMeta?.detected || lnMeta?.detected)
  );

  const krokiOpts = {
    krokiBaseUrl: deps?.krokiBaseUrl,
    timeoutMs: Math.min(timeoutMs, 12_000),
    fetchImpl,
  };
  const centralPngDataUri = centralRes.png?.base64Data
    ? `data:image/png;base64,${centralRes.png.base64Data}`
    : null;

  // 다중 함수/직선 후보가 존재하는 경우 원본 + 각 후보의 벡터 SVG 미리보기를 병렬 렌더링
  const codesToRenderSet = new Set([rawTikz]);
  if (hasMultiCandidateContract) {
    for (const c of selectionContract.candidates) {
      if (typeof c?.tikzCode === "string" && c.tikzCode) {
        codesToRenderSet.add(`${extracted.prefix}${c.tikzCode}${extracted.suffix}`);
      }
    }
  } else if (isAutoVerifiedApplicable && candidateFullCode !== rawTikz) {
    codesToRenderSet.add(candidateFullCode);
  }

  const codesToRender = [...codesToRenderSet];
  const svgRenderResults = await Promise.all(
    codesToRender.map((code) => renderTikzViaKroki(code, krokiOpts))
  );
  const svgByFullCode = new Map();
  for (let i = 0; i < codesToRender.length; i++) {
    const r = svgRenderResults[i];
    if (r?.ok && r.svg) {
      svgByFullCode.set(codesToRender[i], svgToDataUri(r.svg));
    }
  }

  const originalSvgDataUri = svgByFullCode.get(rawTikz) || centralPngDataUri;

  // 다중 추상 함수(Type 2/3) 및 다중 직선 이름(D3-2/D3-3) 모달 옵션 복원
  let multiAbstractOption = undefined;
  let lineNameOption = undefined;

  if (hasMultiCandidateContract) {
    const cands = selectionContract.candidates || [];
    const findCand = (maAct, lnAct) =>
      cands.find(
        (c) =>
          (c.multiAbstractAction || "hold") === maAct &&
          (c.lineNameAction || "hold") === lnAct
      ) || null;

    const unavailableList = Array.isArray(selectionContract.unavailableModes)
      ? selectionContract.unavailableModes
      : [];

    const buildNestedLnOption = (maAct) => {
      if (!lnMeta?.detected) return undefined;
      const lnCandHold = findCand(maAct, "hold");
      const lnCandRec = findCand(maAct, "recommend");
      const lnCandSwap = findCand(maAct, "swap");
      const canRecLn = Boolean(lnCandRec);
      const canSwapLn = Boolean(lnCandSwap);
      const unavailRecLn =
        unavailableList.find((u) => u.role === "multi-line-name" && u.mode === "recommend")?.reasonKo ||
        null;
      const unavailSwapLn =
        unavailableList.find((u) => u.role === "multi-line-name" && u.mode === "swap")?.reasonKo ||
        null;
      const safetyTier = lnMeta.safetyTier || (canRecLn || canSwapLn ? "D3-2" : "D3-3");
      const defaultSelectedLn = canRecLn ? "recommend" : "hold";

      return {
        enabled: true,
        requested: true,
        detected: true,
        safetyTier,
        d3SubType: safetyTier === "D3-3" ? "D3-3" : "D3-2",
        supportedPair: Boolean(canRecLn || canSwapLn),
        requiresUserApproval: true,
        requestedAction: defaultSelectedLn,
        selectedAction: defaultSelectedLn,
        defaultAction: defaultSelectedLn,
        canRecommend: canRecLn,
        canSwap: canSwapLn,
        rawDistMarginPt: lnMeta.rawDistMarginPt ?? null,
        contradictions: [],
        holdReason: safetyTier === "D3-3" ? lnMeta.reasonKo || lnMeta.summaryReason || unavailRecLn : null,
        summaryReason:
          lnMeta.reasonKo ||
          lnMeta.summaryReason ||
          (canRecLn
            ? "직선 이름(l, m) 1:1 대응 추천 배치가 준비되었습니다. 미리보기에서 확인 후 적용하세요."
            : "직선 이름 자동 배치가 안전 보류되어 원본 위치를 유지합니다."),
        unavailableRecommendReasonKo: unavailRecLn,
        unavailableSwapReasonKo: unavailSwapLn,
        correspondenceRows: adaptCorrespondenceRowsForModal(
          lnMeta.correspondenceRows || [],
          "line-name"
        ),
        variants: {
          hold: buildVariantFromCentralCandidate({
            actionMode: "hold",
            cand: lnCandHold,
            rawTikz,
            extracted,
            originalSvgDataUri,
            svgByFullCode,
            centralPngDataUri,
            selectionContract,
            engineFingerprint,
            webEditorInputHash: serverInputHash,
            holdReviewReasons: reviewReasons,
          }),
          recommend: canRecLn
            ? buildVariantFromCentralCandidate({
                actionMode: "recommend",
                cand: lnCandRec,
                rawTikz,
                extracted,
                originalSvgDataUri,
                svgByFullCode,
                centralPngDataUri,
                selectionContract,
                engineFingerprint,
                webEditorInputHash: serverInputHash,
                holdReviewReasons: reviewReasons,
              })
            : null,
          swap: canSwapLn
            ? buildVariantFromCentralCandidate({
                actionMode: "swap",
                cand: lnCandSwap,
                rawTikz,
                extracted,
                originalSvgDataUri,
                svgByFullCode,
                centralPngDataUri,
                selectionContract,
                engineFingerprint,
                webEditorInputHash: serverInputHash,
                holdReviewReasons: reviewReasons,
              })
            : null,
        },
      };
    };

    if (maMeta?.detected) {
      const defaultLnForMa = lnMeta?.detected && findCand("recommend", "recommend") ? "recommend" : "hold";
      const maCandHold = findCand("hold", "hold");
      const maCandRec = findCand("recommend", defaultLnForMa) || findCand("recommend", "hold");
      const maCandSwap = findCand("swap", defaultLnForMa) || findCand("swap", "hold");
      const canRecMa = Boolean(maCandRec);
      const canSwapMa = Boolean(maCandSwap);
      const classCode =
        maMeta.classificationCode || (canRecMa || canSwapMa ? "type2-user-confirm-required" : "type3-hold-only");
      const unavailRecMa =
        unavailableList.find((u) => u.role === "multi-abstract-function" && u.mode === "recommend")
          ?.reasonKo || null;
      const unavailSwapMa =
        unavailableList.find((u) => u.role === "multi-abstract-function" && u.mode === "swap")
          ?.reasonKo || null;
      const defaultSelectedMa = canRecMa ? "recommend" : "hold";

      const vHold = buildVariantFromCentralCandidate({
        actionMode: "hold",
        cand: maCandHold,
        rawTikz,
        extracted,
        originalSvgDataUri,
        svgByFullCode,
        centralPngDataUri,
        selectionContract,
        engineFingerprint,
        webEditorInputHash: serverInputHash,
        holdReviewReasons: reviewReasons,
      });
      const vRec = canRecMa
        ? buildVariantFromCentralCandidate({
            actionMode: "recommend",
            cand: maCandRec,
            rawTikz,
            extracted,
            originalSvgDataUri,
            svgByFullCode,
            centralPngDataUri,
            selectionContract,
            engineFingerprint,
            webEditorInputHash: serverInputHash,
            holdReviewReasons: reviewReasons,
          })
        : null;
      const vSwap = canSwapMa
        ? buildVariantFromCentralCandidate({
            actionMode: "swap",
            cand: maCandSwap,
            rawTikz,
            extracted,
            originalSvgDataUri,
            svgByFullCode,
            centralPngDataUri,
            selectionContract,
            engineFingerprint,
            webEditorInputHash: serverInputHash,
            holdReviewReasons: reviewReasons,
          })
        : null;

      if (lnMeta?.detected) {
        if (vHold) vHold.lineNameOption = buildNestedLnOption("hold");
        if (vRec) vRec.lineNameOption = buildNestedLnOption("recommend");
        if (vSwap) vSwap.lineNameOption = buildNestedLnOption("swap");
      }

      multiAbstractOption = {
        detected: true,
        supportedPair: Boolean(canRecMa || canSwapMa),
        classificationType:
          classCode === "type3-hold-only"
            ? "유형 3: 자동 대응 안전 보류 (함수 라벨 고정)"
            : "유형 2: 함수 이름 1:1 대응 후보 확인",
        classificationCode: classCode,
        mathematicallyProven: false,
        requiresUserApproval: !Boolean(selectionContract.selectionCapabilities?.canAutoApply),
        requestedAction: defaultSelectedMa,
        selectedAction: defaultSelectedMa,
        defaultAction: defaultSelectedMa,
        canRecommend: canRecMa,
        canSwap: canSwapMa,
        rawDistMarginPt: maMeta.rawDistMarginPt ?? null,
        moderateMarginCaution: Boolean(maMeta.moderateMarginCaution),
        signals: Array.isArray(maMeta.signals) ? maMeta.signals : [],
        holdReason: classCode === "type3-hold-only" ? maMeta.reasonKo || maMeta.summaryReason || unavailRecMa : null,
        summaryReason:
          canRecMa
            ? "추천 1:1 대응 배치를 우선 미리보기로 표시했습니다. 그림과 아래 대응 설명을 확인하거나 대안 배치로 비교한 뒤 적용해 주세요 (적용 전까지 에디터 원본은 유지됩니다)."
            : maMeta.reasonKo ||
              maMeta.summaryReason ||
              unavailRecMa ||
              "곡선 간 간격이 매우 좁거나 근거가 부족하여 함수 이름 위치를 원본 그대로 보존합니다.",
        unavailableRecommendReasonKo: unavailRecMa,
        unavailableSwapReasonKo: unavailSwapMa,
        correspondenceRows: adaptCorrespondenceRowsForModal(
          maMeta.correspondenceRows || [],
          "multi-abstract"
        ),
        variants: {
          hold: vHold,
          recommend: vRec,
          swap: vSwap,
        },
      };
    }

    if (lnMeta?.detected) {
      lineNameOption = buildNestedLnOption(
        multiAbstractOption?.selectedAction || "hold"
      );
    }
  }

  // 최초 표시 기준 변형 선택 (추천 후보가 있으면 추천 미리보기 우선, 없으면 자동 적용/원본 유지)
  const initialVariant =
    (multiAbstractOption?.selectedAction === "recommend" && multiAbstractOption.variants?.recommend) ||
    (lineNameOption?.selectedAction === "recommend" && lineNameOption.variants?.recommend) ||
    (multiAbstractOption?.variants?.hold && multiAbstractOption.variants.hold.canApply
      ? multiAbstractOption.variants.hold
      : null);

  const effectiveCanApply = initialVariant
    ? Boolean(initialVariant.canApply)
    : isAutoVerifiedApplicable;
  const effectiveRecommendedCode = initialVariant
    ? initialVariant.recommendedCode
    : isAutoVerifiedApplicable
    ? candidateFullCode
    : rawTikz;
  const recommendedSvgDataUri = initialVariant
    ? initialVariant.preview.recommendedSvgDataUri
    : effectiveRecommendedCode === rawTikz
    ? originalSvgDataUri
    : svgByFullCode.get(effectiveRecommendedCode) || centralPngDataUri || originalSvgDataUri;

  const geoFixCount = Number(geoReport?.appliedFixesCount ?? 0);
  const slCounts = slSummary?.counts || {};
  const totalMovedCount = initialVariant
    ? initialVariant.movedCount
    : isAutoVerifiedApplicable
    ? Math.max(1, geoFixCount || Number(slCounts.totalMoved ?? 0))
    : 0;

  const uiStatus = effectiveCanApply
    ? "recommended"
    : isUnsupportedGeometry
    ? "unsupported"
    : "unchanged";

  let summaryMessage = "";
  if (initialVariant) {
    summaryMessage = initialVariant.message;
  } else if (isAutoVerifiedApplicable) {
    if (geoReport?.applied) {
      const leaderCnt = Number(geoReport?.verification?.leaderCount ?? 0);
      summaryMessage = `중앙 Figure Factory 기하 정제 완료 (${geoFixCount}건 보정${
        leaderCnt > 0 ? `, 3차 Bézier 곡선 지시선 ${leaderCnt}건` : ""
      })`;
    } else {
      summaryMessage =
        recReport?.reasonKo ||
        slSummary?.message ||
        `중앙 Figure Factory 스마트 정제 완료 (${totalMovedCount}건 정돈)`;
    }
  } else if (isUnsupportedGeometry) {
    summaryMessage = `중앙 Figure Factory 보존 대상 도형(${geoReport.reasonCode}): 원본 기하를 그대로 유지합니다.`;
  } else if (reviewReasons.length > 0) {
    summaryMessage =
      recReport?.reasonKo ||
      `중앙 Figure Factory 보류/검수 유지: ${reviewReasons.map((r) => r.message || r.code).join(" / ")}`;
  } else {
    summaryMessage =
      recReport?.reasonKo ||
      "중앙 Figure Factory 검증 완료: 이미 표준 규격과 무충돌 배치를 만족하여 원본을 유지합니다.";
  }

  const finalCollisionCount = initialVariant
    ? Number(initialVariant.collisionDiagnostics?.counts?.finalTotal ?? 0)
    : Number(
        geoReport?.verification?.finalCollisionCount ??
          slSummary?.collisionDiagnostics?.finalTotalCount ??
          0
      );

  const selectionCapabilities = selectionContract?.selectionCapabilities || {
    canAutoApply: Boolean(isAutoVerifiedApplicable),
    canPreviewCandidates: Boolean(initialVariant),
    canConfirmAndApply: Boolean(initialVariant?.canConfirmAndApply),
  };

  const responseBody = {
    ok: true,
    status: uiStatus,
    canApply: effectiveCanApply,
    canAutoApply: Boolean(selectionCapabilities.canAutoApply),
    canPreviewCandidates: Boolean(selectionCapabilities.canPreviewCandidates),
    canConfirmAndApply: Boolean(selectionCapabilities.canConfirmAndApply),
    requiresCentralConfirmOnApply: Boolean(initialVariant?.requiresCentralConfirmOnApply),
    candidateSelectionPayload: initialVariant?.candidateSelectionPayload || null,
    verified: initialVariant
      ? Boolean(initialVariant.verified)
      : isAutoVerifiedApplicable || (reviewReasons.length === 0 && centralStatus === "UNCHANGED"),
    reasonCode: decisionCode,
    message: summaryMessage,
    algorithmVersion: geoReport?.engineVersion || centralRes.processingMode || "central-figure-factory",
    engineVersion: "v0.2.2-beta",
    inputHash: serverInputHash,
    originalCode: rawTikz,
    recommendedCode: effectiveRecommendedCode,
    movedCount: totalMovedCount,
    heldCount: initialVariant
      ? initialVariant.heldCount
      : Number(slCounts.totalHeld ?? (isAutoVerifiedApplicable ? 0 : reviewReasons.length)),
    fnMovedCount: initialVariant
      ? initialVariant.fnMovedCount
      : geoReport?.applied
      ? geoFixCount
      : isAutoVerifiedApplicable
      ? Number(slCounts.fnMoved ?? totalMovedCount)
      : 0,
    tickMovedCount: initialVariant
      ? initialVariant.tickMovedCount
      : isAutoVerifiedApplicable
      ? Number(slCounts.tickMoved ?? 0)
      : 0,
    originMovedCount: initialVariant
      ? initialVariant.originMovedCount
      : isAutoVerifiedApplicable
      ? Number(slCounts.originMoved ?? 0)
      : 0,
    pointLabelMovedCount: initialVariant
      ? initialVariant.pointLabelMovedCount
      : isAutoVerifiedApplicable
      ? Number(slCounts.pointLabelMoved ?? 0)
      : 0,
    axisLetterMovedCount: initialVariant
      ? initialVariant.axisLetterMovedCount
      : isAutoVerifiedApplicable
      ? Number(slCounts.axisLetterMoved ?? 0)
      : 0,
    lineNameMovedCount: initialVariant
      ? initialVariant.lineNameMovedCount
      : isAutoVerifiedApplicable
      ? Number(slCounts.lineNameMoved ?? 0)
      : 0,
    ...(initialVariant?.axisOption ? { axisOption: initialVariant.axisOption } : {}),
    ...(multiAbstractOption ? { multiAbstractOption } : {}),
    ...(lineNameOption ? { lineNameOption } : {}),
    applyAxisRequested: Boolean(requestBody.applyAxis ?? true),
    applySafeShrinkRequested: Boolean(requestBody.applySafeShrink === true),
    applyDomainExtensionRequested: Boolean(requestBody.applyDomainExtension === true),
    enablePointLabelOverlapFixRequested: Boolean(requestBody.enablePointLabelOverlapFix ?? true),
    enableAxisLetterOverlapFixRequested: Boolean(requestBody.enableAxisLetterOverlapFix ?? true),
    enableLineNameOverlapFixRequested: Boolean(requestBody.enableLineNameOverlapFix ?? true),
    unit3BEnabled: true,
    unit3BServerEnabled: true,
    preview: {
      originalSvgDataUri,
      recommendedSvgDataUri,
    },
    collisionDiagnostics: initialVariant
      ? initialVariant.collisionDiagnostics
      : {
          measurementComplete: true,
          hasUnresolvedCollisions: !isAutoVerifiedApplicable && reviewReasons.length > 0,
          allCollisionsResolved: isAutoVerifiedApplicable && finalCollisionCount === 0,
          counts: {
            resolved: isAutoVerifiedApplicable ? totalMovedCount : 0,
            newlyIntroduced: 0,
            preExistingUnresolved: !isAutoVerifiedApplicable ? reviewReasons.length : finalCollisionCount,
            unmeasuredNodes: 0,
            finalTotal: finalCollisionCount,
          },
          resolvedCollisions: isAutoVerifiedApplicable
            ? (Array.isArray(geoReport?.appliedFixes) ? geoReport.appliedFixes : [])
                .slice(0, 20)
                .map((fx, idx) => ({
                  key: `central-fix-${idx}`,
                  nodeLabel: String(
                    typeof fx === "string"
                      ? `보정 #${idx + 1}`
                      : fx?.ruleId || fx?.kind || fx?.target || `보정 #${idx + 1}`
                  ),
                  description: String(
                    typeof fx === "string"
                      ? fx
                      : fx?.description ||
                          fx?.detail ||
                          fx?.reason ||
                          fx?.ruleId ||
                          "중앙 기하·라벨 정제 적용"
                  ),
                }))
            : [],
          preExistingUnresolvedCollisions: !isAutoVerifiedApplicable
            ? reviewReasons.map((r, idx) => ({
                key: `${r.code || "review"}-${idx}`,
                nodeLabel: String(r.code || r.stage || "검수보류"),
                nodeRole: String(r.stage || "geometry"),
                autoMoveTarget: false,
                description: sanitizeBridgeErrorText(r.message || r.code || "검수 필요"),
                reason: "의미 귀속 또는 안전 조건 미확정 — 원본 보존 (자동 적용 차단)",
              }))
            : [],
          newlyIntroducedCollisions: [],
          unmeasuredNodes: [],
        },
    centralEngine: {
      used: true,
      connectionState: "CONNECTED",
      bridgeVersion: WEB_CENTRAL_BRIDGE_VERSION,
      requestId: confirmedRequestId,
      engineFingerprint,
      centralStatus,
      decisionCode,
      cacheHit: Boolean(centralRes.cacheHit),
      geometryEngineVersion: geoReport?.engineVersion || null,
      adapterVersion: recReport?.adapterVersion || null,
      figureDomain:
        geoReport?.figureDomain ||
        (slSummary?.figureType?.type === "coordinateFunction" ? "coordinate_function" : null),
      selectionCapabilities,
      appliedFixesCount: geoFixCount,
      appliedFixes: geoReport?.appliedFixes || [],
      leaderCount: Number(geoReport?.verification?.leaderCount ?? 0),
      leaderDiagnostics: geoReport?.leaderDiagnostics || geoReport?.verification?.leaderDiagnostics || [],
      reviewReasons: reviewReasons.map((r) => ({
        stage: r.stage || "central",
        code: r.code || "REVIEW",
        message: sanitizeBridgeErrorText(r.message || r.code || ""),
      })),
      qualityGates: centralRes.qualityGates || geoReport?.qualityGates || null,
      printDimensionsMm: geoReport?.verification
        ? {
            skeletonWidthMm: geoReport.verification.skeletonWidthMm ?? null,
            totalFigureWidthMm:
              geoReport.verification.totalFigureWidthMm ??
              geoReport.verification.estPrintWidthMm ??
              null,
            maxColumnWidthMm: geoReport.verification.maxColumnWidthMm ?? null,
          }
        : null,
      pngSha256: centralRes.png?.sha256 || null,
    },
  };

  return {
    httpStatus: 200,
    body: responseBody,
  };
}
