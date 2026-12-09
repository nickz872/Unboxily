"use client";

import { useEffect, useState, type FormEvent } from "react";
import { giftIdPattern, type Gift } from "./lib/gifts";

type Session = { access_token: string; expires_at?: number; user: { id: string } };
type SavedGift = Gift & {
  id: string;
  created_at: string;
  orders: { status: "pending" | "paid" | "refunded" | "failed" | "disputed" } | null;
  gift_links: { revoked_at: string | null } | null;
};
type Recovery = { email?: string; accessToken?: string };
type CheckoutReturn = { state: "returned" | "cancelled"; giftId: string | null };

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
const recoveryEnabled = process.env.NEXT_PUBLIC_PASSWORD_RECOVERY_ENABLED === "true";
const legacySessionKey = "unboxily-session";
const fields = "id,created_at,recipient,sender,message,occasion,box_color,ribbon_color,backdrop_color";
const giftsQuery = `/rest/v1/gifts?select=${fields},orders(status),gift_links(revoked_at)`;
const pageSize = 30;

function giftStatus(gift: SavedGift) {
  switch (gift.orders?.status) {
    case "pending": return "Awaiting payment";
    case "failed": return "Payment failed";
    case "refunded": return "Refunded";
    case "disputed": return "Payment disputed";
    case "paid": return gift.gift_links?.revoked_at ? "Link revoked" : gift.gift_links ? "Link active" : "Paid · ready to share";
    default: return "Draft";
  }
}

