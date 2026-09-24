/**
 * Snowball backend — Cloudflare Worker
 *
 * Jobs:
 *   POST /messages   -> proxies to Anthropic, keeps your API key server-side
 *   POST /subscribe  -> stores a push subscription in KV
 *   DELETE /subscribe-> removes it
 *   GET/POST/DELETE /state -> cloud backup of the plan (+ settings) in KV
 *   POST /push-test  -> sends the morning/evening push right now (for testing)
 *   scheduled()      -> runs on the Cron Trigger. Cron fires at 07, 08, 19
 *                        and 20 UTC; the Worker only sends when it is
 *                        actually 08:00 or 20:00 in London, so daylight
 *                        saving is handled automatically.
 *
 * Required bindings (Settings -> Variables and Secrets):
 *   ANTHROPIC_API_KEY   (secret)
 *   APP_SECRET           (secret)  - must match APP_SECRET in index.html
 *   VAPID_PUBLIC_KEY      (secret or plain) - from the keypair you generated
 *   VAPID_PRIVATE_KEY      (secret)
 *   VAPID_SUBJECT            (plain, optional) - e.g. mailto:you@example.com
 *   ALLOWED_ORIGIN             (plain, optional) - your deployed app's origin
 *
 * Required binding (Settings -> Bindings -> KV Namespace):
 *   SNOWBALL_KV -> create a namespace and bind it under this name
 *
 * Required (Settings -> Triggers -> Cron Triggers):
 *   "0 7,8,19,20 * * *" - see TIMEZONE / MORNING_HOUR / EVENING_HOUR below.
 */

