"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { FeedbackSettings } from "../../feedback-settings";
import { playFeedback } from "../../lib/haptics";
import styles from "./demo.module.css";

type DemoCard = {
  balanceCents: number;
  initialCents: number;
  merchants: { id: string; name: string }[];
  receipts: { id: number; merchant: string; amount_cents: number; balance_after: number }[];
};

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const dollars = (cents: number) => money.format(cents / 100);
const endpoint = "/api/hanabaranah/demo";

export function GiftCardDemo() {
  const [card, setCard] = useState<DemoCard>();
  const [merchantId, setMerchantId] = useState("");
  const [amount, setAmount] = useState("5.00");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const active = useRef(false);
  const pending = useRef<{ merchantId: string; amountCents: number; requestId: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(endpoint, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error();
        const initial: DemoCard = await response.json();
        setCard(initial);
        setMerchantId(initial.merchants[0].id);
      } catch {
        if (!controller.signal.aborted) setError("The test card could not be loaded. Refresh to try again.");
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  async function redeem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current || !card) return;
    setError("");
    setNotice("");

    const typed = amount.trim();
    if (!/^\d{1,4}(?:\.\d{1,2})?$/.test(typed)) {
      playFeedback("error");
      setError("Enter a dollar amount such as 5.00.");
      return;
    }
    const [whole, fraction = ""] = typed.split(".");
    const amountCents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
    const retry = pending.current?.merchantId === merchantId && pending.current.amountCents === amountCents;
    if (amountCents < 1 || (amountCents > card.balanceCents && !retry)) {
      playFeedback("error");
      setError("Enter an amount between $0.01 and the remaining balance.");
      return;
    }
    if (!retry) pending.current = { merchantId, amountCents, requestId: crypto.randomUUID() };

    active.current = true;
    setBusy(true);
    playFeedback("tap");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(pending.current),
      });
      if (!response.ok) {
        if (response.status < 500) {
          pending.current = null;
          const refreshed = await fetch(endpoint, { cache: "no-store" });
          if (refreshed.ok) setCard(await refreshed.json());
          playFeedback("error");
          setError("That redemption was declined. Check the current balance and amount.");
          return;
        }
        throw new Error();
      }
      setCard(await response.json());
      pending.current = null;
      playFeedback("success");
      setNotice(`${dollars(amountCents)} redeemed at ${card.merchants.find(shop => shop.id === merchantId)?.name}.`);
    } catch {
      playFeedback("error");
      setError("Redemption could not be confirmed. Try again with the same merchant and amount.");
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  return (
    <main className={styles.shell}>
      <header>
        <p className={styles.brand}>Hanabaranah Cards</p>
        <h1>Try a gift card</h1>
        <p>Spend one test balance across two sample shops. No money moves.</p>
      </header>
      {card ? <>
        <section className={styles.balance} aria-labelledby="balance">
          <h2 id="balance">Available balance</h2>
          <strong>{dollars(card.balanceCents)}</strong>
          <progress aria-label="Remaining balance" value={card.balanceCents} max={card.initialCents} />
          <span>{dollars(card.initialCents)} starting balance</span>
        </section>
        <form className={styles.panel} onSubmit={redeem} noValidate>
          <h2>Redeem at a shop</h2>
          <label htmlFor="shop">Merchant</label>
          <select id="shop" value={merchantId} onChange={event => setMerchantId(event.target.value)} disabled={busy}>
            {card.merchants.map(shop => <option key={shop.id} value={shop.id}>{shop.name}</option>)}
          </select>
          <label htmlFor="amount">Amount in USD</label>
          <input id="amount" inputMode="decimal" value={amount} onChange={event => setAmount(event.target.value)} disabled={busy} />
          <button type="submit" disabled={busy || (card.balanceCents === 0 && !pending.current)}>
            {busy ? "Redeeming…" : "Redeem test balance"}
          </button>
        </form>
      </> : !error && <p role="status">Loading the test card…</p>}
      {error && <p className={styles.error} role="alert">{error}</p>}
      {notice && <p className={styles.notice} role="status">{notice}</p>}
      {card && (
        <section className={styles.panel} aria-labelledby="receipts">
          <h2 id="receipts">Recent receipts</h2>
          {card.receipts.length ? <ul className={styles.receipts}>
            {card.receipts.map(receipt => <li key={receipt.id}>
              <div><strong>{receipt.merchant}</strong><span>{dollars(receipt.balance_after)} left after redemption</span></div>
              <strong>−{dollars(receipt.amount_cents)}</strong>
            </li>)}
          </ul> : <p>Your receipts will appear here after you redeem.</p>}
        </section>
      )}
      <FeedbackSettings />
    </main>
  );
}
