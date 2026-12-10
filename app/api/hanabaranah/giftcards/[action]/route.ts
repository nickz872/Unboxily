import { NextRequest, NextResponse } from "next/server";
import {
  callHanabaranahTest, hanabaranahActions, hanabaranahIsHosted, hanabaranahTestTarget, type HanabaranahAction,
} from "../../../../lib/hanabaranah-test";

const headers = { "Cache-Control": "no-store" };

export async function POST(req: NextRequest, { params }: { params: Promise<{ action: string }> }) {
  const { action } = await params;
  if (!hanabaranahActions.includes(action as HanabaranahAction)) {
    return NextResponse.json({ error: "Not found" }, { status: 404, headers });
  }
  if (hanabaranahIsHosted() && process.env.VERCEL_ENV !== "preview") {
    return NextResponse.json({ error: "Not found" }, { status: 404, headers });
  }

  const target = hanabaranahTestTarget();
  if (!target) return NextResponse.json({ error: "Test gift-card backend is unavailable" }, { status: 503, headers });

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "A JSON object is required" }, { status: 400, headers });
  }
  const merchantKey = action === "redeem" ? req.headers.get("x-merchant-key") : null;
  // Onboarding and checkout identify the signed-in Supabase user by their access token.
  const authorization = action.startsWith("join-") || action === "checkout" ? req.headers.get("authorization") : null;

  try {
    const response = await callHanabaranahTest(target, action as HanabaranahAction, body, merchantKey, authorization);
    const result = await response.json();
    return NextResponse.json(result, { status: response.status, headers });
  } catch {
    return NextResponse.json({ error: "Test gift-card backend could not complete the request" }, { status: 502, headers });
  }
}