const TIMEZONE = "Europe/London";
const MORNING_HOUR = 8;
const EVENING_HOUR = 20;
const MODEL = "claude-sonnet-5";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const allowedOrigin = env.ALLOWED_ORIGIN || "*";
    const corsHeaders = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-App-Secret",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const json = (obj, status) =>
      new Response(JSON.stringify(obj), { status: status || 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });

    // Shared-secret check on every route below. Not bulletproof (it's a
    // string baked into a client app) but stops casual abuse of your API
    // credits and push sending. Rotate it any time you suspect a leak.
    if (env.APP_SECRET && request.headers.get("X-App-Secret") !== env.APP_SECRET) {
      return json({ error: "Unauthorized" }, 401);
    }

    if (url.pathname === "/subscribe" && request.method === "POST") {
      let sub;
      try { sub = await request.json(); } catch (e) { return json({ error: "Invalid JSON" }, 400); }
      if (!sub || !sub.endpoint || !sub.keys) return json({ error: "Invalid subscription" }, 400);
      await env.SNOWBALL_KV.put("push-subscription", JSON.stringify(sub));
      return json({ ok: true });
    }

    if (url.pathname === "/subscribe" && request.method === "DELETE") {
      await env.SNOWBALL_KV.delete("push-subscription");
      return json({ ok: true });
    }

    if (url.pathname === "/state" && request.method === "GET") {
      const state = await env.SNOWBALL_KV.get("plan-state");
      return new Response(state || "null", { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (url.pathname === "/state" && request.method === "POST") {
      let state;
      try { state = await request.json(); } catch (e) { return json({ error: "Invalid JSON" }, 400); }
      if (!state || typeof state !== "object" || !state.plan) return json({ error: "Missing plan" }, 400);
      await env.SNOWBALL_KV.put("plan-state", JSON.stringify(state));
      return json({ ok: true });
    }

    if (url.pathname === "/state" && request.method === "DELETE") {
      await env.SNOWBALL_KV.delete("plan-state");
      return json({ ok: true });
    }

    if (url.pathname === "/push-test" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const result = await sendPush(env, body.kind === "evening" ? "evening" : "morning", true);
      return json(result);
    }

    if (url.pathname === "/messages" && request.method === "POST") {
      if (!env.ANTHROPIC_API_KEY) return json({ error: "Server misconfigured: ANTHROPIC_API_KEY not set" }, 500);

      let body;
      try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
      if (!Array.isArray(body.messages)) return json({ error: "Missing messages array" }, 400);

      // Sonnet 5 thinks adaptively by default and thinking counts toward
      // max_tokens, so keep effort low and add headroom so the JSON answer
      // never gets cut off.
      const upstreamBody = {
        model: MODEL,
        max_tokens: Math.min(Number(body.max_tokens) || 1000, 2000) + 2000,
        output_config: { effort: "low" },
        messages: body.messages,
      };

      let upstream;
      try {
        upstream = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": env.ANTHROPIC_API_KEY,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify(upstreamBody),
        });
      } catch (e) {
        return json({ error: "Could not reach Anthropic" }, 502);
      }

      const text = await upstream.text();
      return new Response(text, { status: upstream.status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    return json({ error: "Not found" }, 404);
  },

  async scheduled(event, env, ctx) {
    const { hour } = localNow(new Date(event.scheduledTime));
    if (hour === MORNING_HOUR) ctx.waitUntil(sendPush(env, "morning"));
    else if (hour === EVENING_HOUR) ctx.waitUntil(sendPush(env, "evening"));
    // Other firings are the "wrong half" of the DST pair - do nothing.
  },
};

// Date ("YYYY-MM-DD") and hour in TIMEZONE, whatever the UTC offset is today.
function localNow(date) {
  const parts = {};
  new Intl.DateTimeFormat("en-GB", {
    timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(date).forEach((p) => { parts[p.type] = p.value; });
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

function findDay(plan, date) {
  for (const h of plan.halves || [])
    for (const m of h.months || [])
      for (const w of m.weeks || [])
        for (const d of w.days || [])
          if (d.date === date) return d;
  return null;
}

async function buildPayload(env, kind) {
  let state = null;
  try { state = JSON.parse(await env.SNOWBALL_KV.get("plan-state")); } catch (e) {}
  const today = state && state.plan ? findDay(state.plan, localNow(new Date()).date) : null;

  if (kind === "morning") {
    if (today && today.title) {
      return { title: "Today: " + today.title, body: today.description || "Open Snowball to get started.", url: "./index.html#today" };
    }
    return { title: "Snowball", body: "Open Snowball to plan today's step.", url: "./index.html#today" };
  }

  // Evening check-in: only if switched on, and only if today's task isn't done yet.
  const eveningOn = state && state.settings && state.settings.evening;
  if (!eveningOn || !today || !today.title || today.done) return null;
  return { title: "Did you do it?", body: today.title + " — tap to tick it off.", url: "./index.html#today" };
}

async function sendPush(env, kind, force) {
  const subJson = await env.SNOWBALL_KV.get("push-subscription");
  if (!subJson) return { sent: false, reason: "No push subscription saved - turn on the bell in the app." };
  const subscription = JSON.parse(subJson);

  let payload = await buildPayload(env, kind);
  if (!payload && force) payload = { title: "Did you do it?", body: "(test) Evening check-in", url: "./index.html#today" };
  if (!payload) return { sent: false, reason: "Nothing to send (evening check-in off, or today already done)." };

  const vapidKeys = { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  const subject = env.VAPID_SUBJECT || "mailto:you@example.com";

  try {
    const res = await sendWebPush(subscription, payload, vapidKeys, subject);
    if (res.status === 404 || res.status === 410) {
      await env.SNOWBALL_KV.delete("push-subscription"); // subscription expired/revoked
    }
    return { sent: res.ok, status: res.status, payload };
  } catch (e) {
    console.error("push failed", e);
    return { sent: false, reason: String(e) };
  }
}

// ---------------- Web Push (RFC 8291 encryption + RFC 8292 VAPID) ----------------
// Implemented with only the standard Web Crypto API so this file can be
// pasted straight into the Workers dashboard editor - no bundler needed.

function b64urlToBytes(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const bin = atob(str);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}
function bytesToB64url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function concatBytes(...arrs) {
  const total = arrs.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

async function generateVapidJWT(audience, subject, privB64url, pubB64url) {
  const header = { typ: "JWT", alg: "ES256" };
  const payload = { aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject };
  const encHeader = bytesToB64url(new TextEncoder().encode(JSON.stringify(header)));
  const encPayload = bytesToB64url(new TextEncoder().encode(JSON.stringify(payload)));
  const unsigned = encHeader + "." + encPayload;

  const privBytes = b64urlToBytes(privB64url);
  const pubBytes = b64urlToBytes(pubB64url);
  const x = pubBytes.slice(1, 33), y = pubBytes.slice(33, 65);
  const jwk = { kty: "EC", crv: "P-256", d: bytesToB64url(privBytes), x: bytesToB64url(x), y: bytesToB64url(y), ext: true };

  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned));
  return unsigned + "." + bytesToB64url(new Uint8Array(sig));
}

async function encryptPayload(payloadObj, p256dhB64url, authB64url) {
  const plaintext = new TextEncoder().encode(JSON.stringify(payloadObj));
  const uaPublic = b64urlToBytes(p256dhB64url);
  const authSecret = b64urlToBytes(authB64url);

  const asKeyPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", asKeyPair.publicKey));

  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asKeyPair.privateKey, 256));

  const keyInfo = concatBytes(new TextEncoder().encode("WebPush: info\0"), uaPublic, asPublicRaw);
  const ikmKey = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveBits"]);
  const ikm = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: authSecret, info: keyInfo }, ikmKey, 256));

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const stage2Key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const cek = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt, info: new TextEncoder().encode("Content-Encoding: aes128gcm\0") }, stage2Key, 128));
  const nonce = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt, info: new TextEncoder().encode("Content-Encoding: nonce\0") }, stage2Key, 96));

  const padded = concatBytes(plaintext, new Uint8Array([2])); // delimiter byte, single record, no extra padding
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, padded));

  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, 4096);
  const idlen = new Uint8Array([asPublicRaw.length]);

  return concatBytes(salt, recordSize, idlen, asPublicRaw, ciphertext);
}

async function sendWebPush(subscription, payloadObj, vapidKeys, subject) {
  const audience = new URL(subscription.endpoint).origin;
  const jwt = await generateVapidJWT(audience, subject, vapidKeys.privateKey, vapidKeys.publicKey);
  const body = await encryptPayload(payloadObj, subscription.keys.p256dh, subscription.keys.auth);

  return fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      "TTL": "86400",
      "Authorization": "vapid t=" + jwt + ", k=" + vapidKeys.publicKey,
    },
    body: body,
  });
}
