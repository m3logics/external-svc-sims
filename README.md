# ext-svc-sims

Internal **mock-cloud-staging** for external dependencies, deployed as **one Cloudflare Worker on the free tier**:

- **PayStation BD** (`/paystation`) — mirrors `https://api.paystation.com.bd` / `https://sandbox.paystation.com.bd`: Hosted Checkout (`initiate-payment`), Transaction Status v1 & v2, Merchant IPN (retries + replay).
- **GotiSMS** (`/gotisms`) — mirrors `https://api.gotisms.com`: SMS send, campaign approval flow, scheduled sends, wallet ledger, pricing, sender IDs, reports, rate limits, delayed delivery receipts.

Stack: **Hono** on the Workers runtime, **Eta** templates (precompiled at build time, **no JSX**), **D1** (SQLite) for all state, one **cron** trigger. Every credential in the simulator is **fake**, and simulators **never call the real vendors** — the only outbound request is a Merchant IPN POST to a merchant-supplied `callback_url`.

**Detailed simulator docs:** [docs/paystation.md](docs/paystation.md) · [docs/gotisms.md](docs/gotisms.md)

---

## Live deployment (staging)

**Worker:** <https://ess.mrmeaow.workers.dev>

| Surface | Live URL | Auth |
|---|---|---|
| Home | <https://ess.mrmeaow.workers.dev> | none |
| PayStation `base_url` | <https://ess.mrmeaow.workers.dev/paystation> | Fake merchant credentials (seeded) |
| GotiSMS `base_url` | <https://ess.mrmeaow.workers.dev/gotisms> | Fake Bearer API key `gs_live_sim_ess_0001` (seeded) |
| Admin dashboard | <https://ess.mrmeaow.workers.dev/__admin> | HTTP Basic (any username, password = `ADMIN_TOKEN` secret) |
| SMS inbox (humans) | <https://ess.mrmeaow.workers.dev/gotisms/__inbox> | HTTP Basic (any username, password = `ADMIN_TOKEN` secret) |
| CI message/OTP fetch | <https://ess.mrmeaow.workers.dev/gotisms/__api/messages?to=01712345678> | `Authorization: Bearer <ADMIN_TOKEN>` |

Deployed on the Cloudflare Workers free tier as Worker **`ess`** with remote D1 database **`sims`** (`database_id: 2a14024d-44dc-491a-b2cc-d6c1e889d97a`, region APAC), cron trigger `* * * * *`, and remote schema + seed applied.

`ADMIN_TOKEN` is stored as a Worker secret (`npx wrangler secret put ADMIN_TOKEN`) — it is intentionally **not** in this repo or README; fetch it from the deployment secret / whoever deployed staging, and rotate with `wrangler secret put ADMIN_TOKEN`. The live staging DB is shared: run the mutating `npm run smoke` locally only.

---

## Documentation map

| File | Audience | Contents |
|---|---|---|
| [README.md](README.md) (this file) | everyone | Repo overview, architecture, local setup, deploy, seeded credentials, security/ops, structure |
| [docs/paystation.md](docs/paystation.md) | developers + AI agents | PayStation sim contract, data model, IPN delivery engine, quirks/magic values, extension guide, tests |
| [docs/gotisms.md](docs/gotisms.md) | developers + AI agents | GotiSMS sim contract, ledger/DLR semantics, campaigns/scheduled/reports, magic values, extension guide, tests |

Both simulator docs are written to be **self-contained** — an agent can read one doc plus the files listed in its source map and work on that simulator safely.

---

## URL layout (important: workers.dev constraint)

Cloudflare gives every Worker its **own hostname** (`<worker>.<subdomain>.workers.dev`). The subdomain apex is not routable and there is no path-mounting across workers on workers.dev. So this project deploys **one gateway Worker** named `ess` (`wrangler.jsonc`) and mounts simulators as Hono sub-apps by path prefix:

| Surface | URL pattern | Handler |
|---|---|---|
| PayStation `base_url` | `https://ess.<subdomain>.workers.dev/paystation` | `src/sims/paystation.ts` |
| GotiSMS `base_url` | `https://ess.<subdomain>.workers.dev/gotisms` | `src/sims/gotisms.ts` |
| Admin dashboard | `https://ess.<subdomain>.workers.dev/__admin` | `src/admin.ts` |
| SMS inbox (humans) | `https://ess.<subdomain>.workers.dev/gotisms/__inbox` | inside `src/sims/gotisms.ts` |
| CI message/OTP fetch | `https://ess.<subdomain>.workers.dev/gotisms/__api/messages` | inside `src/sims/gotisms.ts` |
| Home / sim info pages | `/`, `/paystation`, `/gotisms` | `src/index.ts`, sim sub-apps |

