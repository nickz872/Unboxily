import { NextRequest, NextResponse } from "next/server";

const cookieName = "unboxily-refresh";
const cookiePath = "/api/auth/session";
const authErrors = new Set(["invalid_credentials", "email_not_confirmed", "weak_password", "over_email_send_rate_limit"]);

export async function POST(req: NextRequest) {
  const respond = (body: unknown, status = 200) => NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

  const protocol = process.env.VERCEL === "1" ? "https:" : req.nextUrl.protocol;
  if (req.headers.get("origin") !== `${protocol}//${req.headers.get("host")}`) {
    return respond({ error_code: "invalid_origin" }, 403);
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const apiKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !apiKey) return respond({ error_code: "unavailable" }, 503);
  const providerHeaders = { apikey: apiKey, "Content-Type": "application/json" };

  const body = await req.json().catch(() => null);
  const action = body?.action;
  const cookie = {
    name: cookieName,
    httpOnly: true,
    sameSite: "lax" as const,
    secure: protocol === "https:",
    path: cookiePath,
  };
  const clearSession = () => {
    const response = respond({ session: null });
    response.cookies.set({ ...cookie, value: "", maxAge: 0 });
    return response;
  };

  async function auth(path: string, payload?: object, accessToken?: string) {
    return fetch(`${url}/auth/v1/${path}`, {
      method: "POST",
      cache: "no-store",
      headers: {
        ...providerHeaders,
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
  }

  try {
    if (action === "sign-out") {
      // The authorization header holds only the current browser session's access token.
      const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
      if (token) {
        const result = await auth("logout?scope=local", undefined, token);
        if (!result.ok && ![401, 403].includes(result.status)) return respond({ error_code: "unavailable" }, 503);
      }
      return clearSession();
    }

    let upstream: Response;
    if (action === "refresh") {
      const refreshToken = req.cookies.get(cookieName)?.value;
      if (!refreshToken) return respond({ session: null });
      upstream = await auth("token?grant_type=refresh_token", { refresh_token: refreshToken });
      if ([400, 401, 403].includes(upstream.status)) return clearSession();
    } else if (action === "sign-in" || action === "register") {
      if (typeof body.email !== "string" || typeof body.password !== "string") {
        return respond({ error_code: "invalid_credentials" }, 400);
      }
      upstream = await auth(action === "register" ? "signup" : "token?grant_type=password", {
        email: body.email,
        password: body.password,
      });
    } else {
      return respond({ error_code: "invalid_action" }, 400);
    }

    const data = await upstream.json();
    if (!upstream.ok) {
      return respond({ error_code: authErrors.has(data.error_code) ? data.error_code : "unavailable" }, upstream.status);
    }
    if (!data.access_token && action === "register") return respond({ session: null });
    if (typeof data.access_token !== "string" || typeof data.refresh_token !== "string" || typeof data.user?.id !== "string") {
      return respond({ error_code: "unavailable" }, 503);
    }
    const expiresAt = typeof data.expires_at === "number" ? data.expires_at : Math.floor(Date.now() / 1000) + data.expires_in;
    if (!Number.isFinite(expiresAt)) return respond({ error_code: "unavailable" }, 503);
    const response = respond({
      session: { access_token: data.access_token, expires_at: expiresAt, user: { id: data.user.id } },
    });
    response.cookies.set({ ...cookie, value: data.refresh_token });
    return response;
  } catch {
    return respond({ error_code: "unavailable" }, 503);
  }
}
