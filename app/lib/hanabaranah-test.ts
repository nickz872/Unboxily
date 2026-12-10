export function hanabaranahIsHosted() {
  return process.env.VERCEL === "1" || !!process.env.VERCEL_ENV;
}

export function hanabaranahTestTarget() {
  const raw = process.env.HANABARANAH_TEST_FUNCTION_URL;
  const target = raw && URL.canParse(raw) ? new URL(raw) : null;
  const local = target?.protocol === "http:" && target.hostname === "127.0.0.1" && !hanabaranahIsHosted();
  if (!target || (!local && target.protocol !== "https:") || target.username || target.password
    || target.search || target.hash || !/^\/functions\/v1\/giftcards\/?$/.test(target.pathname)) return null;
  return target;
}

export async function callHanabaranahTest(
  target: URL, action: "view" | "redeem", body: object, merchantKey?: string | null,
) {
  const endpoint = new URL(target);
  endpoint.pathname = endpoint.pathname.replace(/\/$/, "") + "/" + action;
  return fetch(endpoint, {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    headers: { "Content-Type": "application/json", ...(merchantKey ? { "x-merchant-key": merchantKey } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
}
