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

export const WEB_CENTRAL_BRIDGE_VERSION = "1.0.3-central-figure-factory-bridge";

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
      if (parsed.protocol === "https:" || parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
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
    return { ok: false, code: "input-too-large", message: "TikZ 입력 크기가 허용 한도(64KB)를 초과했습니다." };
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

  const rawTikz = typeof requestBody.tikz === "string" ? requestBody.tikz : "";
  const clientInputHash = typeof requestBody.inputHash === "string" ? requestBody.inputHash : null;
  const serverInputHash = computeInputHash(rawTikz);

  if (clientInputHash && clientInputHash !== serverInputHash) {
    return {
      httpStatus: 409,
      body: {
        ok: false,
        status: "failed",
        reasonCode: "INPUT_HASH_MISMATCH",
        message: "전송 도중 에디터 코드가 변경되었습니다. 다시 시도해 주세요.",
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
    // 중앙 연결 실패/미설정을 성공이나 최신 중앙 결과로 절대 위장하지 않음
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
          connectionState: centralCfg.hasUrl && !centralCfg.urlValid ? "INVALID_ENDPOINT_SCHEME" : "UNCONFIGURED",
          bridgeVersion: WEB_CENTRAL_BRIDGE_VERSION,
          engineFingerprint: null,
        },
      },
    };
  }

  const reqNonce = crypto.randomBytes(4).toString("hex");
  const requestId = `websl-${Date.now()}-${reqNonce}`;
  const rawFigureId =
    typeof requestBody.figureId === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(requestBody.figureId)
      ? requestBody.figureId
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
    // 중앙 서버가 일시 혼잡(429) 반환 시 기존 처리량 제어를 존중하여 1회 짧은 대기 후 재시도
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
          : `중앙 Figure Factory 서버에 연결할 수 없습니다(${sanitizeBridgeErrorText(err?.message || "network-error")}). 구 엔진 결과로 대체하지 않고 원본을 유지합니다.`,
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
    const errCode = centralHttp.json?.error?.code || centralHttp.json?.code || `HTTP_${centralHttp.httpStatus}`;
    const errMsg = sanitizeBridgeErrorText(
      centralHttp.json?.error?.message ||
        centralHttp.json?.message ||
        centralHttp.rawTextPreview ||
        "중앙 Figure Factory 처리 실패"
    );
    const outStatus =
      centralHttp.httpStatus === 400 || centralHttp.httpStatus === 422
        ? 400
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
  const engineFingerprint = centralRes.engineFingerprint || null;
  const cleanedBody =
    centralRes.tikz?.cleanedTikz || centralRes.tikz?.standardizedTikz || extracted.effectiveBody;
  const candidateFullCode = `${extracted.prefix}${cleanedBody}${extracted.suffix}`;
  const centralStatus = String(centralRes.status || "UNCHANGED").toUpperCase();
  const recReport = centralRes.recommendationReport || null;
  const geoReport = centralRes.geometryAnnotationReport || null;
  const slSummary = centralRes.smartLabelSummary || null;
  const rawReviewReasons = Array.isArray(centralRes.reviewReasons) ? centralRes.reviewReasons : [];
  const hasGeometryStageReviews = rawReviewReasons.some((r) =>
    String(r?.stage || "").startsWith("geometry-")
  );
  // 1단계(좌표축 함수 그래프 검사기) 안내와 2단계(중앙 평면기하 엔진) 보류 사유가 섞여 오해되지 않도록 검사기 출처·적용 범위를 구분한다(단, 보류 건수를 0으로 줄여 허위 PASS를 만들지 않음).
  const reviewReasons = rawReviewReasons.map((r) => {
    if (geoReport && r?.stage === "smart-label" && r?.code === "unsupported-figure-type") {
      if (geoReport.supported || hasGeometryStageReviews) {
        return {
          ...r,
          stage: "axis-stage-scope",
          code: "AXIS_STAGE_BYPASSED_FOR_PLANAR_GEOMETRY",
          message:
            "[검사 범위 구분] 좌표축 함수 그래프 전용 1단계 검사기는 건너뛰고, 중앙 평면기하 엔진(2단계)이 이 무축 도형을 직접 검사하여 아래 귀속·안전 보류 사유로 원본을 유지했습니다.",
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
  const decisionCode = recReport?.decisionCode || geoReport?.decisionCode || geoReport?.reasonCode || centralStatus;

  const isUnsupportedGeometry =
    geoReport && geoReport.supported === false && decisionCode === "PURE_GEOMETRY_EXISTING_POLICY_KEPT";
  const hasCodeDiff = candidateFullCode.trim() !== rawTikz.trim();
  const circleAdjustedClean =
    Boolean(extracted.circleAdjusted) && centralStatus === "UNCHANGED" && reviewReasons.length === 0;
  const geoPassedOrNonGeo = geoReport
    ? Boolean(geoReport.applied && geoReport.verification?.invariantsOk && geoReport.verification?.allPassed)
    : Boolean(slSummary?.secondPassVerified !== false);

  // 보류(HOLD) 또는 기하 안전 검증 미통과 시에는 무리하게 적용하지 않고 원본 보존 + 보류 사유 노출
  const isVerifiedApplicable =
    hasCodeDiff &&
    !isUnsupportedGeometry &&
    (centralStatus === "APPLIED" ||
      circleAdjustedClean ||
      (centralStatus === "REVIEW" && geoPassedOrNonGeo && !String(decisionCode).startsWith("KEPT_HOLD")));

  const effectiveRecommendedCode = isVerifiedApplicable ? candidateFullCode : rawTikz;

  // 웹 비교 모달용 좌/우 벡터 SVG 미리보기 생성 (추천 결과 미리보기 실패 시 중앙 4x PNG 폴백)
  const krokiOpts = {
    krokiBaseUrl: deps?.krokiBaseUrl,
    timeoutMs: Math.min(timeoutMs, 12_000),
    fetchImpl,
  };
  const [origSvgRes, recSvgRes] = await Promise.all([
    renderTikzViaKroki(rawTikz, krokiOpts),
    effectiveRecommendedCode === rawTikz
      ? Promise.resolve(null)
      : renderTikzViaKroki(effectiveRecommendedCode, krokiOpts),
  ]);

  const centralPngDataUri = centralRes.png?.base64Data
    ? `data:image/png;base64,${centralRes.png.base64Data}`
    : null;
  const originalSvgDataUri = origSvgRes?.ok && origSvgRes.svg ? svgToDataUri(origSvgRes.svg) : centralPngDataUri;
  const recommendedSvgDataUri =
    effectiveRecommendedCode === rawTikz
      ? originalSvgDataUri
      : recSvgRes?.ok && recSvgRes.svg
      ? svgToDataUri(recSvgRes.svg)
      : centralPngDataUri;

  const geoFixCount = Number(geoReport?.appliedFixesCount ?? 0);
  const slCounts = slSummary?.counts || {};
  const totalMovedCount = isVerifiedApplicable
    ? Math.max(1, geoFixCount || Number(slCounts.totalMoved ?? 0))
    : 0;

  const uiStatus = isVerifiedApplicable
    ? "recommended"
    : isUnsupportedGeometry
    ? "unsupported"
    : "unchanged";

  let summaryMessage = "";
  if (isVerifiedApplicable) {
    if (geoReport?.applied) {
      const leaderCnt = Number(geoReport?.verification?.leaderCount ?? 0);
      summaryMessage = `중앙 Figure Factory 평면 기하 정제 완료 (${geoFixCount}건 보정${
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

  const finalCollisionCount = Number(
    geoReport?.verification?.finalCollisionCount ??
      slSummary?.collisionDiagnostics?.finalTotalCount ??
      0
  );

  const responseBody = {
    ok: true,
    status: uiStatus,
    canApply: isVerifiedApplicable,
    verified: isVerifiedApplicable || (reviewReasons.length === 0 && centralStatus === "UNCHANGED"),
    reasonCode: decisionCode,
    message: summaryMessage,
    algorithmVersion: geoReport?.engineVersion || centralRes.processingMode || "central-figure-factory",
    engineVersion: "v0.2.2-beta",
    inputHash: serverInputHash,
    originalCode: rawTikz,
    recommendedCode: effectiveRecommendedCode,
    movedCount: totalMovedCount,
    heldCount: Number(slCounts.totalHeld ?? (isVerifiedApplicable ? 0 : reviewReasons.length)),
    fnMovedCount: geoReport?.applied ? geoFixCount : Number(slCounts.fnMoved ?? totalMovedCount),
    tickMovedCount: Number(slCounts.tickMoved ?? 0),
    originMovedCount: Number(slCounts.originMoved ?? 0),
    pointLabelMovedCount: Number(slCounts.pointLabelMoved ?? 0),
    axisLetterMovedCount: Number(slCounts.axisLetterMoved ?? 0),
    lineNameMovedCount: Number(slCounts.lineNameMoved ?? 0),
    applyAxisRequested: Boolean(requestBody.applyAxis === true),
    applySafeShrinkRequested: Boolean(requestBody.applySafeShrink === true),
    applyDomainExtensionRequested: Boolean(requestBody.applyDomainExtension === true),
    enablePointLabelOverlapFixRequested: Boolean(requestBody.enablePointLabelOverlapFix === true),
    enableAxisLetterOverlapFixRequested: Boolean(requestBody.enableAxisLetterOverlapFix === true),
    enableLineNameOverlapFixRequested: Boolean(requestBody.enableLineNameOverlapFix === true),
    unit3BEnabled: true,
    unit3BServerEnabled: true,
    preview: {
      originalSvgDataUri,
      recommendedSvgDataUri,
    },
    collisionDiagnostics: {
      measurementComplete: true,
      hasUnresolvedCollisions: !isVerifiedApplicable && reviewReasons.length > 0,
      allCollisionsResolved: isVerifiedApplicable && finalCollisionCount === 0,
      counts: {
        resolved: isVerifiedApplicable ? totalMovedCount : 0,
        newlyIntroduced: 0,
        preExistingUnresolved: !isVerifiedApplicable ? reviewReasons.length : finalCollisionCount,
        unmeasuredNodes: 0,
        finalTotal: finalCollisionCount,
      },
      resolvedCollisions: isVerifiedApplicable
        ? (Array.isArray(geoReport?.appliedFixes) ? geoReport.appliedFixes : []).slice(0, 20).map((fx, idx) => ({
            key: `central-fix-${idx}`,
            nodeLabel: String(
              typeof fx === "string"
                ? `보정 #${idx + 1}`
                : fx?.ruleId || fx?.kind || fx?.target || `보정 #${idx + 1}`
            ),
            description: String(
              typeof fx === "string"
                ? fx
                : fx?.description || fx?.detail || fx?.reason || fx?.ruleId || "중앙 기하·라벨 정제 적용"
            ),
          }))
        : [],
      preExistingUnresolvedCollisions: !isVerifiedApplicable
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
      engineFingerprint,
      centralStatus,
      decisionCode,
      cacheHit: Boolean(centralRes.cacheHit),
      geometryEngineVersion: geoReport?.engineVersion || null,
      adapterVersion: recReport?.adapterVersion || null,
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
            totalFigureWidthMm: geoReport.verification.totalFigureWidthMm ?? geoReport.verification.estPrintWidthMm ?? null,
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
