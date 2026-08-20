# Snowball — setup guide

Three pieces: the **Worker** (backend — API proxy + push sending), the
**app** (static site), and a **KV namespace** (tiny database for your push
subscription). Do them in this order.

## 1. Get an Anthropic API key
1. Go to console.anthropic.com → Settings → API Keys → Create Key
2. Copy it somewhere safe. This is billed pay-as-you-go, separate from any
   Claude.ai subscription. Goal generation is cheap (a few cents per full
   year of use) but it's not free.

## 2. Create the KV namespace
1. dash.cloudflare.com → Workers & Pages → KV → Create namespace
2. Name it something like `snowball-kv` → Create

## 3. Deploy the Worker
1. Workers & Pages → Create → Create Worker → name it (e.g. `snowball-api`) → Deploy
2. "Edit code" → replace everything with the contents of `worker.js` → Deploy
3. Settings → **Bindings** → Add binding → KV Namespace → variable name
   `SNOWBALL_KV` → select the namespace from step 2 → Save
4. Settings → **Variables and Secrets** → add:
   - `ANTHROPIC_API_KEY` → your key from step 1 → **secret**
   - `APP_SECRET` → any random string you make up → **secret**
   - `VAPID_PRIVATE_KEY` → `43P7VY4Hu7ETJKAlta4P-2rwVWKee9V4uC35pLWsPX8` → **secret**
   - `VAPID_PUBLIC_KEY` → `BGyUzAZvVbcTrXQ5EkNA6hkNoXo4eyjeNAMJv6cWKlNb68t-w_KoWstHArhI0j5ZShdKHk8m7aRQrb2HAHxR2CM`
   - `VAPID_SUBJECT` → `mailto:you@example.com` (put a real address you control — push services sometimes contact this if something's wrong)
   - `ALLOWED_ORIGIN` → leave out for now, add once you have your app's URL
5. Settings → **Triggers → Cron Triggers → Add Cron Trigger** →
   `0 7 * * *`

   That's 8:00 AM in UK summer time (BST, UTC+1) right now. **Cron runs in
   UTC and does not auto-adjust for daylight saving** — when the clocks go
   back in autumn, change this to `0 8 * * *` to keep it at 8:00 AM local,
   and back to `0 7 * * *` in spring. It's a 30-second edit, just easy to
   forget.
6. Copy the Worker's URL from the top of its page — looks like
   `https://snowball-api.yourname.workers.dev`

The `VAPID_PRIVATE_KEY`/`VAPID_PUBLIC_KEY` pair above was generated
specifically for this build — you can use it as-is, it's not shared
anywhere else. If you'd rather generate your own, any P-256 EC keypair
works; the app just needs the matching public key (see step 4).

## 4. Wire the app to the Worker
1. Open `index.html` in a text editor
2. Near the top of the `<script>` block:
   ```js
   const WORKER_URL = "https://REPLACE-ME.workers.dev";
   const APP_SECRET = "REPLACE-ME";
   const VAPID_PUBLIC_KEY = "BGyUz...HxR2CM"; // already filled in
   ```
3. Replace `WORKER_URL` and `APP_SECRET` with your real values from step 3.
   Leave `VAPID_PUBLIC_KEY` as-is (it already matches the private key you
   set in the Worker) — unless you generated your own pair, in which case
   put your own public key here.
4. Save

## 5. Deploy the app
1. app.netlify.com/drop (or push to GitHub Pages, or re-drag onto your
   existing site)
2. Drag/push the whole folder — `index.html`, `manifest.json`, `sw.js`,
   the icon files
3. Open the resulting URL on your Android phone in Chrome

## 6. Turn on notifications
1. In the app, tap the 🔕 bell icon in the top bar
2. Approve the browser's notification permission prompt
3. It should switch to 🔔 — that means a subscription was saved to KV.
   You'll get a real push notification at whatever time your Cron Trigger
   is set to, even with the app closed.

## 7. Lock it down (optional but recommended)
Once you know your app's URL, go back to the Worker's Settings → Variables
and add `ALLOWED_ORIGIN` set to that exact URL (e.g.
`https://snowball.netlify.app`). This stops other sites from using your
Worker even if someone finds its URL.

## Notes
- If you suspect `APP_SECRET` has leaked, change it in both places (Worker
  settings + `index.html`) and redeploy both.
- The app still needs internet to generate or edit goals. Already-generated
  text stays visible offline; new AI calls (and the daily push) don't work
  without a connection somewhere in the chain.
- The push notification text is generic ("today's goal is ready") rather
  than naming the actual task — showing the real task would mean syncing
  your whole plan to the server, which this build doesn't do. Tap the
  notification to open the app and see today's actual goal.
- If a push doesn't arrive, check the Worker's **Logs** tab in the
  Cloudflare dashboard right after the Cron Trigger's scheduled time —
  it'll show the real error if one occurred.
- If you ever want to test push firing without waiting for the schedule,
  Cloudflare's dashboard has a "Trigger Event" button on the Cron Triggers
  page that runs `scheduled()` immediately.
