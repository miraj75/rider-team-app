# DEPLOY — Rider Team on Cloudflare Pages (free)

Everything below is free on Cloudflare's free plan. No card is needed for
Pages or KV. Estimated time once the code is in GitHub: ~10 minutes.

## 0. Prerequisites (already true)

- GitHub repo: https://github.com/miraj75/rider-team-app (public)
- Cloudflare account: mirajxlx28@gmail.com (created 5 Dec 2026, email verified)
- This repo's code, tested locally (30/30 checks, plus a live `wrangler
  pages dev` smoke test).

## 1. Create the KV namespace (one-time)

In the Cloudflare dashboard: Workers & Pages → KV → Create a namespace →
name it `rider-team-kv` → Create. Copy its **ID** (32 hex characters).

Or with wrangler (after `wrangler login`):

```
npx wrangler kv namespace create rider-team-kv
```

## 2. Create the Pages project

Dashboard: Workers & Pages → Create → Pages → Connect to Git →
select the `miraj75/rider-team-app` repository.

- Project name: **`rider-team-app`** (this fixes the URL below — do not
  accept a different name, or the Android app will point at the wrong URL)
- Framework preset: **None**
- Build command: (leave empty — no build step)
- Build output directory: `/` (the repo root; `index.html` is at the root)
- Root directory: `/`

Save and Deploy. First deploy may show the site with an error on `/api/*`
until step 3 is done — that is expected.

## 3. Bind the KV namespace (one-time)

Dashboard → Workers & Pages → `rider-team-app` → Settings → Functions →
KV namespace bindings → Add binding:

- Variable name: **`RIDER_TEAM_KV`**
- KV namespace: `rider-team-kv` (the one from step 1)

Save, then redeploy (Deployments → ⋯ → Retry deployment, or push any
commit). Without this binding every `/api/*` call returns a 500 saying the
KV binding is not configured.

## 4. Confirm the live URL

https://rider-team-app.pages.dev

- Open it in a browser: the Rider Team signup screen must load.
- Smoke test (curl or browser):
  1. Sign up two accounts (e.g. `miraj` and `sakib`).
  2. `sakib` sends a join request to `miraj` by username.
  3. `miraj` approves it in the Team tab.
  4. `sakib` turns delivery ON and the app posts a location.
  5. `miraj` sees `sakib` live on the map; History shows the route + km.

## 5. APK (automatic)

Every push to `main` triggers the GitHub Actions workflow
`.github/workflows/build-apk.yml`: it installs Node 20 + JDK 17 + Android
SDK 34, regenerates the Capacitor Android project, runs
`./gradlew assembleDebug`, and commits the APK to
`releases/RiderTeamApp-debug.apk` (with `[skip ci]` so it does not loop).

Download it (no login needed for a public repo):

https://github.com/miraj75/rider-team-app/raw/main/releases/RiderTeamApp-debug.apk

Install on Android: download the file → tap it → allow "Install unknown
apps" for the browser/files app if asked → Install. It is a **debug**
(unsigned) APK: fine for sideloading and testing. A signed release build
for the Play Store needs signing keys set up later.

## CLI alternative (if wrangler is logged in)

```
npx wrangler kv namespace create rider-team-kv
# note the printed namespace ID, then bind it in the dashboard (step 3)
npx wrangler pages deploy . --project-name=rider-team-app
```

## Notes

- Passwords are PBKDF2 hashes. Accounts from the earlier Vercel draft (it
  was never deployed, so there were no live users) do not carry over —
  everyone signs up fresh on the Pages URL.
- KV is eventually consistent across regions (usually seconds). Location
  reads always use the latest fix; for a small team in one region this is
  not noticeable.
- The day boundary uses UTC (the server runs on UTC), same as the Vercel
  draft. History dates are shown in the app in the phone's local time.
- Workers Free allows 100,000 requests/day — far above a small rider team.
