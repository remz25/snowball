/**
 * Snowball backend — Cloudflare Worker
 *
 * Three jobs:
 *   POST /messages   -> proxies to Anthropic, keeps your API key server-side
 *   POST /subscribe  -> stores a push subscription in KV
 *   DELETE /subscribe-> removes it
 *   scheduled()      -> runs on the Cron Trigger, sends a real Web Push
 *                        notification to the stored subscription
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
 *   Add a schedule, e.g. "0 7 * * *" for 8:00 AM in UTC+1 (see SETUP.md -
 *   Cron Triggers run in UTC and do NOT auto-adjust for daylight saving).
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const allowedOrigin = env.ALLOWED_ORIGIN || "*";
    const corsHeaders = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS",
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

    if (url.pathname === "/messages" && request.method === "POST") {
      if (!env.ANTHROPIC_API_KEY) return json({ error: "Server misconfigured: ANTHROPIC_API_KEY not set" }, 500);

      let body;
      try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
      if (!Array.isArray(body.messages)) return json({ error: "Missing messages array" }, 400);

      const upstreamBody = {
        model: "claude-sonnet-4-6",
        max_tokens: Math.min(Number(body.max_tokens) || 1000, 2000),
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
    ctx.waitUntil(sendDailyPush(env));
  },
};

async function sendDailyPush(env) {
  const subJson = await env.SNOWBALL_KV.get("push-subscription");
  if (!subJson) return;
  const subscription = JSON.parse(subJson);

  const payload = { title: "Snowball", body: "Today's goal is ready - open the app to see it." };
  const vapidKeys = { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  const subject = env.VAPID_SUBJECT || "mailto:you@example.com";

  try {
    const res = await sendWebPush(subscription, payload, vapidKeys, subject);
    if (res.status === 404 || res.status === 410) {
      await env.SNOWBALL_KV.delete("push-subscription"); // subscription expired/revoked
    }
  } catch (e) {
    console.error("push failed", e);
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
