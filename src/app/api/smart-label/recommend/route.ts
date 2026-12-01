import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import {
  handleSmartLabelCentralGet,
  handleSmartLabelCentralPost,
} from "@/lib/smart-label-beta/central-figure-factory-bridge";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

export async function GET() {
  const result = await handleSmartLabelCentralGet({
    getSession: () => auth(),
    env: process.env,
  });

  return NextResponse.json(result.body, {
    status: result.httpStatus,
    headers: NO_STORE_HEADERS,
  });
}

export async function POST(request: NextRequest) {
  let parsedBody: any = null;
  try {
    parsedBody = await request.json();
  } catch {
    return NextResponse.json(
      {
        ok: false,
        status: "failed",
        reasonCode: "INVALID_JSON",
        message: "JSON 요청 본문을 파싱할 수 없습니다.",
        canApply: false,
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const result = await handleSmartLabelCentralPost(parsedBody, {
    getSession: () => auth(),
    env: process.env,
  });

  return NextResponse.json(result.body, {
    status: result.httpStatus,
    headers: NO_STORE_HEADERS,
  });
}
