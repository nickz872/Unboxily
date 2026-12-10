import { giftIdPattern } from "../../../../lib/gifts";
import { NextRequest, NextResponse } from "next/server";
import { giftToken, giftTokenHash } from "../../../../lib/gift-links";
import { applicationOrigin, authenticatedUser, databaseConfig, giftLinkSecret, paymentMode } from "../../../../lib/server";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id.toLowerCase();
  if (!giftIdPattern.test(id)) {
    return NextResponse.json({ error: "Gift not found." }, { status: 404 });
  }

  const secret = giftLinkSecret();
  const live = paymentMode();
  const db = databaseConfig();
  const base = applicationOrigin();
  if (!secret || live === null || !db || !base) {
    return NextResponse.json({ error: "Gift publishing is not configured." }, { status: 503 });
  }

  try {
    const ownerId = await authenticatedUser(req.headers.get("authorization"));
    if (!ownerId) return NextResponse.json({ error: "Sign in again." }, { status: 401 });

    const token = giftToken(id, secret);
    const result = await fetch(`${db.url}/rest/v1/rpc/publish_paid_gift`, {
      method: "POST",
      headers: db.headers,
      body: JSON.stringify({ p_gift: id, p_owner: ownerId, p_hash: giftTokenHash(token), p_livemode: live }),
    });
    if (!result.ok) throw new Error("Gift publishing failed");

    switch (await result.json()) {
      case "missing":
        return NextResponse.json({ error: "Gift not found." }, { status: 404 });
      case "unpaid":
        return NextResponse.json({ error: "Payment must be confirmed before publishing." }, { status: 409 });
      case "revoked":
        return NextResponse.json({ error: "This gift link has been revoked." }, { status: 409 });
      case "published":
        return NextResponse.json({ url: new URL(`/gift/${token}`, base).href }, {
          headers: { "Cache-Control": "no-store" },
        });
      default:
        throw new Error("Gift link is unavailable");
    }
  } catch {
    return NextResponse.json({ error: "Could not get the gift link. Please try again later." }, { status: 503 });
  }
}
