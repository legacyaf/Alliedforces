// Supabase Edge Function: "steam-link"  (Settings -> Verify JWT: OFF, see below)
//
// Links a website account to a Steam account the player has proved they own,
// using Steam's official OpenID 2.0 sign-in (https://steamcommunity.com/openid).
// The AF LeaderBoard game servers pay AFTokens to the website account whose
// profiles.steam_id matches the player, so this ID must not be typed in by hand.
//
//   POST /steam-link/start   (Authorization: Bearer <the user's Supabase token>)
//        -> { url }  the Steam sign-in page to send the browser to
//   GET  /steam-link/return  Steam sends the browser back here; the function
//        checks the answer with Steam, saves the Steam ID, and sends the
//        browser to the website: <SITE_URL>?steam=<result>#account
//
// "Verify JWT" must be OFF because Steam's redirect carries no Supabase token.
// /start checks the user's token itself; /return trusts only a one-time code
// that /start stored for that user, plus Steam's own confirmation.
//
// Setup (in this order):
//   1. Run supabase/migrations/20261215_steam_link.sql.
//   2. Deploy this function as "steam-link", Verify JWT OFF.
//   3. Optional secret SITE_URL (default below). Must be the exact page address.

import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const SITE_URL = Deno.env.get("SITE_URL") || "https://legacyaf.github.io/Alliedforces/";
const SITE_ORIGIN = new URL(SITE_URL).origin;
const ALLOWED_ORIGINS = new Set([SITE_ORIGIN]);

const STEAM_LOGIN = "https://steamcommunity.com/openid/login";
const CLAIMED_ID = /^https:\/\/steamcommunity\.com\/openid\/id\/(7656119\d{10})$/;
const NONCE = /^[A-Za-z0-9_-]{32,64}$/;

function cors(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  return ALLOWED_ORIGINS.has(origin)
    ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Vary": "Origin",
      }
    : { "Vary": "Origin" };
}

const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), "content-type": "application/json" } });

// Back to the website with a short result word the site turns into a message.
const backToSite = (result: string) =>
  new Response(null, {
    status: 303,
    headers: { Location: `${SITE_URL}?steam=${encodeURIComponent(result)}#account`, "Cache-Control": "no-store" },
  });

// The address Steam must send the browser back to. Built from the public
// function URL, never from request headers.
function returnUrl(nonce: string): string {
  const base = Deno.env.get("SUPABASE_URL")!.replace(/\/+$/, "");
  return `${base}/functions/v1/steam-link/return?nonce=${nonce}`;
}