Consumer config example:

```ts
// PayStation client
baseUrl = "https://ess.<subdomain>.workers.dev/paystation"
// -> POST {baseUrl}/initiate-payment, {baseUrl}/transaction-status, {baseUrl}/v2/transaction-status

// GotiSMS client
baseUrl = "https://ess.<subdomain>.workers.dev/gotisms"
// -> POST {baseUrl}/api/messages/send, {baseUrl}/api/wallet, ...
```

**Want the literal `https://sims.yourdomain.com/paystation/...` shape and real internal auth?** Put a domain you own on a Cloudflare zone, add a Worker route `sims.yourdomain.com/paystation/*` + `sims.yourdomain.com/gotisms/*` (or a `custom_domain` route for the whole worker) and enable **Cloudflare Access** in front. Access is not available on `workers.dev`.

### Architecture at a glance

```
                 Cloudflare Worker: ess (src/index.ts)
                 ├── GET  /                      → home Eta page
                 ├── route /__admin              → src/admin.ts        (ADMIN_TOKEN Basic)
                 ├── route /paystation           → src/sims/paystation.ts
                 │      ├─ API: initiate-payment, transaction-status, v2/transaction-status
                 │      ├─ UI:  GET/POST /checkout/:id/:token[/pay|/replay-ipn] (Eta)
                 │      └─ IPN: JSON POST to callback_url (retry/log/replay)
                 ├── route /gotisms              → src/sims/gotisms.ts
                 │      ├─ API: /api/*           (Bearer api key + rate-limit headers)
                 │      ├─ UI:  GET /__inbox     (ADMIN_TOKEN Basic, Eta)
                 │      └─ CI:  GET /__api/messages (ADMIN_TOKEN Bearer)
                 └── scheduled("* * * * *")      → src/jobs.ts
                        ├─ PayStation: IPN retries
                        ├─ GotiSMS: due scheduled sends, pending campaigns,
                        │           DLR progression, idempotency cleanup
                        └─ shared D1 database "sims" (binding DB)
```

Shared conventions across both simulators:

- **Timestamps** are stored as epoch **milliseconds** (UTC) in D1; API surfaces format them as UTC `"YYYY-MM-DD HH:MM:SS"`, `"YYYY-MM-DD"`, or ISO 8601 depending on the vendor contract.
- **Money** for GotiSMS is integer poisha serialized as strings; PayStation amounts are integer BDT (`payment_amount`) per its API contract.
- **Views** are Eta templates in `src/views/*.eta`, precompiled to `src/views/generated.ts` by `npm run build:views` (`predev` / `predeploy` / `pretypecheck` run it). Never edit `generated.ts`; never use JSX.
- **No vendor outbound calls** — only PayStation Merchant IPN delivery to a `callback_url` makes a `fetch`.
- **Admin surfaces** are protected by the `ADMIN_TOKEN` secret (`src/lib/auth.ts`); unset secret → fail closed (`503`).

---

## Free-tier design notes

| Limit (Free plan) | Scope | How this repo lives with it |
|---|---|---|
| 100k Worker requests/day | **account-wide**, all workers | One worker; chatty CI cycles can burn it; use local dev for CI. Resets 00:00 UTC. |
| 10 ms CPU / request | per request | Precompiled Eta templates, no bcrypt (SHA-256 + constant-time compare for token checks), tiny Hono app. |
| D1: 5M reads, **100k writes**/day, 5 GB | per account | Writes are the scarce resource: one row per SMS recipient, IPN attempt rows. No write-on-read logging. |
| Subrequests 50/request | per request | IPN delivery is 1 fetch (5s timeout). |
| Cron triggers | per account | One `* * * * *` cron for IPN retries, scheduled sends, campaign approval, DLR progression. Minimum granularity is 1 minute. |
| KV: 1k writes/day | account-wide | Not used — useless for transactional state. D1 is inspectable in the dashboard, which matters for a simulator. |

**Local-first:** `wrangler dev` runs the identical code on Miniflare + local D1 at zero quota. Use it for development and CI; deploy the worker only for shared staging.

