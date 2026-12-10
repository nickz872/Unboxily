import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { FeedbackSettings } from "../../feedback-settings";
import GiftStage from "../../gift-stage";
import { giftColors, type Gift } from "../../lib/gifts";
import { giftTokenHash, giftTokenPattern } from "../../lib/gift-links";
import { databaseConfig, paymentMode } from "../../lib/server";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "A gift for you | Unboxily",
  description: "Open your gift from Unboxily.",
  robots: { index: false, follow: false, noarchive: true },
  referrer: "no-referrer",
};

export default async function RecipientGift({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const db = databaseConfig();
  const live = paymentMode();
  if (!giftTokenPattern.test(token) || !db || live === null) notFound();

  const result = await fetch(`${db.url}/rest/v1/rpc/read_paid_gift`, {
    method: "POST",
    headers: db.headers,
    body: JSON.stringify({ p_hash: giftTokenHash(token), p_livemode: live }),
    cache: "no-store",
  });
  if (!result.ok) throw new Error("Could not load gift.");
  const [gift]: Gift[] = await result.json();
  if (!gift) notFound();

  return (
    <main className="recipient">
      <a className="brand" href="/">unboxily<span>✦</span></a>
      <section className="panel recipient-gift" aria-label="Your gift" style={giftColors(gift)}>
        <GiftStage gift={gift} />
        <FeedbackSettings />
      </section>
    </main>
  );
}