function newNonce(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function start(req: Request): Promise<Response> {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return json(req, { ok: false, error: "not_signed_in" }, 401);
  const { data, error } = await sb.auth.getUser(token);
  if (error || !data.user) return json(req, { ok: false, error: "not_signed_in" }, 401);

  await sb.rpc("steam_link_cleanup");
  // one sign-in at a time per user
  await sb.from("steam_link_nonces").delete().eq("user_id", data.user.id);

  const nonce = newNonce();
  const { error: insErr } = await sb.from("steam_link_nonces").insert({ nonce, user_id: data.user.id });
  if (insErr) {
    console.error("nonce insert failed", insErr.message);
    return json(req, { ok: false, error: "server_error" }, 500);
  }

  const back = returnUrl(nonce);
  const params = new URLSearchParams({
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "checkid_setup",
    "openid.return_to": back,
    "openid.realm": new URL(back).origin + "/",
    "openid.identity": "http://specs.openid.net/auth/2.0/identifier_select",
    "openid.claimed_id": "http://specs.openid.net/auth/2.0/identifier_select",
  });
  return json(req, { ok: true, url: `${STEAM_LOGIN}?${params}` });
}

async function finish(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const q = url.searchParams;
  const nonce = q.get("nonce") || "";
  if (!NONCE.test(nonce)) return backToSite("expired");

  // The one-time code is used up whatever happens next.
  const { data: rows, error: nErr } = await sb
    .from("steam_link_nonces")
    .delete()
    .eq("nonce", nonce)
    .select("user_id, expires_at");
  if (nErr) {
    console.error("nonce lookup failed", nErr.message);
    return backToSite("error");
  }
  const row = rows?.[0];
  if (!row || new Date(row.expires_at).getTime() < Date.now()) return backToSite("expired");

  if (q.get("openid.mode") === "cancel") return backToSite("cancelled");
  if (q.get("openid.mode") !== "id_res") return backToSite("error");
  if (q.get("openid.op_endpoint") !== STEAM_LOGIN) return backToSite("error");
  if (q.get("openid.return_to") !== returnUrl(nonce)) return backToSite("error");
  const claimed = q.get("openid.claimed_id") || "";
  const m = CLAIMED_ID.exec(claimed);
  if (!m || q.get("openid.identity") !== claimed) return backToSite("error");
  const steamId = m[1];

  // Ask Steam to confirm the answer really came from Steam.
  const check = new URLSearchParams();
  for (const [k, v] of q) if (k.startsWith("openid.")) check.set(k, v);
  check.set("openid.mode", "check_authentication");
  let valid = false;
  try {
    const r = await fetch(STEAM_LOGIN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: check.toString(),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await r.text();
    valid = r.ok && /^is_valid\s*:\s*true\s*$/m.test(text);
  } catch (e) {
    console.error("steam check failed", String(e));
    return backToSite("steam_unreachable");
  }
  if (!valid) return backToSite("error");

  // Who holds this Steam ID now?
  const { data: holders, error: hErr } = await sb
    .from("profiles")
    .select("id, steam_verified_at")
    .eq("steam_id", steamId);
  if (hErr) {
    console.error("holder lookup failed", hErr.message);
    return backToSite("error");
  }
  for (const h of holders || []) {
    if (h.id === row.user_id) continue;
    if (h.steam_verified_at) {
      console.log(`steam ${steamId} already verified on another account; refused for ${row.user_id}`);
      return backToSite("taken");
    }
    // An unverified (typed-in) claim loses to the real owner.
    const { error: evErr } = await sb.from("profiles").update({ steam_id: null, steam_verified_at: null }).eq("id", h.id);
    if (evErr) {
      console.error("evict failed", evErr.message);
      return backToSite("error");
    }
    console.log(`steam ${steamId}: unverified claim removed from ${h.id}, verified by ${row.user_id}`);
  }

  const now = new Date().toISOString();
  const { data: updated, error: upErr } = await sb
    .from("profiles")
    .update({ steam_id: steamId, steam_verified_at: now, updated_at: now })
    .eq("id", row.user_id)
    .select("id");
  if (upErr) {
    console.error("save failed", upErr.message);
    return backToSite(/duplicate|unique/i.test(upErr.message) ? "taken" : "error");
  }
  if (!updated?.length) {
    // no profile row yet (should not happen: the site creates it at sign-in)
    const { error: insErr } = await sb
      .from("profiles")
      .insert({ id: row.user_id, steam_id: steamId, steam_verified_at: now });
    if (insErr) {
      console.error("profile insert failed", insErr.message);
      return backToSite("error");
    }
  }
  console.log(`steam ${steamId} verified for ${row.user_id}`);
  return backToSite("linked");
}

Deno.serve(async (req) => {
  const route = new URL(req.url).pathname.split("/").filter(Boolean).pop() || "";
  try {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
    if (route === "start" && req.method === "POST") return await start(req);
    if (route === "return" && req.method === "GET") return await finish(req);
    return json(req, { ok: false, error: "not_found" }, 404);
  } catch (e) {
    console.error("steam-link error", route, String(e));
    return route === "return" ? backToSite("error") : json(req, { ok: false, error: "server_error" }, 500);
  }
});