async function request(path: string, body?: unknown, token?: string, method = body === undefined ? "GET" : "POST") {
  if (!url || !key) throw new Error("Service configuration unavailable.");
  const response = await fetch(url + path, {
    method,
    cache: "no-store",
    headers: {
      apikey: key,
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(path.startsWith("/rest/") ? { Prefer: "return=representation" } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 401 && token) throw new Error("Your session has expired. Sign out and sign in again.");
  if (!response.ok && path.startsWith("/auth/")) await authError(response);
  if (response.status === 409 && (method === "PATCH" || method === "DELETE")) {
    throw new Error("This gift changed. Refresh My Gifts and try again.");
  }
  if (!response.ok) throw new Error("Request unsuccessful. Check your details and try again.");
  return response.json();
}

async function authError(response: Response): Promise<never> {
  const error = await response.json().catch(() => null);
  if (error?.error_code === "invalid_credentials") throw new Error("That email and password don’t match.");
  if (error?.error_code === "email_not_confirmed") {
    throw new Error("Confirm your email using the link in your inbox, then sign in.");
  }
  if (error?.error_code === "otp_expired" || error?.error_code === "invalid_otp") {
    throw new Error("That code is invalid or expired. Request a new code.");
  }
  if (error?.error_code === "weak_password") throw new Error("Choose a stronger password.");
  if (response.status === 429) throw new Error("Too many attempts. Wait a moment and try again.");
  throw new Error("Account service is unavailable. Please try again.");
}

async function browserSession(body: { action: string; email?: string; password?: string }, token?: string): Promise<Session | null> {
  const response = await fetch("/api/auth/session", {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) return authError(response);
  const { session } = await response.json();
  return session;
}

let refreshInFlight: Promise<Session | null> | undefined;
function refreshBrowserSession() {
  refreshInFlight ??= browserSession({ action: "refresh" }).finally(() => { refreshInFlight = undefined; });
  return refreshInFlight;
}

function readLegacySession(): Session | null {
  try {
    const session: Session | null = JSON.parse(sessionStorage.getItem(legacySessionKey) ?? "null");
    return session?.access_token && session.user?.id
      && (!session.expires_at || session.expires_at > Date.now() / 1000) ? session : null;
  } catch {
    return null;
  }
}

function clearLegacySession() {
  try {
    sessionStorage.removeItem(legacySessionKey);
  } catch {
    // Session storage can be unavailable in private browsers.
  }
}

async function loadGifts(session: Session, returningGift?: string | null, after?: SavedGift | null) {
  const filters = new URLSearchParams({ order: "created_at.desc,id.desc", limit: String(pageSize + 1) });
  if (after) {
    filters.set("or", `(created_at.lt.${after.created_at},and(created_at.eq.${after.created_at},id.lt.${after.id}))`);
  }
  const rows: SavedGift[] = await request(`${giftsQuery}&${filters}`, undefined, session.access_token);
  const gifts = rows.slice(0, pageSize);
  const next = rows.length > pageSize ? gifts[pageSize - 1] : null;

  if (!returningGift || gifts.some((gift) => gift.id === returningGift)) return { gifts, next };
  const filter = new URLSearchParams({ id: `eq.${returningGift}` });
  const [returned]: SavedGift[] = await request(`${giftsQuery}&${filter}`, undefined, session.access_token);
  return { gifts: returned ? [returned, ...gifts] : gifts, next };
}
async function giftAction(path: string, session: Session, body?: object) {
  const response = await fetch(path, {
    method: "POST",
    headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok || typeof data.url !== "string") {
    throw new Error(data.error || "Request unsuccessful. Please try again.");
  }
  return data.url as string;
}

export default function Account({ gift, draftId, onEdit, onCloseDraft, livePayments, checkoutAvailable }: {
  gift: Gift;
  draftId?: string;
  onEdit: (id: string, gift: Gift) => void;
  onCloseDraft: () => void;
  livePayments: boolean;
  checkoutAvailable: boolean;
}) {
  const [session, setSession] = useState<Session | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [recovery, setRecovery] = useState<Recovery | null>(null);
  const [saved, setSaved] = useState<SavedGift[]>([]);
  const [nextPage, setNextPage] = useState<SavedGift | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [links, setLinks] = useState<Record<string, string>>({});
  const [checkoutReturn, setCheckoutReturn] = useState<CheckoutReturn | null>(null);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const state = query.get("checkout");
    const id = query.get("gift");
    const giftId = id && giftIdPattern.test(id) ? id : null;
    if (state === "returned" || state === "cancelled") {
      setCheckoutReturn({ state, giftId });
    }

    let active = true;
    async function restore() {
      try {
        const restored = await refreshBrowserSession();
        if (restored) clearLegacySession();
        const current = restored ?? readLegacySession();
        if (!current || !active) return;
        setSession(current);
        const page = await loadGifts(current, giftId);
        if (active) {
          setSaved(page.gifts);
          setNextPage(page.next);
        }
      } catch {
        if (active) setNotice("Could not restore your saved gifts. Please sign in or refresh your list.");
      } finally {
        if (active) setReady(true);
      }
    }
    void restore();
    return () => { active = false; };
  }, []);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setNotice("");
    try {
      await action();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Request failed.");
    } finally {
      setBusy(false);
    }
  }

  function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !ready) return;

    const form = event.currentTarget;
    const fields = new FormData(form);
    const button = (event.nativeEvent as SubmitEvent).submitter;
    const signup = button instanceof HTMLButtonElement && button.value === "register";
    const email = String(fields.get("email")).trim();
    const password = String(fields.get("password"));
    if (signup && password.length < 8) {
      setNotice("Use at least 8 characters to register.");
      return;
    }

    return run(async () => {
      const current = await browserSession({ action: signup ? "register" : "sign-in", email, password });
      if (!current) {
        const passwordField = form.elements.namedItem("password");
        if (passwordField instanceof HTMLInputElement) passwordField.value = "";
        setNotice("If you just created an account, check your email for a confirmation link. If you already confirmed this email, use Sign in with your original password.");
        return;
      }
      form.reset();
      clearLegacySession();
      setSession(current);
      const page = await loadGifts(current, checkoutReturn?.giftId);
      setSaved(page.gifts);
      setNextPage(page.next);
      setNotice("Signed in.");
    });
  }

  function recoverPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !ready || !recovery) return;
    const fields = new FormData(event.currentTarget);

    return run(async () => {
      if (!recovery.email) {
        const email = String(fields.get("email")).trim();
        await request("/auth/v1/recover", { email });
        setRecovery({ email });
        setNotice("If an account exists for that email, look for a password reset code.");
        return;
      }
      const password = String(fields.get("password"));
      if (password !== fields.get("confirmPassword")) throw new Error("The passwords don’t match.");

      let accessToken = recovery.accessToken;
      if (!accessToken) {
        const data = await request("/auth/v1/verify", {
          email: recovery.email,
          token: String(fields.get("code")).trim(),
          type: "recovery",
        });
        if (typeof data.access_token !== "string") throw new Error("Could not verify the reset code.");
        accessToken = data.access_token;
        setRecovery({ ...recovery, accessToken });
      }

      await request("/auth/v1/user", { password }, accessToken, "PUT");
      setRecovery(null);
      setNotice("Password updated. Sign in with your new password.");
    });
  }

  function runForSession(session: Session, action: (current: Session) => Promise<void>) {
    if (busy || !ready) return;
    return run(async () => {
      if (!session.expires_at || session.expires_at > Date.now() / 1000 + 30) return action(session);
      const current = await refreshBrowserSession();
      if (!current || current.user.id !== session.user.id) {
        clearAccount();
        throw new Error("Your session changed. Sign in again.");
      }
      setSession(current);
      return action(current);
    });
  }

  function save(session: Session) {
    if (busy || !ready) return;
    return runForSession(session, async (current) => {
      const design = {
        recipient: gift.recipient.trim() || "Someone special",
        sender: gift.sender.trim() || "Anonymous",
        message: gift.message,
        occasion: gift.occasion,
        box_color: gift.box_color,
        ribbon_color: gift.ribbon_color,
        backdrop_color: gift.backdrop_color,
      };

      if (draftId) {
        const [row] = await request(
          `/rest/v1/gifts?id=eq.${draftId}&select=${fields}`, design, current.access_token, "PATCH",
        );
        if (!row) throw new Error("This draft is no longer available.");
        setSaved((previous) => previous.map((item) => item.id === draftId ? { ...item, ...row } : item));
        onCloseDraft();
        setNotice("Draft updated.");
        document.getElementById("my-gifts")?.focus();
      } else {
        const [row] = await request(`/rest/v1/gifts?select=${fields}`, {
          ...design, owner_id: current.user.id,
        }, current.access_token);
        setSaved((previous) => [{ ...row, orders: null, gift_links: null }, ...previous]);
        setNotice("Gift saved privately.");
      }
    });
  }

  function refresh(session: Session) {
    return runForSession(session, async (current) => {
      const page = await loadGifts(current, checkoutReturn?.giftId);
      setSaved(page.gifts);
      setNextPage(page.next);
      setLinks((previous) => Object.fromEntries(page.gifts
        .filter((item) => item.orders?.status === "paid" && item.gift_links && !item.gift_links.revoked_at && previous[item.id])
        .map((item) => [item.id, previous[item.id]])));
      setNotice("Saved gifts refreshed.");
    });
  }

  function loadMore(session: Session) {
    return runForSession(session, async (current) => {
      const page = await loadGifts(current, null, nextPage);
      setSaved((previous) => [...previous, ...page.gifts.filter((item) => !previous.some(({ id }) => id === item.id))]);
      setNextPage(page.next);
    });
  }

  function checkout(session: Session, giftId: string) {
    return runForSession(session, async (current) => {
      const checkoutUrl = await giftAction("/api/checkout", current, { giftId });
      window.location.assign(checkoutUrl);
    });
  }

  function publish(session: Session, id: string) {
    return runForSession(session, async (current) => {
      const link = await giftAction(`/api/gifts/${id}/publish`, current);
      setLinks((previous) => ({ ...previous, [id]: link }));
      setSaved((previous) => previous.map((item) => item.id === id ? { ...item, gift_links: { revoked_at: null } } : item));
      setNotice("Your gift link is ready to share.");
    });
  }

  function revoke(session: Session, id: string) {
    return runForSession(session, async (current) => {
      const [link] = await request(
        `/rest/v1/gift_links?gift_id=eq.${id}&select=revoked_at`,
        { revoked_at: new Date().toISOString() }, current.access_token, "PATCH",
      );
      if (!link?.revoked_at) throw new Error("This gift link is no longer available.");
      setSaved((previous) => previous.map((item) => item.id === id ? { ...item, gift_links: link } : item));
      setLinks((previous) => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== id)));
      setConfirmRevoke(null);
      setNotice("Gift link revoked.");
    });
  }

  function deleteDraft(session: Session, id: string) {
    return runForSession(session, async (current) => {
      const [deleted] = await request(
        `/rest/v1/gifts?id=eq.${id}&select=id`, undefined, current.access_token, "DELETE",
      );
      if (!deleted) throw new Error("This draft could not be deleted. Refresh My Gifts and try again.");
      setSaved((previous) => previous.filter((item) => item.id !== id));
      setConfirmDelete(null);
      setNotice("Draft deleted.");
      document.getElementById("my-gifts")?.focus();
    });
  }

  async function copyLink(id: string, link: string) {
    try {
      await navigator.clipboard.writeText(link);
      setNotice("Gift link copied.");
    } catch {
      const input = document.getElementById(`gift-link-${id}`);
      if (input instanceof HTMLInputElement) {
        input.focus();
        input.select();
      }
      setNotice("Select and copy the gift link.");
    }
  }

  async function shareLink(item: SavedGift, link: string) {
    if (typeof navigator.share !== "function") {
      await copyLink(item.id, link);
      return;
    }
    try {
      await navigator.share({ title: "A gift for you", url: link });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) await copyLink(item.id, link);
    }
  }

  function clearAccount() {
    clearLegacySession();
    setSession(null);
    setSaved([]);
    setNextPage(null);
    setLinks({});
    setConfirmRevoke(null);
    setConfirmDelete(null);
    onCloseDraft();
  }

  function signOut(current: Session) {
    return runForSession(current, async (session) => {
      await browserSession({ action: "sign-out" }, session.access_token);
      clearAccount();
      setNotice("Signed out.");
    });
  }

  const returnedStatus = saved.find((item) => item.id === checkoutReturn?.giftId)?.orders?.status;
  const disabled = busy || !ready;

  return (
    <section id="my-gifts" className="panel editor gift-dashboard" aria-label="Account and private gifts" tabIndex={-1}>
      <div className="dashboard-header">
        <div>
          <h2>{session ? "My Gifts" : recovery ? "Reset your password" : "Save your creation"}</h2>
          {!session && !recovery && <p>Sign in to save, edit, and share your gifts.</p>}
        </div>
        {session && <button className="textbutton" disabled={disabled} onClick={() => signOut(session)}>Sign out</button>}
      </div>
      {checkoutReturn?.state === "cancelled" && <p>Checkout was closed. You can resume from your saved gifts.</p>}
      {checkoutReturn?.state === "returned" && (
        <p role="status">
          {!session ? "Sign in to check your payment and get your gift link."
            : returnedStatus === "paid" ? "Payment confirmed. Get your gift link below."
            : returnedStatus === "failed" ? "Stripe couldn’t complete the payment. You can try again."
            : returnedStatus === "refunded" ? "This payment was refunded."
            : returnedStatus === "disputed" ? "This payment is disputed."
            : "Waiting for Stripe to confirm payment. Refresh your gifts to check the status."}
        </p>
      )}
      {session ? (
        <>
          <form id="save-draft" onSubmit={(event) => { event.preventDefault(); void save(session); }}>
            <div className="account-actions">
              <button disabled={disabled} type="submit">{draftId ? "Save changes" : "Save new gift"}</button>
              <button disabled={disabled} type="button" onClick={() => refresh(session)}>Refresh gifts</button>
            </div>
          </form>
          {draftId && <small>Save or cancel your edit before starting checkout.</small>}
          {saved.length > 0 ? (
            <ul className="saved-gifts" aria-label="Saved gifts">
              {saved.map((item) => {
                const link = links[item.id];
                const paid = item.orders?.status === "paid";
                const revoked = !!item.gift_links?.revoked_at;
                const payable = !item.orders || item.orders.status === "pending" || item.orders.status === "failed";
                return (
                  <li key={item.id} className="saved-gift">
                    <div className="saved-gift-heading">
                      <strong>For {item.recipient}</strong>
                      <span className="gift-status">{giftStatus(item)}</span>
                    </div>
                    <div className="saved-gift-actions">
                      {!item.orders && <button disabled={disabled || !!draftId} onClick={() => onEdit(item.id, item)}>
                        {draftId === item.id ? "Editing draft" : "Edit draft"}
                      </button>}
                      {!item.orders && confirmDelete !== item.id && (
                        <button disabled={disabled || !!draftId} onClick={() => setConfirmDelete(item.id)}>Delete draft</button>
                      )}
                      {paid && !revoked && !link && (
                        <button disabled={disabled} onClick={() => publish(session, item.id)}>Get gift link</button>
                      )}
                      {checkoutAvailable && payable && (
                        <button disabled={disabled || !!draftId} onClick={() => checkout(session, item.id)}>
                          {item.orders?.status === "pending" ? "Resume checkout" : livePayments ? "Checkout · $4.99 USD" : "Test checkout · $4.99"}
                        </button>
                      )}
                      {item.gift_links && !revoked && confirmRevoke !== item.id && (
                        <button disabled={disabled} onClick={() => setConfirmRevoke(item.id)}>Revoke link</button>
                      )}
                    </div>
                    {link && paid && !revoked && (
                      <>
                        <label>Gift link<input id={`gift-link-${item.id}`} readOnly value={link} onFocus={(event) => event.target.select()} /></label>
                        <div className="saved-gift-actions">
                          <button disabled={disabled} onClick={() => run(() => shareLink(item, link))}>Share gift</button>
                          <button disabled={disabled} onClick={() => run(() => copyLink(item.id, link))}>Copy link</button>
                        </div>
                      </>
                    )}
                    {confirmDelete === item.id && !item.orders && (
                      <div className="revoke-confirmation">
                        <p>Delete this draft permanently?</p>
                        <div className="saved-gift-actions">
                          <button disabled={disabled} onClick={() => deleteDraft(session, item.id)}>Delete permanently</button>
                          <button disabled={disabled} onClick={() => setConfirmDelete(null)}>Keep draft</button>
                        </div>
                      </div>
                    )}
                    {confirmRevoke === item.id && !revoked && (
                      <div className="revoke-confirmation">
                        <p>People with this link will lose access to the gift.</p>
                        <div className="saved-gift-actions">
                          <button disabled={disabled} onClick={() => revoke(session, item.id)}>Revoke gift link</button>
                          <button disabled={disabled} onClick={() => setConfirmRevoke(null)}>Keep link</button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : <p className="gifts-empty">Your saved gifts will appear here.</p>}
          {nextPage && <button className="textbutton" disabled={disabled} onClick={() => loadMore(session)}>Load more gifts</button>}
        </>
      ) : recovery ? (
        <form method="post" onSubmit={recoverPassword}>
          {recovery.email ? (
            <>
              {!recovery.accessToken && <label>Reset code<input name="code" inputMode="numeric" autoComplete="one-time-code" required /></label>}
              <label>New password<input type="password" name="password" autoComplete="new-password" minLength={8} required /></label>
              <label>Confirm new password<input type="password" name="confirmPassword" autoComplete="new-password" minLength={8} required /></label>
            </>
          ) : <label>Email<input type="email" name="email" autoComplete="username" required /></label>}
          <div className="account-actions">
            <button type="submit" disabled={disabled}>{recovery.email ? "Update password" : "Email me a reset code"}</button>
            {recovery.email && <button type="button" disabled={disabled} onClick={() => { setRecovery({}); setNotice(""); }}>Request a new code</button>}
            <button type="button" disabled={disabled} onClick={() => { setRecovery(null); setNotice(""); }}>Back to sign in</button>
          </div>
        </form>
      ) : (
        <form method="post" onSubmit={authenticate}>
          <label>Email<input type="email" name="email" autoComplete="username" required /></label>
          <label>Password<input type="password" name="password" autoComplete="current-password" required /></label>
          <div className="account-actions">
            <button type="submit" value="sign-in" disabled={disabled}>Sign in</button>
            <button type="submit" value="register" disabled={disabled}>Register</button>
            {recoveryEnabled && <button type="button" disabled={disabled} onClick={() => { setRecovery({}); setNotice(""); }}>Forgot password?</button>}
          </div>
        </form>
      )}
      <p role="status">{notice}</p>
      {session && !checkoutAvailable && <small>Checkout is currently unavailable.</small>}
      {session && checkoutAvailable && !livePayments && <small>Use Stripe test payment details in sandbox checkout.</small>}
    </section>
  );
}