**Eta gotcha handled:** Eta's runtime compiler uses `new Function`, which Cloudflare Workers forbid. `scripts/build-views.mjs` precompiles `src/views/*.eta` into plain TS functions in `src/views/generated.ts` using Eta at build time (Node). Templates have no filesystem access and no includes/layouts — shared CSS is injected via `it.css`.

---

## Quick start (local)

```bash
npm install
cp .dev.vars.example .dev.vars          # ADMIN_TOKEN=dev-admin-token
npm run db:local:init                   # apply src/db/schema.sql to local D1
npm run db:local:seed                   # fake credentials, senders, rates, wallet
npm run dev                             # http://127.0.0.1:8787 (wrangler dev --test-scheduled)

# in a second terminal:
npm run smoke                           # end-to-end assertions (PayStation + GotiSMS + cron)
```

Useful scripts:

```bash
npm run typecheck                       # tsc --noEmit (rebuilds views first)
npm run build:views                     # regenerate src/views/generated.ts from *.eta
npm run db:local:reset && npm run db:local:init && npm run db:local:seed   # wipe local state
npm run db:local:reset                  # just drop local tables
npm run smoke                           # SMOKE_CRON=0 to skip the ~13s cron wait; SMOKE_BASE to retarget
```

Trigger cron locally with `--test-scheduled` (dev script already passes it):

```bash
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
```

`smoke.mjs` targets a running **local** server (it starts its own throwaway IPN receiver on a random localhost port). Do not run the mutating smoke suite against shared staging. For simulator-specific curl recipes, D1 inspection queries, and extension guides, see the per-simulator docs.

---

## Deploy to Cloudflare (free tier)

```bash
npx wrangler login

# 1. Existing deployment: wrangler.jsonc already has the real database_id.
#    Fresh deployment: create a D1 database and paste its UUID into wrangler.jsonc
npx wrangler d1 create sims      # (or: npx wrangler d1 list)

# 2. Apply schema + seed to the remote database (seed is idempotent: INSERT OR IGNORE)
npm run db:init
npm run db:seed

# 3. Required secret. Without it /__admin, /gotisms/__inbox and CI fetch fail closed (503).
npx wrangler secret put ADMIN_TOKEN

# 4. Deploy (predeploy rebuilds Eta views automatically)
npm run deploy
```

Resulting URLs follow `https://ess.<your-subdomain>.workers.dev/...` (the name comes from `wrangler.jsonc` → `"name": "ess"`; rename it and the leftmost DNS label changes). The current staging deployment is live at <https://ess.mrmeaow.workers.dev> — see [Live deployment](#live-deployment-staging). Verify the bundle locally with `npx wrangler deploy --dry-run --outdir /tmp/dry`.

> **If `db:init`/`db:seed` fails with `Invalid uuid [code: 7400]`:** `wrangler.jsonc` still contains `"database_id": "LOCAL-PLACEHOLDER"`. Local dev accepts the placeholder; remote commands need the real UUID from `npx wrangler d1 create sims` (or `npx wrangler d1 list` for an existing DB). Paste it into `wrangler.jsonc` and retry. The `predb:init`/`predb:seed` hooks check for this and print the steps before contacting Cloudflare.

`wrangler.jsonc` configures: `main: src/index.ts`, `compatibility_date`, `workers_dev: true`, the `DB` D1 binding, `triggers.crons: ["* * * * *"]`, and observability.

---

## Seeded fake credentials

All of these are **fake**, publicly known test values (also listed on `/__admin`). Never put real keys, real customer data, or anything sensitive in the simulator. Full routing/pricing rules per simulator live in the sim docs.

| Vendor | Key | Secret | Label |
|---|---|---|---|
| `paystation` | `204-16537301811` | `gamepass` | PayStation docs example merchant |
| `paystation` | `104-1653730183` | `gamecoderstorepass` | PayStation public sandbox test merchant |
| `gotisms` | `gs_live_sim_ess_0001` | — | GotiSMS sim test key |

- **GotiSMS account** customer id: `11111111-2222-4333-8444-555555555555`
- **GotiSMS wallet** seed: `availableMinor: 49920` (৳499.20), `reservedMinor: 0`, `lowBalanceThresholdMinor: 10000`, `creditLimitMinor: null`
- **GotiSMS sender IDs**: `NON-MASKING` (unmasked, all networks), `GOTITEST` (masked: grameenphone + robi), `ACMETRADE` (masked: grameenphone + robi + airtel + banglalink)
- **GotiSMS rates** (poisha per 160-char segment): otp non-masking **50**, otp masking **60**, transactional non-masking **40**, transactional masking **45**, promotional masking **25**, promotional non-masking **30**
- **PayStation checkout test data:** all 25 documented test cards (expiry `12/30`, CVV `123`; American Express CVV `1234`), 3DS OTP `123456` (cards marked "No 3DS" in the test-data panel capture without OTP), MFS demo PIN `1234` (any valid BD mobile number; accounts ending `0000` = insufficient balance, `9999` = not registered). Full list and rules: [docs/paystation.md](docs/paystation.md)

Re-running `npm run db:seed` does not overwrite live state (`INSERT OR IGNORE`). For a clean database, run `src/db/reset.sql` then `schema.sql` then `seed.sql` via `wrangler d1 execute sims --remote --file=...` (reset is destructive — local/dev only by policy).

---

## Simulators

Each simulator has its own detailed reference doc. The summaries below are orientation only — **the linked doc is authoritative** for contracts, magic values, and development rules.

### PayStation BD — `/paystation` → [docs/paystation.md](docs/paystation.md)

Mirrors `https://api.paystation.com.bd` / `https://sandbox.paystation.com.bd` (upstream docs: <https://paystation.com.bd/documentation>). Never calls PayStation.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/paystation/initiate-payment` | Create payment (form or JSON) → returns `payment_url` to simulated checkout |
| `GET` | `/paystation/checkout/:id/:token` | Simulated Hosted Checkout: card form (test cards + 3-D Secure OTP), mobile banking MFS form (account + PIN), test-data panel, quick controls, IPN log + Replay |
| `POST` | `/paystation/checkout/:id/:token/pay-card` | Submit card details — validates documented test cards (number / expiry / CVV); 3DS-enrolled cards move to the OTP step |
| `POST` | `/paystation/checkout/:id/:token/pay-card/otp` | 3-D Secure OTP authentication (sim OTP `123456`; wrong OTP fails the transaction with a reason) |
| `POST` | `/paystation/checkout/:id/:token/pay-mfs` | Mobile banking (bKash / Nagad / Rocket / Upay): valid BD mobile account + demo PIN `1234` |
| `POST` | `/paystation/checkout/:id/:token/pay` | Legacy quick simulator: direct `outcome=success\|failed` + method + phone without auth |
| `POST` | `/paystation/transaction-status` | Transaction Status v1 (`merchantId` header + `invoice_number`) |
| `POST` | `/paystation/v2/transaction-status` | Transaction Status v2 (`merchantId` header + `{trxId}` JSON) |
| `POST` | `{callback_url}` | Merchant IPN delivered by the simulator (success-only, unsigned, retried) |

Highlights (details in the doc): realistic checkout with PayStation's documented test cards (valid vs invalid number / unknown card / expired / wrong CVV inline errors) and 3-D Secure OTP authentication, plus mobile MFS accounts with PIN auth and magic failure accounts (`…0000` insufficient balance, `…9999` not registered); methods extend across card networks (`visa`, `mastercard`, `amex`, `diners`, `jcb`, `discover`, `maestro`, `unionpay`). String `status_code`s with business errors over HTTP 200; `trx_status` casing differs across v1/v2/IPN; `payment_method` lowercase in v1 vs display names in v2/IPN; v2 masks phone; magic `payment_amount=888` → HTTP 504; unsigned flat-JSON IPN with 3 attempts (30s/60s backoff), delivery log, replay, and private/local callback host rejection for non-local requests.

### GotiSMS — `/gotisms` → [docs/gotisms.md](docs/gotisms.md)

Mirrors `https://api.gotisms.com` (upstream docs: <https://gotisms.com/docs/sms-api>). Never calls GotiSMS.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/gotisms/api/messages/send` | Immediate send (`Idempotency-Key` supported; promotional → `409`) |
| `POST` / `GET` | `/gotisms/api/messages/campaign-requests` | Submit / list promotional campaign requests |
| `DELETE` | `/gotisms/api/messages/campaign-requests/:id` | Cancel pending campaign (refund hold) |
| `POST` / `GET` | `/gotisms/api/messages/scheduled` | Schedule / list scheduled sends |
| `DELETE` | `/gotisms/api/messages/scheduled/:id` | Cancel a scheduled send that has not run |
| `GET` | `/gotisms/api/wallet` | Available/reserved/total balances in poisha strings |
| `GET` | `/gotisms/api/pricing` | Rate list per segment |
| `POST` | `/gotisms/api/pricing/preview` | Price a message (same calculation as send) |
| `GET` | `/gotisms/api/sender-ids/usable` | Usable sender IDs |
| `GET` | `/gotisms/api/reports/campaigns` | One row per send with delivered/failed/pending counts |
| `GET` | `/gotisms/api/reports/campaigns/:batchId/failures` | Undelivered/rejected numbers with reasons |
| `GET` | `/gotisms/api/reports/transactional` | Non-promotional messages, cursor-paginated |
| `GET` | `/gotisms/__inbox` | Human SMS inbox (Eta, Basic `ADMIN_TOKEN`) |
| `GET` | `/gotisms/__api/messages` | CI/OTP fetch (Bearer `ADMIN_TOKEN`) |
| `POST` | `/gotisms/__api/wallet/reset` | Admin balance reset (Bearer `ADMIN_TOKEN`) — restores the seeded wallet to 49,920 poisha available / 0 reserved (also a button on `/__admin`) |

Highlights (details in the doc): Bearer key auth on `/api/*`; poisha money as strings with available/reserved ledger released on DLR; 5s `sent → delivered` progression; dedupe/normalise BD numbers; per-160-char segment pricing; masked-sender fallback + `notice`; campaigns hold funds, auto-approve ~12s later, `REJECTME` magic rejection; scheduled sends 1 minute–90 days ahead; magic `…0000` DND reject and `…9999` never-delivered; 300 req/min per-IP headers (best-effort per isolate); 92-day report range + opaque cursor pagination; **balance reset** via admin button or Bearer API.

---

## Background jobs (cron `* * * * *`)

`src/jobs.ts` runs every minute and isolates failures (`try/catch` per simulator):

1. **PayStation IPN retries** — due `pending`/`retrying` deliveries with `next_attempt_at <= now` (atomic claim on `attempts` prevents cron + immediate `waitUntil` double-attempts).
2. **GotiSMS due scheduled sends** — `kind='scheduled' AND status='scheduled' AND run_at <= now`.
3. **GotiSMS pending campaigns** — auto-approve or `REJECTME`-reject once `run_at <= now` (~12s after submission).
4. **GotiSMS DLR progression** — flip due `sent` messages to `delivered` and release reserved funds (also executed lazily on GotiSMS read endpoints).
5. **Idempotency cleanup** — delete stored GotiSMS send responses older than 7 days.

Locally, trigger it on demand (requires `wrangler dev --test-scheduled`, which `npm run dev` uses):

```bash
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
```

Detailed job behavior: [docs/paystation.md § Background jobs](docs/paystation.md#background-jobs) and [docs/gotisms.md § Background jobs](docs/gotisms.md#background-jobs).

---

## Security & operations notes

- **`ADMIN_TOKEN` is mandatory for admin surfaces.** `/__admin` and `/gotisms/__inbox` use HTTP Basic with any username and `password === ADMIN_TOKEN`; `/gotisms/__api/messages` uses `Authorization: Bearer <ADMIN_TOKEN>`. If the secret is unset, these surfaces answer `503` (fail closed). Generate a long random value; set locally in `.dev.vars` (gitignored) and in Cloudflare with `wrangler secret put ADMIN_TOKEN`. Token comparisons hash first and compare in constant time.
- **`workers.dev` is public internet, not internal staging.** It has no Cloudflare Access and no WAF/rate-limiting on the free plan. Fake credentials are public by design; anyone who finds the URL can create mock transactions, read checkout pages whose token they know, and burn the account-wide 100k/day request quota (a trivial DoS until UTC midnight). Keep the URL private-ish, never store real data/secrets/PII in the simulator, and for a genuinely internal surface put your own domain on a Cloudflare zone + Worker route + **Cloudflare Access** in front.
- **Outbound requests:** simulators never call PayStation/GotiSMS or any vendor API. The only outbound fetch is the Merchant IPN POST to the `callback_url` from `initiate-payment` (5s timeout, max 3 attempts, `redirect: "manual"`). Private/loopback/local callback hosts are rejected for non-local requests to reduce SSRF abuse; local dev requests may use localhost callbacks.
- **Fake credentials only.** Seeded values mirror PayStation's public docs/sandbox examples and GotiSMS's public docs shapes so copy-pasted snippets work. They grant nothing real.
- **Shared staging state.** Everyone hitting the deployed worker shares one D1 database, one wallet balance (starting at ৳499.20), and one set of seeded senders. Run smoke/mutations locally only; if the staging wallet runs dry, use the **Reset GotiSMS balance** button on `/__admin` or `POST /gotisms/__api/wallet/reset` with `Authorization: Bearer <ADMIN_TOKEN>` (restores 49,920 poisha available / 0 reserved), or reset the staging DB deliberately (reset + schema + seed).

---

## Project structure

```
wrangler.jsonc                 Worker config (name "ess", D1 binding DB, cron, observability)
package.json                   scripts: dev/deploy/build:views/typecheck/db:*/smoke
tsconfig.json
.dev.vars.example              copy to .dev.vars for local ADMIN_TOKEN
docs/
  paystation.md                PayStation simulator — full reference + agent/dev guide
  gotisms.md                   GotiSMS simulator — full reference + agent/dev guide
scripts/
  build-views.mjs              Eta -> src/views/generated.ts precompiler (build time, Node)
  check-remote-db.mjs          preflight for remote db:init/db:seed (rejects LOCAL-PLACEHOLDER)
  smoke.mjs                    end-to-end local smoke suite (node scripts/smoke.mjs)
src/
  index.ts                     Hono gateway: /, /paystation, /gotisms, /__admin; scheduled export
  jobs.ts                      cron dispatch (IPN retries + GotiSMS jobs)
  admin.ts                     /__admin dashboard + replay-ipn + reset-wallet
  types.ts                     Env / AppEnv bindings
  lib/
    auth.ts                    Basic/Bearer ADMIN_TOKEN gates (fail closed)
    crypto.ts                  random ids/trxId, constant-time string compare
    http.ts                    body parsing (JSON/form), field coercion, safe waitUntil
    time.ts                    UTC formatting/parsing helpers
  sims/
    paystation.ts              PayStation sim + IPN delivery/retry/replay
    gotisms.ts                 GotiSMS sim + wallet ledger + DLR + cron jobs
  views/
    home.eta, sim-info.eta, paystation-checkout.eta, gotisms-inbox.eta, admin.eta
    generated.ts               built from *.eta by build-views.mjs (do not edit)
    ui.ts                      shared CSS + status pill classes
    index.ts                   CSS-injected page render map
  db/
    schema.sql                 all tables/indexes (idempotent)
    seed.sql                   fake credentials, senders, rates, wallet (INSERT OR IGNORE)
    reset.sql                  local-only drop-all helper
```

---

## Verification performed

- `npm run typecheck` — clean.
- `npm run smoke` — passes all PayStation, GotiSMS, inbox/CI, reports, idempotency, auth, and cron-driven campaign assertions against local `wrangler dev`, including the realistic checkout flows: invalid/unknown/expired/CVV card inline errors, 3DS OTP wrong/valid paths (IPN delivered with display method), non-3DS UnionPay immediate capture, MFS invalid-format/success/wrong-PIN/insufficient-balance/unregistered-account flows, and GotiSMS balance reset via both the Bearer API and `/__admin` button. (IPN failure retry/backoff `500 → retrying 1/3 → cron → 200 delivered 2/3` and cron-driven scheduled-send execution were also verified manually.)
- `npx wrangler deploy --dry-run` — bundles cleanly (~198 KiB raw / ~46 KiB gzip), no Node-only APIs, no runtime `eval`/`new Function`; D1 binding and cron configured.
- Remote staging deployed at <https://ess.mrmeaow.workers.dev> with the `channel` and `failure_reason` columns added to the remote D1 `paystation_transactions` table; read-only production checks verified home, info pages, admin/inbox auth gates, CI auth, seeded GotiSMS pricing/senders/wallet (`availableMinor: 49920`, `reservedMinor: 0`), and the Bearer balance-reset endpoint.

**Known limitations / non-goals:** no PayStation refund API; PayStation checkout accepts only the documented test-card dataset with static 3DS OTP/expiry/CVV rules (no arbitrary Luhn cards, real 3DS/bank rails, or stored card data); GotiSMS balance reset restores only the seeded account wallet (does not cancel in-flight batches/messages); no GotiSMS IP-whitelist or key-regeneration endpoints (auth is Bearer key lookup only); DLR/campaign/scheduled timing depends on lazy reads + the 1-minute cron in staging (local `/__scheduled` makes it instant); rate limiting is per-isolate best-effort; no automated contract tests against recorded vendor fixtures yet — the quirks mirrored from the docs are pinned in the simulator docs, so if a vendor changes casing/fields, capture fixtures and update the docs + sim together.
