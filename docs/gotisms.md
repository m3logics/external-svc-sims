# GotiSMS Simulator (`/gotisms`)

Detailed reference for developers and AI agents working on the GotiSMS simulator in `ext-svc-sims`.

Mirrors the public contracts of `https://api.gotisms.com`. Upstream docs: <https://gotisms.com/docs/sms-api>. **The simulator never calls GotiSMS or any external vendor API** — all state is in local D1 and nothing leaves the Worker except simulated SMS inbox responses.

---

## For AI agents — read this first

**Hard rules**

1. **No upstream calls.** Never `fetch` `api.gotisms.com` or any vendor URL from Worker code. All SMS/OTP "delivery" is stored in D1.
2. **Fake credentials only.** The seeded Bearer key (`gs_live_sim_ess_0001`) is public/fake. Never add real API keys, phone numbers you care about, or PII beyond test values.
3. **Money is integer poisha, never floats.** All minor amounts are stored as `INTEGER` columns and serialized in API/UI as **strings** (`"40"` = ৳0.40). Never use JS floating point for balances or rates, and never return bare numbers for `*Minor` fields in the public API.
4. **Keep the documented response envelopes and error shapes.** Public docs leave some response envelopes unspecified (campaign/scheduled lists, reports, preview, failures, CI endpoint); the shapes in this doc are the sim contract (`{campaigns:[...]}`, `{scheduled:[...]}`, `{from,to,campaigns:[...]}`, `{messages:[...],nextCursor}`, `{batchId,failures:[...]}`, `{messages:[...]}`). Error envelope is `{ statusCode, error, message, fields? }`. Changing any of these is a contract change: update code, the info page notes (`gotisms.get("/")`), `scripts/smoke.mjs`, and this doc together.
5. **Auth/rate-limit middleware is mounted on `/api/*`.** New API routes registered under `/api/...` automatically get the rate-limit headers + Bearer key auth as long as they are declared before the catch-all `gotisms.all("/api/*", ...)`. Routes outside `/api/*` (info page, `__inbox`, `__api/messages`, `__api/wallet/reset`) implement their own gate via `requireAdminBasic`/`requireAdminBearer`.
6. **Balance reset is admin-only maintenance.** `POST /gotisms/__api/wallet/reset` (Bearer `ADMIN_TOKEN`) and `POST /__admin/reset-wallet` (Basic `ADMIN_TOKEN`) call `resetSeededWallet(env)` to restore the seeded account (`SEEDED_CUSTOMER_ID`) wallet to `SEEDED_WALLET_AVAILABLE_MINOR` (49920) available / 0 reserved (upsert; threshold preserved on existing rows; other wallets untouched). Never expose reset under `/api/*` or the merchant Bearer key. It changes wallet balances only — batches, messages, pending campaigns, and idempotency entries are not cleared.
7. **Views:** edit `src/views/gotisms-inbox.eta` (never `src/views/generated.ts`; it is precompiled by `scripts/build-views.mjs`). `npm run build:views` regenerates it; `predev`/`predeploy`/`pretypecheck` do it automatically. No JSX, no includes/layouts, shared CSS arrives via `it.css`.
8. **Always verify:** `npm run typecheck && npm run smoke` with `npm run dev` running locally (start local D1 initialized + seeded). `SMOKE_CRON=1` (default on localhost) also exercises the ~13s cron campaign approve/reject flow.

**Where things live**

| Concern | File |
|---|---|
| All GotiSMS API routes, validation, ledger/DLR/jobs, inbox UI, CI endpoint, balance reset helper | `src/sims/gotisms.ts` |
| Tables/indexes | `src/db/schema.sql` (`api_keys`, `gotisms_wallets`, `gotisms_senders`, `gotisms_rates`, `gotisms_batches`, `gotisms_messages`, `gotisms_idempotency`) |
| Seeded key, wallet, senders, rates | `src/db/seed.sql` (`vendor='gotisms'` rows + gotisms tables) |
| Inbox UI template | `src/views/gotisms-inbox.eta` (+ CSS/status pills in `src/views/ui.ts`) |
| Sim info page + behavior notes | `gotisms.get("/")` handler in `src/sims/gotisms.ts` (renders `src/views/sim-info.eta`) |
| Admin dashboard (credentials, wallet, batches, staging maintenance / reset button) | `src/admin.ts` (`src/views/admin.eta`) |
| Cron dispatch | `src/jobs.ts` → `runGotismsJobs()` in `src/sims/gotisms.ts`; lazy DLR calls in handlers |
| Admin auth helpers | `src/lib/auth.ts` (`requireAdminBasic`, `requireAdminBearer`) |
| Mount point | `src/index.ts` → `app.route("/gotisms", gotisms)` |
| E2E assertions | `scripts/smoke.mjs` (`[gotisms]` + `[cron]` + `[admin]` sections) |

---

## At a glance

| Item | Value |
|---|---|
| Mount prefix | `/gotisms` (Hono sub-app `gotisms`, `strict: false`) |
| Local base URL | `http://127.0.0.1:8787/gotisms` |
| Live staging base URL | `https://ess.mrmeaow.workers.dev/gotisms` |
| API auth | `Authorization: Bearer <api key>` on every `/gotisms/api/*` route |
| Seeded API key | `gs_live_sim_ess_0001` → customer `11111111-2222-4333-8444-555555555555` |
| State tables | `gotisms_wallets`, `gotisms_senders`, `gotisms_rates`, `gotisms_batches`, `gotisms_messages`, `gotisms_idempotency` (+ `api_keys`) |
| Info page | `GET /gotisms` (HTML, no auth) |
| Human inbox | `GET /gotisms/__inbox` (HTML Eta, HTTP Basic `ADMIN_TOKEN`) |
| CI/OTP fetch | `GET /gotisms/__api/messages` (Bearer `ADMIN_TOKEN`) |
| Balance reset | `POST /gotisms/__api/wallet/reset` (Bearer `ADMIN_TOKEN`) and `/__admin` "Reset GotiSMS balance" button (`POST /__admin/reset-wallet`, Basic) — restores seeded account to 49,920 poisha available / 0 reserved |
| Cron | `* * * * *` → `runGotismsJobs` (plus lazy `progressDlrs` on reads) |
| Exports from `src/sims/gotisms.ts` | `gotisms` (Hono), `progressDlrs`, `runGotismsJobs`, `resetSeededWallet`, `SEEDED_CUSTOMER_ID`, `SEEDED_WALLET_AVAILABLE_MINOR`, `SEEDED_WALLET_LOW_BALANCE_THRESHOLD_MINOR`, type `BatchRow` |

### Source map (`src/sims/gotisms.ts`)

| Symbol / block | Role |
|---|---|
| `CATEGORIES` | `["transactional", "otp", "promotional"]` |
| `MAX_RECIPIENTS = 1000`, `MAX_MESSAGE_LEN = 1000`, `SEGMENT_LEN = 160` | Validation / pricing constants |
| `DELIVER_DELAY_MS = 5000` | Delay before `sent → delivered` DLR flip |
| `CAMPAIGN_APPROVE_DELAY_MS = 12_000` | Pending campaign auto-approval delay |
| `SCHEDULE_MIN_AHEAD_MS = 60_000`, `SCHEDULE_MAX_AHEAD_MS = 90 days` | Scheduled send bounds |
| `RATE_LIMIT_PER_MIN = 300` | Fixed-window per-IP limit |
| `SEEDED_CUSTOMER_ID` (`11111111-…-5555`), `SEEDED_WALLET_AVAILABLE_MINOR = 49920`, `SEEDED_WALLET_LOW_BALANCE_THRESHOLD_MINOR = 10000` | Seed defaults + balance-reset target |
| `OPERATOR_PREFIXES` | `013`/`017`→grameenphone, `018`→robi, `016`→airtel, `019`→banglalink, `015`→teletalk; others `other` |
| `gsError` / `validationError` | Error envelope builders |
| `parseJsonObject` | JSON object body parser (returns null on invalid/non-object JSON) |
| `normalizeMsisdn` | Normalizes `017…` / `88017…` / `+88017…` to `8801XXXXXXXXX` + infers operator |
| `segmentsFor` | `max(1, ceil(message.length / 160))` |
| `encodeCursor` / `decodeCursor` | Opaque base64url cursor encoding `createdAt:id` |
| `parseReportRange` | `from`/`to` `YYYY-MM-DD` parsing + ≤92-day validation |
| `getWallet`, `walletResponse`, `loadRates`, `rateError` | Wallet fetch, shared public wallet JSON shape, rate config helpers |
| `resetSeededWallet(env)` | Admin maintenance: upserts seeded account wallet to 49920 available / 0 reserved and returns the row |
| `planRecipients` | Pure planning: dedupe, invalid/DND rejects, masking routing/pricing, fallback `notice` |
| `validateSendRequest` | Shared validation for send/campaign/scheduled bodies |
| `buildMessageStatements` | Creates `gotisms_messages` rows (`mode: "send"` or `"queued"`) |
| `mapResultsForApi` | Maps `PlanResult[]` to public `results` items |
| `progressDlrs(db, now)` | Flips due `sent → delivered`, releases reserved funds |
| `executeScheduledBatch` / `processDueScheduled` | Scheduled execution at `run_at` |
| `processPendingCampaigns` | Campaign auto-approve / REJECTME-reject |
| `runGotismsJobs(env, now)` | Cron entrypoint for all GotiSMS background work |
| `takeRateLimit` + `rateBuckets` | Per-isolate fixed-window rate limiter |
| `gotisms` | Hono sub-app with all routes |

---

## Shared runtime conventions

- Bindings: `c.env.DB` (D1), `c.env.ADMIN_TOKEN` (secret; admin surfaces fail closed `503` when unset). Middleware sets `customerId` in Hono Variables (`src/types.ts` `AppEnv`).
- Timestamps in D1 are **epoch milliseconds**; API outputs use ISO 8601 strings via `iso(ms)` (or `null`), UI uses `fmtDateTime(ms)` UTC `"YYYY-MM-DD HH:MM:SS"`. Date-range query params use calendar dates `YYYY-MM-DD` interpreted as **UTC**.
- `fieldStr` (`src/lib/http.ts`) coerces values to strings; used for form parsing in PayStation and by requirement checks here.
- Views are Eta templates precompiled by `npm run build:views` into `src/views/generated.ts`. Never edit `generated.ts`.
- Admin gates live in `src/lib/auth.ts`; token checks hash with SHA-256 then compare in constant time.

---

## Auth, rate limiting & admin surfaces

### Bearer API-key middleware (`gotisms.use("/api/*", ...)`)

Runs for **every** `/api/*` request (including unknown routes and failed auth) in this order:

1. **Rate limit (best-effort, per Workers isolate):**
   - Key: `cf-connecting-ip` header, or `"local"` when absent (local dev / tests).
   - Fixed window starts at the first request for that IP: `bucket = { start: now, count: 0 }`; each request increments `count`; window resets when `now - start >= 60000`.
   - `remaining = max(0, 300 - count)`; `resetSec = max(1, ceil((start + 60000 - now) / 1000))`; allowed while `count <= 300`.
   - Headers set on every `/api/*` response (success and error alike): `X-RateLimit-Limit: 300`, `X-RateLimit-Remaining: <remaining>`, `X-RateLimit-Reset: <resetSec>`.
   - Over limit → HTTP 429, body `{"statusCode":429,"error":"Too many requests","message":"Wait for X-RateLimit-Reset seconds, then retry."}`.
   - Map cleanup when `rateBuckets.size > 2000`: removes entries whose window has elapsed. State is in-memory per isolate — **not globally shared** across edges/isolates, and resets on redeploy/eviction; documented as best-effort.
2. **API key auth:**
   - Reads `Authorization` header with `/^Bearer\s+(.+)$/i`; missing token → 401 `{"statusCode":401,"error":"Unauthorized","message":"Invalid API key"}` (HTTP 401).
   - Looks up `api_keys WHERE vendor='gotisms' AND key = token AND enabled = 1`; unknown/disabled/missing `customer_id` → same 401.
   - Sets `c.set("customerId", key.customer_id)` and proceeds.
3. **Unknown `/api/*` route after auth:** the catch-all `gotisms.all("/api/*", ...)` returns HTTP 404 JSON `{"statusCode":404,"error":"Not found","message":"No such endpoint"}`. Unauthenticated unknown API routes get 401 before 404 (middleware returns first).

### Seeded key & account

| Key (bearer) | customer_id | label |
|---|---|---|
| `gs_live_sim_ess_0001` | `11111111-2222-4333-8444-555555555555` | GotiSMS sim test key |

All `/api/*` operations are scoped to the key's `customer_id`. (Public API has no endpoint for rotating keys or managing IP whitelists — not implemented; see [Known limitations](#known-limitations--non-goals).)

### Admin surfaces

Both use the `ADMIN_TOKEN` Worker secret (fail closed `503` when unset; `src/lib/auth.ts`):

- **`GET /gotisms/__inbox`** — **HTTP Basic**, any username, password = `ADMIN_TOKEN`. Unauthenticated/wrong → 401 with `WWW-Authenticate: Basic realm="ext-svc-sims"`. Renders `pages.gotismsInbox` (`src/views/gotisms-inbox.eta`). Not scoped to one customer (shows all messages in the instance).
- **`GET /gotisms/__api/messages`** — **Bearer** `Authorization: Bearer <ADMIN_TOKEN>`. Missing/wrong → 401 JSON `{"statusCode":401,"error":"Unauthorized","message":"Missing or invalid admin token"}`. Not customer-scoped; intended for CI OTP assertions.
- **`POST /gotisms/__api/wallet/reset`** — **Bearer** `Authorization: Bearer <ADMIN_TOKEN>` (same Bearer errors; 401 on missing/wrong token, 503 if the secret is unset). Restores the seeded account's wallet via `resetSeededWallet` and returns `{ reset: true, ...walletShape }` HTTP 200. Not under `/api/*`: no rate-limit headers and merchant API keys are not accepted.

`ADMIN_TOKEN` itself is never returned by any endpoint; `/__admin` shows the seeded fake credentials (`api_keys` rows), not the admin secret.

---

## Data model

Schema lives in `src/db/schema.sql`. Inspect local state:

```bash
npx wrangler d1 execute sims --local --command "SELECT * FROM gotisms_batches ORDER BY created_at DESC LIMIT 10"
npx wrangler d1 execute sims --local --command "SELECT msisdn, status, charged_minor, deliver_at, delivered_at FROM gotisms_messages ORDER BY created_at DESC LIMIT 20"
npx wrangler d1 execute sims --local --command "SELECT * FROM gotisms_wallets"
```

### `api_keys` (shared with PayStation)

`vendor='gotisms'`, `key` = bearer token, `secret` NULL, `customer_id` = account id, `label`, `enabled` (1 = active), `created_at`. PK `(vendor, key)`.

### `gotisms_wallets`

| Column | Notes |
|---|---|
| `customer_id` | PK |
| `available_minor` | spendable poisha (INTEGER) |
| `reserved_minor` | held poisha for accepted/in-flight sends and pending campaigns (INTEGER) |
| `low_balance_threshold_minor` | default `10000` (৳100) |
| `credit_limit_minor` | nullable; always `NULL` in seed/API (`creditLimitMinor: null`) |

Seed: customer `1111…5555`, `available_minor=49920`, `reserved_minor=0`, threshold `10000`. Admin **balance reset** (`resetSeededWallet`) upserts this seeded account back to `available_minor=49920, reserved_minor=0` (on conflict it updates only those two balances, preserving threshold/credit); other wallets are untouched.

### `gotisms_senders`

| Column | Notes |
|---|---|
| `customer_id` + `value` | composite PK; `value` is the `senderId` used in requests |
| `label` | display label |
| `masked` | `0` / `1` |
| `allowed_networks` | comma-separated operator names; `NULL` = all networks |

Seed: `NON-MASKING` (label `Default Non-Masking`, masked 0, networks NULL), `GOTITEST` (masked 1, `grameenphone,robi`), `ACMETRADE` (masked 1, `grameenphone,robi,airtel,banglalink`).

### `gotisms_rates`

| Column | Notes |
|---|---|
| `id` | INTEGER PK AUTOINCREMENT; `/api/pricing` returns rows `ORDER BY id ASC` |
| `category` | `otp` \| `transactional` \| `promotional` |
| `masked` | `0` / `1` |
| `label` | display label |
| `rate_minor` | poisha per 160-char segment |
| unique | `(category, masked)` |

Seed (insertion order = `/api/pricing` order): otp/0 `50` "OTP non-masking", transactional/0 `40` "Transactional non-masking", promotional/1 `25` "Promotional masking", otp/1 `60` "OTP masking", transactional/1 `45` "Transactional masking", promotional/0 `30` "Promotional non-masking".

### `gotisms_batches`

One row per send request (immediate, scheduled, or campaign).

| Column | Notes |
|---|---|
| `id` | TEXT UUID PK |
| `customer_id` | account id |
| `kind` | `send` \| `scheduled` \| `campaign` |
| `title` | nullable string |
| `category` | `transactional` \| `otp` \| `promotional` (campaign always `promotional`) |
| `sender_id` | sender `value` |
| `message` | raw message text |
| `recipients_json` | JSON array of original recipient strings |
| `status` | `send`: `sent`; `scheduled`: `scheduled` → `sent` \| `failed` \| `cancelled`; `campaign`: `pending` → `sent` \| `rejected` \| `cancelled` |
| `accepted`, `rejected` | planned counts: set when messages are created (send/scheduled execution) or at campaign submission (campaign); scheduled pending rows have 0/0 |
| `charged_minor` | total charged for accepted messages (set at send/execution/approval; `0` while campaign pending) |
| `reserved_minor` | amount currently held for this batch (released as messages are delivered; zeroed on cancel/reject) |
| `notice` | fallback notice / failure / rejection reason, nullable |
| `run_at` | epoch ms: scheduled execution time, or campaign auto-approval time (`created_at + 12s`) |
| `executed_at` | epoch ms when executed/failed/rejected; `NULL` while pending/scheduled/cancelled |
| `created_at`, `updated_at` | epoch ms |

Indexes: `idx_gotisms_batches_customer_created(customer_id, created_at)`, `idx_gotisms_batches_due(status, kind, run_at)`.

### `gotisms_messages`

One row per deduped recipient outcome (message instances for accepted recipients; rejection records for rejected ones).

| Column | Notes |
|---|---|
| `id` | TEXT UUID PK |
| `batch_id` | batch id (no FK constraint) |
| `customer_id` | account id |
| `msisdn` | normalized `8801XXXXXXXXX`, or raw trimmed input for invalid numbers (used in rejection rows) |
| `operator` | `grameenphone` \| `robi` \| `airtel` \| `banglalink` \| `teletalk` \| `other` \| `null` (invalid numbers) |
| `sender_id`, `category`, `title`, `message` | copied from request/batch at creation |
| `status` | `queued` \| `sent` \| `delivered` \| `rejected` |
| `supplier_status` | `SUCCESS` for accepted messages once sent/delivered (`NULL` while queued or rejected) |
| `charged_minor` | cost for accepted messages (poisha); `0` for rejected |
| `segments` | computed segment count |
| `detail` | rejection reason (`Invalid number`, `Number is on the DND list`, `Masking is not available for this network`) or `NULL` |
| `deliver_at` | epoch ms when DLR should flip `sent → delivered`; `NULL` for rejected, queued, and `…9999` accepted messages (stays `sent` forever) |
| `delivered_at` | epoch ms set when flipped to `delivered` |
| `created_at` | epoch ms |

Indexes: `idx_gotisms_messages_batch(batch_id)`, `idx_gotisms_messages_customer_created(customer_id, created_at)`, `idx_gotisms_messages_due(status, deliver_at)`.

### `gotisms_idempotency`

| Column | Notes |
|---|---|
| `customer_id` + `idem_key` | composite PK (`Idempotency-Key` header on `/api/messages/send`, trimmed; empty header treated as absent) |
| `response_json` | full JSON response originally returned |
| `created_at` | epoch ms; cron deletes rows older than 7 days |

---

## Business rules & ledger

### Phone normalization & operators (`normalizeMsisdn`)

- Input trimmed; spaces, dashes, parentheses stripped; optional leading `+` removed.
- If result is 13 digits starting with `880` → `local = "0" + digits.slice(3)`; otherwise `local = digits`.
- Valid iff `local` matches `/^01[3-9]\d{8}$/` (11 digits). Invalid → `{ ok: false, error: "Invalid number" }`, response stores the raw trimmed string as `msisdn`, `operator: null`, `status: "rejected"`, `chargedMinor: "0"`.
- Normalized `msisdn = "880" + local.slice(1)` → always `8801XXXXXXXXX` (13 digits).
- Operator from `local.slice(0,3)` via `OPERATOR_PREFIXES` (`013`/`017` grameenphone, `018` robi, `016` airtel, `019` banglalink, `015` teletalk; else `other`).
- Dedupe: recipients are processed in input order; a `seen` set keyed by normalized `msisdn` (valid) or `invalid:<raw>` (invalid) skips later duplicates. `accepted`/`rejected`/`results`/cost all reflect the deduped list, so `results.length <= recipients.length`.

### Segments & cost

- `segments = max(1, Math.ceil(message.length / 160))` (JS string length; note UTF-16 code units — Bengali/emoji characters count as their `.length`).
- Cost per accepted recipient = `rate_minor × segments`, where the rate is chosen by the routing rules below.
- Rejected recipients cost `0`.

### Routing, masking & pricing (`planRecipients`)

Order per deduped recipient (input order preserved):

1. Normalize phone. Invalid → reject detail `Invalid number` (operator `null`).
2. **Magic DND:** if normalized `msisdn` ends with `0000` → reject detail `Number is on the DND list` (operator known, charged 0). (Checked before masking.)
3. Determine rate key (`"${category}:${masked ? 1 : 0}"`):
   - **Unmasked sender** (`masked === 0`): always uses `category:0`.
   - **Masked sender** (`masked === 1`): `allowed = new Set(allowed_networks.split(","))`, or all networks if `allowed_networks === null`.
     - `category === "promotional"`: on an allowed network → `promotional:1`; otherwise **reject** detail `Masking is not available for this network` (promotional messages are never switched to non-masking).
     - `category` is `transactional` or `otp`: on an allowed network → `<category>:1`; otherwise use `<category>:0` (non-masking fallback) and increment the batch fallback counter.
4. Accepted → `{ msisdn, operator, status: "accepted", chargedMinor: rate * segments, rateMinor: rate, segments, detail: null }`.

Batch-level output:

- `accepted`, `rejected` counts; `totalCost = sum(chargedMinor)`.
- `notice`: if fallback count > 0 → exact string
  `"${n} recipient${n === 1 ? "" : "s"} sent as non-masking because masking is unavailable on their network"`; otherwise `null`.
- `rateError(rates, category, sender)` is checked before planning in mutate endpoints: masked sender needs `promotional:1` (promo) or both `<category>:1` and `<category>:0` (non-promo); unmasked needs `<category>:0`. Missing → HTTP 409 `{"statusCode":409,"error":"Refused","message":"No rate configured for this sender and category"}`. `planRecipients` throws if a selected rate is missing, so keep `rateError` in sync with any new routing logic.
- `/api/pricing/preview` reuses this exact logic with supplied `msisdns` (dedupe/DND/masking fallback included) so preview and send cannot disagree.

### Message & batch lifecycles

**Message statuses** (`gotisms_messages.status`):

| Status | Meaning | Entered when |
|---|---|---|
| `queued` | Campaign submitted, awaiting operator approval; not visible in inbox/CI fetch; `supplier_status` NULL, `deliver_at` NULL | Campaign submission for accepted recipients |
| `sent` | Accepted by "network"; awaiting DLR | Immediate send / scheduled execution at insert (with `deliver_at = createdAt + 5000ms` unless msisdn ends `9999` → `deliver_at = NULL`), or campaign approval for queued rows (sets `supplier_status='SUCCESS'`, `deliver_at = now + 5000ms` unless `…9999` → NULL) |
| `delivered` | DLR received | `progressDlrs` when `status='sent'`, `deliver_at IS NOT NULL`, `deliver_at <= now` (sets `delivered_at = now`) |
| `rejected` | Refused pre-send (invalid/DND/masking unavailable) | Message row creation at send/scheduled execution/campaign submission; `charged_minor=0`, `deliver_at IS NULL`, `supplier_status IS NULL`, `detail` set |

**Batch statuses by kind**:

| Kind | Status flow |
|---|---|
| `send` | Created as `sent` (immediate execution; messages created in `send` mode) |
| `scheduled` | Created `scheduled` (no messages, no wallet movement) → at `run_at <= now` cron: either `sent` (messages created, wallet charged/held) or `failed` (notice explains: insufficient balance / sender missing / rate error / bad stored recipients) ; user `DELETE` while `scheduled` → `cancelled` |
| `campaign` | Created `pending` (estimate held, accepted messages `queued`) → at `run_at <= now` cron: message contains `/rejectme/i` → `rejected` (full refund, notice `Campaign rejected by operator (magic REJECTME)`, queued rows deleted) else → `sent` (`charged_minor = reserved_minor`, queued rows flipped to `sent`, `executed_at` set) ; user `DELETE` while `pending` → `cancelled` (full refund, queued rows deleted) |

Note on cancel/reject cleanup: both `DELETE .../campaign-requests/:id` and the REJECTME path delete only rows `WHERE batch_id = ? AND status = 'queued'`. Pre-send `rejected` message rows created for that campaign (if any) are left in `gotisms_messages` and can appear as `rejected` items in `/gotisms/__inbox` and `/gotisms/__api/messages` for that batch. Keep this in mind when filtering/inspecting; reports for campaigns only include batches with status `sent`/`failed`, so cancelled/rejected campaigns don't show in reports.

### Wallet ledger (poisha)

`totalMinor = availableMinor + reservedMinor`. In the send response, `chargedMinor` and `reservedMinor` are both the accepted total at send time (mirrors the public docs example: charged while the cost is also held until delivery).

| Event | `available_minor` | `reserved_minor` | Batch fields | Message rows |
|---|---|---|---|---|
| Immediate send, accepted total `C` | `-C` | `+C` | created `status='sent'`, `charged_minor=C`, `reserved_minor=C` | `mode="send"`: accepted → `sent` cost; rejected → `rejected` 0 |
| Campaign submit, estimate `C` | `-C` | `+C` | `status='pending'`, `charged_minor=0`, `reserved_minor=C`, `run_at=now+12s` | `mode="queued"`: accepted → `queued` planned cost; rejected → `rejected` 0 |
| Campaign approve | unchanged | unchanged | `status='sent'`, `charged_minor = reserved_minor` (=C), `executed_at=now`, `updated_at=now` | queued → `sent` (+`supplier_status='SUCCESS'`, `deliver_at` rules) |
| Campaign reject (`REJECTME`) | `+held` | `-held` | `status='rejected'`, `reserved_minor=0`, `notice` set, `updated_at=now` | queued rows deleted; pre-rejected rows remain |
| Campaign cancel (`DELETE` pending) | `+held` | `-held` | `status='cancelled'`, `reserved_minor=0`, `updated_at=now` | queued rows deleted |
| Scheduled submit | none | none | `status='scheduled'`, accepted/rejected/charged/reserved `0`, `run_at=scheduledAt`, no messages | none |
| Scheduled run success `C` | `-C` | `+C` | `status='sent'`, accepted/rejected set, `charged_minor=C`, `reserved_minor=C`, `notice`, `executed_at`/`updated_at=now` | created in `mode="send"` |
| Scheduled run failure | none | none | `status='failed'`, `notice` reason, `executed_at`/`updated_at=now` | none |
| Scheduled cancel while `scheduled` | none | none | `status='cancelled'`, `updated_at=now` | none |
| DLR (`progressDlrs`) per delivered message cost `c` | none | `-c` (batch/customer floors at 0) | `reserved_minor = MAX(0, reserved_minor - sum_c)`, `updated_at=now` | `delivered`, `delivered_at=now` |

Notes:

- Insufficient balance checks happen at immediate send (`available < totalCost`), campaign submission (`available < estimate`), and scheduled execution (`available < totalCost`). All return HTTP 409 `error:"Refused"` with message `Insufficient balance: need <n> poisha, have <m> available` (scheduled failure stores a variant as `notice`: `Insufficient balance at scheduled time: need <C> poisha, have <available> available`).
- Accepted messages ending `9999` never get `deliver_at`; their cost stays reserved indefinitely (for that batch/customer). `progressDlrs` never releases it, by design.
- Rejected messages carry `charged_minor = 0`, so they don't affect reserve release math.
- `progressDlrs(db, now)` is exported and called:
  1. Lazily at the start of `GET /api/wallet`, `GET /api/reports/campaigns`, `GET /api/reports/transactional`, `GET /gotisms/__inbox`, `GET /gotisms/__api/messages` (so polling sees DLRs within ~5s even between cron ticks).
  2. From cron via `runGotismsJobs(env, now)`.
  It selects `status='sent' AND deliver_at IS NOT NULL AND deliver_at <= ? ORDER BY deliver_at ASC LIMIT 200`, then in one `db.batch(...)` marks each due message `delivered` (guarded `AND status='sent'`), decrements affected `gotisms_batches.reserved_minor` and `gotisms_wallets.reserved_minor` with `MAX(0, ...)`, sets batch `updated_at=now`.

---

## Endpoint contracts

All API responses are JSON. Every `/gotisms/api/*` route is wrapped by the rate-limit + Bearer auth middleware above. Error envelope everywhere (including validation):

```json
{ "statusCode": 400, "error": "Validation failed", "message": "Please correct the highlighted fields", "fields": { "recipients": "Add at least one recipient" } }
```

`fields` is present only when there is at least one validation field. Validation failures use HTTP 400; `401` for auth; `404` unknown records; `409` intentional refusals; `429` rate limit.

### POST `/gotisms/api/messages/send`

Immediate transactional/OTP send. Promotional category is refused (`409`).

**Headers:** `Authorization: Bearer <key>` required; optional `Idempotency-Key` (trimmed; empty = absent).

**Body (JSON object):** parse failure or non-object → HTTP 400 validation envelope `{"statusCode":400,"error":"Validation failed","message":"Please correct the highlighted fields"}` (no `fields`).

**Idempotency check (before validation):** if `Idempotency-Key` present and a row exists in `gotisms_idempotency` for `(customerId, key)` → immediately return the stored `response_json` as HTTP 200 with headers `Content-Type: application/json; charset=UTF-8` and `Idempotent-Replayed: true`. No re-send/re-charge; original request body is not re-validated.

**Validation (`validateSendRequest`, no schedule):**

| Field | Required | Rules & exact `fields` messages |
|---|---|---|
| `recipients` | yes | Array of strings, 1–1000 items. Missing/not array/empty → `"Add at least one recipient"`; >1000 → `"At most 1000 recipients are allowed"`; non-string element → `"Recipients must be strings"` |
| `message` | yes | string, 1–1000 chars. Empty/missing → `"Message is required"`; >1000 → `"Message must be at most 1000 characters"` |
| `title` | no | if present and non-null must be a string else `"Title must be a string"` |
| `senderId` | yes | trimmed string; must exist in `gotisms_senders` for this customer → else `"Choose a sender ID"` |
| `category` | yes | one of `transactional`, `otp`, `promotional` → else `"Category must be transactional, otp, or promotional"` |

All validation failures are collected into one HTTP 400 response.

**Then, in order:**

1. `category === "promotional"` → HTTP 409 `{"statusCode":409,"error":"Refused","message":"Promotional messages must be submitted via /api/messages/campaign-requests"}`.
2. `rateError` → 409 (see above).
3. `planRecipients` computes results/cost/notice.
4. Wallet missing → 500 `{"statusCode":500,"error":"Internal server error","message":"Wallet not found for this account"}`; `available_minor < totalCost` → 409 `Refused` with `Insufficient balance: need <n> poisha, have <m> available`.
5. Single `env.DB.batch([...])`:
   - `INSERT gotisms_batches` (`kind='send'`, `status='sent'`, `accepted`, `rejected`, `charged_minor=totalCost`, `reserved_minor=totalCost`, `notice`, `run_at=NULL`, `executed_at=now`, `created_at=now`, `updated_at=now`, `recipients_json=JSON.stringify(body.recipients)`);
   - `INSERT gotisms_messages` per result (`mode="send"`: accepted → `status='sent'`, `supplier_status='SUCCESS'`, `charged_minor=cost`, `deliver_at = now+5000` unless msisdn ends `9999` → NULL; rejected → `status='rejected'`, `supplier_status=NULL`, `charged_minor=0`, `detail`, all `deliver_at=NULL`; all `delivered_at=NULL`, `created_at=now`);
   - `UPDATE gotisms_wallets SET available_minor = available_minor - ?, reserved_minor = reserved_minor + ?`;
   - if `Idempotency-Key`: `INSERT OR REPLACE INTO gotisms_idempotency (customer_id, idem_key, response_json, created_at)` with the JSON of the response below.

**Success response (HTTP 200):**

```json
{
  "batchId": "b69d54be-1db3-4790-9177-537e40c63800",
  "title": "Order 48213 OTP",
  "accepted": 2,
  "rejected": 1,
  "chargedMinor": "80",
  "reservedMinor": "80",
  "results": [
    {
      "msisdn": "8801712345678",
      "operator": "grameenphone",
      "status": "accepted",
      "supplierStatus": "SUCCESS",
      "chargedMinor": "40",
      "detail": null
    },
    {
      "msisdn": "8801799990000",
      "operator": "grameenphone",
      "status": "rejected",
      "supplierStatus": null,
      "chargedMinor": "0",
      "detail": "Number is on the DND list"
    }
  ],
  "notice": null
}
```

- `title`: `null` if omitted.
- `results[].status`: `"accepted"` or `"rejected"`; accepted → `supplierStatus:"SUCCESS"`; rejected → `supplierStatus:null`, `chargedMinor:"0"`, `detail` reason.
- `notice`: fallback notice string or `null` (see routing).
- `results` order = deduped input order (accepted and rejected interleaved as they appeared).

**Example:**

```bash
curl -s -X POST "http://127.0.0.1:8787/gotisms/api/messages/send" \
  -H "Authorization: Bearer gs_live_sim_ess_0001" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-48213-otp" \
  -d '{
    "title": "Order 48213 OTP",
    "recipients": ["01712345678"],
    "senderId": "NON-MASKING",
    "message": "Your OTP is 4821",
    "category": "transactional"
  }'
```

### POST `/gotisms/api/messages/campaign-requests`

Submit a promotional campaign for operator approval. Body JSON object: `{ title?, recipients, senderId, message }` — **`category` is forced to `promotional`** (any `category` field is ignored; do not require it).

- Validation reuses `validateSendRequest` with `{ campaign: true }`: recipients/message/title/senderId rules identical to send; no `category` check; no `scheduledAt`.
- Rate check uses `category="promotional"` + supplied sender.
- `planRecipients(rates, sender, "promotional", message, recipients)`; wallet missing → 500; `available_minor < estimate` → 409 `Refused` / insufficient balance message.
- One `env.DB.batch`:
  - insert batch: `kind='campaign'`, `category='promotional'`, `status='pending'`, `accepted`, `rejected`, `charged_minor=0`, `reserved_minor=estimate`, `notice`, `run_at = now + 12000`, `executed_at=NULL`, `created_at=now`, `updated_at=now`, `recipients_json`;
  - insert messages `mode="queued"` (accepted → `status='queued'`, `supplier_status=NULL`, `deliver_at=NULL`, `charged_minor=planned cost`; rejected → `status='rejected'`, charged 0, `detail` set, `deliver_at=NULL`);
  - wallet `available -= estimate`, `reserved += estimate`.
- No `Idempotency-Key` handling for campaigns.

**Success response (HTTP 200):**

```json
{
  "batchId": "b6cc0a21-7159-4ff0-901f-ca382046dabe",
  "id": "b6cc0a21-7159-4ff0-901f-ca382046dabe",
  "title": "Eid offer",
  "status": "pending",
  "accepted": 2,
  "rejected": 0,
  "chargedMinor": "0",
  "reservedMinor": "50",
  "results": [
    { "msisdn": "8801712345678", "operator": "grameenphone", "status": "accepted", "supplierStatus": "SUCCESS", "chargedMinor": "25", "detail": null }
  ],
  "notice": null,
  "createdAt": "2026-12-18T14:25:54.877Z"
}
```

- Both `id` and `batchId` are returned (`id` matches the list item key you pass to `DELETE`).
- `results` uses the same shape as send (`mapResultsForApi`), even while the stored message rows are `queued`.
- `chargedMinor` is `"0"` while pending; `reservedMinor` is the held estimate.

### GET `/gotisms/api/messages/campaign-requests`

- Lists the customer's campaign-kind batches: `ORDER BY created_at DESC LIMIT 100` (no pagination params).
- Does **not** call `progressDlrs` (read-only status view).
- Response: `{ "campaigns": [ ... ] }` where each item is:

```json
{
  "id": "…", "batchId": "…",
  "title": "Eid offer",
  "category": "promotional",
  "senderId": "ACMETRADE",
  "message": "Eid Mubarak! 20% off all orders this week.",
  "recipients": ["01712345678", "01812345678"],
  "status": "pending",
  "accepted": 2, "rejected": 0,
  "chargedMinor": "0", "reservedMinor": "50",
  "notice": null,
  "createdAt": "2026-12-18T14:25:54.877Z",
  "executedAt": null
}
```

- `recipients` comes from `recipients_json` (parsed; fallback `[]`). `status`: `pending` \| `sent` \| `rejected` \| `cancelled`. `createdAt`/`executedAt` are ISO strings or `null`.

### DELETE `/gotisms/api/messages/campaign-requests/:id`

- Finds batch `id = :id AND customer_id = key.customer AND kind='campaign'`; missing → HTTP 404 `{"statusCode":404,"error":"Not found","message":"No such campaign request"}`.
- Not `pending` → HTTP 409 `{"statusCode":409,"error":"Refused","message":"Only pending campaign requests can be cancelled (current status: <status>)"}`.
- On success (`pending`): `env.DB.batch`:
  - `UPDATE gotisms_batches SET status='cancelled', reserved_minor=0, updated_at=now WHERE id=? AND status='pending'`;
  - `DELETE FROM gotisms_messages WHERE batch_id=? AND status='queued'` (pre-send `rejected` rows, if any, remain);
  - `UPDATE gotisms_wallets SET available_minor = available_minor + <held>, reserved_minor = MAX(0, reserved_minor - <held>) WHERE customer_id=?` where `held` is the batch's `reserved_minor` snapshot.
- Response HTTP 200: `{"id":"…","status":"cancelled"}`.
- **Race note:** the refund uses the snapshot `batch.reserved_minor` read before the batch statements; cron approving the campaign concurrently after the status check is theoretically possible in this simulator (single-user staging assumption). Don't cancel after approval is expected; status becomes `sent` then `DELETE` returns 409.

### POST `/gotisms/api/messages/scheduled`

Schedule a later send. Body JSON object: send-like body plus `scheduledAt` (ISO instant string). `category` may be `transactional`, `otp`, or `promotional` (per public docs example — allowed here).

- Validation `validateSendRequest(c, customerId, body, { schedule: true })`: same fields as send **plus** `category` required valid (promotional allowed) and `scheduledAt`:
  - missing/not string → `fields.scheduledAt = "Scheduled time must be an ISO instant at least 1 minute ahead"`;
  - unparseable (`Date.parse` NaN) → same message;
  - `< now + 60_000` → `"Scheduled time must be at least 1 minute in the future"`;
  - `> now + 90 days` → `"Scheduled time must be at most 90 days ahead"`;
  - valid → `runAt = ms`, `scheduledAtIso = new Date(ms).toISOString()` (note `runAt` uses parsed instant; stored in `run_at`).
- `rateError` → 409 if no rate for sender/category. **No wallet check or hold at schedule time.** No messages are inserted.
- Inserts batch: `kind='scheduled'`, `status='scheduled'`, `accepted=0`, `rejected=0`, `charged_minor=0`, `reserved_minor=0`, `notice=NULL`, `run_at=runAt`, `executed_at=NULL`, `created_at/updated_at=now`, `recipients_json=JSON.stringify(data.recipients)` (sender/category/message/title/customer as provided).
- Response HTTP 200:

```json
{
  "id": "<uuid>",
  "batchId": "<uuid>",
  "title": "Later",
  "status": "scheduled",
  "scheduledAt": "2026-12-18T15:26:18.091Z",
  "createdAt": "2026-12-18T14:26:18.103Z"
}
```

### GET `/gotisms/api/messages/scheduled`

- Lists all `kind='scheduled'` batches for the customer regardless of status (`scheduled`/`sent`/`failed`/`cancelled`), `ORDER BY created_at DESC LIMIT 100`. Does not run `progressDlrs`.
- Response `{ "scheduled": [ ... ] }` with each item:

```json
{
  "id": "…", "batchId": "…",
  "title": "Later",
  "status": "scheduled",
  "category": "transactional",
  "senderId": "NON-MASKING",
  "message": "Scheduled hi",
  "recipients": ["01712345678"],
  "scheduledAt": "2026-12-18T15:26:18.091Z",
  "createdAt": "2026-12-18T14:26:18.103Z",
  "executedAt": null,
  "accepted": 0, "rejected": 0,
  "chargedMinor": "0", "reservedMinor": "0",
  "notice": null
}
```

- `scheduledAt` is `iso(run_at)`, `createdAt` is `iso(created_at)`, `executedAt` is `iso(executed_at)` (null until executed/failed). After execution, `accepted`/`rejected`/`chargedMinor`/`reservedMinor`/`notice` reflect the resulting batch.

### DELETE `/gotisms/api/messages/scheduled/:id`

- Finds batch `id = :id AND customer_id = key.customer AND kind='scheduled'`; missing → 404 `{"statusCode":404,"error":"Not found","message":"No such scheduled send"}`.
- Status must be `scheduled`; otherwise 409 `{"statusCode":409,"error":"Refused","message":"Only scheduled sends that have not run can be cancelled (current status: <status>)"}`.
- Updates `status='cancelled', updated_at=now` (guarded `AND status='scheduled'`); no wallet movement (none was held).
- Response HTTP 200: `{"id":"…","status":"cancelled"}`.

### GET `/gotisms/api/wallet`

Calls `progressDlrs(c.env.DB, Date.now())` first (so due DLRs release reserve before reporting). Missing wallet → 500 `Internal server error` / `Wallet not found for this account`. Response HTTP 200:

```json
{
  "customerId": "11111111-2222-4333-8444-555555555555",
  "availableMinor": "49920",
  "reservedMinor": "0",
  "totalMinor": "49920",
  "creditLimitMinor": null,
  "lowBalanceThresholdMinor": "10000",
  "isLow": false
}
```

- All `*Minor` fields are decimal **strings** (poisha). `totalMinor = String(available_minor + reserved_minor)`. `creditLimitMinor` is `null` (column stays NULL) or string if ever set. `isLow = available_minor <= low_balance_threshold_minor`.

### GET `/gotisms/api/pricing`

Response HTTP 200: `{ "rates": [ { "category": "otp", "masked": false, "label": "OTP non-masking", "rateMinor": "50" }, … ] }` — all rows from `gotisms_rates` ordered by `id ASC` (seed order: otp/0 50, transactional/0 40, promotional/1 25, otp/1 60, transactional/1 45, promotional/0 30). `masked` is boolean; `rateMinor` string.

### POST `/gotisms/api/pricing/preview`

Body JSON object `{ message, category, senderId, msisdns? }`.

Validation (HTTP 400 with `fields`):
- `message`: required non-empty string ≤1000 (`"Message is required"` / `"Message must be at most 1000 characters"`).
- `category`: in `CATEGORIES` (`"Category must be transactional, otp, or promotional"`).
- `senderId`: present + owned by customer (`"Choose a sender ID"`).
- `msisdns` optional: if present & non-null, must be array (`"msisdns must be an array of phone numbers"`), all strings (`"msisdns must be strings"`), ≤1000 items (`"At most 1000 numbers are allowed"`).

After validation: unparseable/non-object body → 400 validation without fields. `loadRates` + `rateError` (409 if missing). `segments = segmentsFor(message)`, `masked = sender.masked === 1`.

- **With `msisdns`** → `planRecipients(rates, sender, category, message, msisdns)`; response HTTP 200:

```json
{
  "segments": 1,
  "category": "transactional",
  "senderId": "NON-MASKING",
  "masked": false,
  "results": [
    { "msisdn": "8801712345678", "operator": "grameenphone", "status": "accepted", "rateMinor": "40", "chargedMinor": "40", "detail": null }
  ],
  "accepted": 1, "rejected": 0,
  "totalMinor": "40",
  "notice": null
}
```

  Uses the same dedupe/DND/masking-fallback calculation as send. Note `results[]` here includes `rateMinor` (per-recipient route rate) which send's `results[]` does not return.

- **Without `msisdns`** → quote the primary route: `useMaskedRate = masked` (masked sender → `<category>:1`, unmasked → `<category>:0`); response HTTP 200:

```json
{
  "segments": 1, "category": "transactional", "senderId": "NON-MASKING", "masked": false,
  "rateMinor": "40", "results": [], "accepted": 0, "rejected": 0, "totalMinor": "0", "notice": null
}
```

### GET `/gotisms/api/sender-ids/usable`

Response HTTP 200: `{ "values": [ { "value": "NON-MASKING", "label": "Default Non-Masking", "masked": false }, { "value": "GOTITEST", "label": "GOTITEST", "masked": true }, { "value": "ACMETRADE", "label": "ACMETRADE", "masked": true } ] }` — sender rows for the customer ordered by `rowid ASC` (seed insertion order); `masked` boolean.

### GET `/gotisms/api/reports/campaigns`

Query params: `from` (required `YYYY-MM-DD`), `to` (required `YYYY-MM-DD`), `category` (optional, must be valid category).

- Calls `progressDlrs(c.env.DB, Date.now())` first.
- `parseReportRange`: trims params; missing → `fields.from`/`fields.to` = `"Date is required (YYYY-MM-DD)"`; invalid calendar date/format → `"Use YYYY-MM-DD"`; `to < from` → `"to must be on or after from"`; range > 92 days (to end-exclusive minus from start > 92×86400000 ms) → `"Date range covers at most 92 days"`, all HTTP 400 validation.
- Invalid `category` (if provided) → 400 validation `fields.category = "Category must be transactional, otp, or promotional"`.
- Selects batches: `customer_id = ? AND kind IN ('send','scheduled','campaign') AND status IN ('sent','failed') AND created_at >= fromMs AND created_at < toExclusiveMs` (+ `AND category = ?` if provided), `ORDER BY created_at DESC, id DESC LIMIT 200`. (Pending campaigns, cancelled campaigns, still-scheduled/failed? note `failed` scheduled IS included because status IN ('sent','failed'); cancelled/pending/scheduled are excluded.)
- Counts messages: `SELECT batch_id, status, COUNT(*) AS n FROM gotisms_messages WHERE customer_id = ? AND created_at >= ? AND created_at < ? GROUP BY batch_id, status`; maps `delivered` (status delivered) → `delivered`, `rejected` → `failed`, `sent`/`queued` → `pending`. Missing entry → all zeros.
- Response HTTP 200:

```json
{
  "from": "2026-12-18",
  "to": "2026-12-18",
  "campaigns": [
    {
      "batchId": "…",
      "title": "Norm test",
      "category": "transactional",
      "senderId": "NON-MASKING",
      "status": "sent",
      "delivered": 3,
      "failed": 2,
      "pending": 0,
      "accepted": 3,
      "rejected": 2,
      "chargedMinor": "120",
      "createdAt": "2026-12-18T14:25:54.797Z",
      "executedAt": "2026-12-18T14:25:54.797Z",
      "notice": null
    }
  ]
}
```

  (Message date filter uses message `created_at`, which for sends/scheduled execution equals batch creation; campaign queued rows use submission time so date windows should include submission day.)

### GET `/gotisms/api/reports/campaigns/:batchId/failures`

- Verifies batch exists for customer (`kind` not restricted): `SELECT id FROM gotisms_batches WHERE id = ? AND customer_id = ?`; missing → HTTP 404 `{"statusCode":404,"error":"Not found","message":"No such campaign"}`.
- Returns rejected messages for the batch: `SELECT msisdn, operator, detail FROM gotisms_messages WHERE batch_id = ? AND customer_id = ? AND status = 'rejected' ORDER BY rowid ASC`.
- Response HTTP 200:

```json
{ "batchId": "…", "failures": [ { "msisdn": "8801799990000", "operator": "grameenphone", "detail": "Number is on the DND list" } ] }
```

### GET `/gotisms/api/reports/transactional`

Query params: `from` (required `YYYY-MM-DD`), `to` (required `YYYY-MM-DD`), `limit` (optional integer 1–200, default 50), `cursor` (optional opaque token from a previous `nextCursor`).

- Calls `progressDlrs(c.env.DB, Date.now())` first.
- Range validation identical to campaigns report (same `fields` messages, max 92 days).
- `limit`: if present & non-empty must match `/^\d+$/` and be 1–200 → else `fields.limit = "Limit must be an integer between 1 and 200"` (HTTP 400). Empty string treated as absent (default 50).
- `cursor`: if present & non-empty must decode via `decodeCursor` (`base64url` of `"<createdAtMs>:<id>"`, padding optional) → else `fields.cursor = "Invalid cursor"`.
- Query:

```sql
SELECT m.*, b.title AS batch_title
FROM gotisms_messages m LEFT JOIN gotisms_batches b ON b.id = m.batch_id
WHERE m.customer_id = ? AND m.category != 'promotional'
  AND m.created_at >= ? AND m.created_at < ?
  [AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))]   -- when cursor given
ORDER BY m.created_at DESC, m.id DESC
LIMIT ?                                                          -- limit + 1
```

- Pagination: fetch `limit + 1` rows; `hasMore = results.length > limit`; page = first `limit`; `nextCursor` = `encodeCursor(last.created_at, last.id)` of the last row of the page if `hasMore`, else `null`. Ordering is stable newest-first by `(created_at DESC, id DESC)`.
- Response HTTP 200:

```json
{
  "messages": [
    {
      "id": "…",
      "batchId": "…",
      "msisdn": "8801712345678",
      "operator": "grameenphone",
      "status": "delivered",
      "category": "transactional",
      "senderId": "NON-MASKING",
      "title": "Smoke send 1797603954797",
      "message": "Smoke hello 1797603954797",
      "chargedMinor": "40",
      "segments": 1,
      "supplierStatus": "SUCCESS",
      "detail": null,
      "createdAt": "2026-12-18T14:25:54.797Z",
      "deliveredAt": "2026-12-18T14:25:59.851Z"
    }
  ],
  "nextCursor": "MTc5NzYwMzk1NDc5NzpmZGZjYzFiMC01NDIzLTQxZjYtOGU4My0wZGVjZDQ5Yjg2NTU"
}
```

- Excludes `category = 'promotional'`. `title` is the joined batch title (`b.title`), falling back to the message's stored `title` if the batch is missing (`m.batch_title ?? m.title`). `status` is the current message status (`queued`/`sent`/`delivered`/`rejected`; queued campaign messages are promotional and excluded; scheduled sends only insert rows at execution).

### Unknown `/gotisms/api/*` routes

All methods: after rate-limit + auth middleware, `gotisms.all("/api/*", ...)` returns HTTP 404 JSON `{"statusCode":404,"error":"Not found","message":"No such endpoint"}`.

### Info page `GET /gotisms`

Renders `src/views/sim-info.eta` (`pages.simInfo`) with base URL, docs link, endpoint table, and `notes` describing every behavior/magic value/envelope. **Update the endpoints/notes arrays in `gotisms.get("/")` whenever contracts change.**

---

## Magic values & test hooks

| Trigger | Behavior |
|---|---|
| Recipient ending `0000` (valid BD number, e.g. `01712340000`) | Rejected pre-send with `detail: "Number is on the DND list"`, `chargedMinor: "0"` (operator still inferred) |
| Recipient ending `9999` (e.g. `01712349999`) | Accepted; gets `deliver_at = NULL`; stays `status: "sent"` forever and never gets `delivered_at`; its reserved cost stays held |
| Invalid number (e.g. `12345`, wrong length/prefix) | Rejected pre-send with `detail: "Invalid number"`, `operator: null`, `msisdn` = raw trimmed input |
| Promotional send with masked sender on unassigned network | Rejected pre-send with `detail: "Masking is not available for this network"` (never switched to non-masking) |
| Transactional/OTP send with masked sender on unassigned network | Accepted via non-masking fallback at non-masking rate; batch `notice` counts fallbacks (e.g. `"1 recipient sent as non-masking because masking is unavailable on their network"`) |
| `category: "promotional"` on `POST /api/messages/send` | HTTP 409 refusal (must use campaign-requests) |
| Campaign message containing `REJECTME` (case-insensitive) | On approval tick: batch becomes `rejected`, hold refunded, queued messages deleted, `notice: "Campaign rejected by operator (magic REJECTME)"` |
| Campaign without `REJECTME` | Auto-approved at `run_at = created_at + 12s` during a cron/lazy tick; queued rows become `sent`; DLR ~5s later |
| `Idempotency-Key` reused on immediate send | Stored original response returned (`Idempotent-Replayed: true`), no re-charge/re-send; only first successful send stored |
| Message length > 160 chars | Cost multiplies by `ceil(length / 160)` segments |
| `scheduledAt` < now + 1 min or > now + 90 days | HTTP 400 validation error on `scheduledAt` |
| Scheduled send whose balance is too low at run time | On run tick batch becomes `status: "failed"`, `notice` explains needed/have poisha, no messages/wallet charge |
| `to` query on inbox/CI with valid `017…`/`880…`/`+880…` | Normalized to `8801XXXXXXXXX` for filtering |

Timing constants (change with care; also update info notes, this doc, and smoke where timing matters): `DELIVER_DELAY_MS=5000`, `CAMPAIGN_APPROVE_DELAY_MS=12000`, schedule min 60_000ms / max 90 days, message/recipient caps 1000/1000, segment length 160, rate limit 300/min.

---

## Admin surfaces

### Human inbox — `GET /gotisms/__inbox`

- Auth: `requireAdminBasic` (HTTP Basic, password = `ADMIN_TOKEN`).
- Calls `progressDlrs(c.env.DB, Date.now())` first.
- Query: optional `to` (trimmed). If provided and `normalizeMsisdn` succeeds → filter `msisdn = normalized`; if provided but invalid → renders empty list (no error). Otherwise all customers' rows.
- Selects newest 100 messages with `status != 'queued'`: `ORDER BY created_at DESC, rowid DESC LIMIT 100`. (Includes `sent`, `delivered`, and `rejected` messages, including pre-rejected rows from cancelled/rejected campaigns as noted earlier.)
- Wallet summary: first wallet by `rowid ASC` (single-account assumption in UI) formatted via `formatMinor(minor) = (minor/100).toFixed(2) + " BDT"`; `isLow` computed `available <= threshold`.
- Template `src/views/gotisms-inbox.eta` data (`pages.gotismsInbox`):
  - `origin`: request origin (used in the CI curl hint text)
  - `filterTo`: raw query value kept in the filter input
  - `wallet`: `{ available, reserved, isLow }` display strings
  - `messages`: `[{ id, batch_id, msisdn, operator, sender_id, category, title, message, status, status_class, created_at (formatted), delivered_at (formatted or null) }]`
- Page shows message cards with status/category pills, recipient, sender, operator, timestamp, message body in `<pre class="sms">` (escaped by Eta), batch id/title, delivered time, plus filter form and CI curl hint.

### CI / OTP fetch — `GET /gotisms/__api/messages`

- Auth: `requireAdminBearer` (`Authorization: Bearer <ADMIN_TOKEN>`); errors as documented in [Admin surfaces](#admin-surfaces).
- Calls `progressDlrs(c.env.DB, Date.now())` first.
- Query params:
  - `to` optional: trimmed; if present must normalize (`normalizeMsisdn`) else HTTP 400 validation `fields.to = "Use a valid BD number, e.g. 01712345678 or 8801712345678"`; if valid filters `msisdn = normalized`.
  - `limit` optional: if present & non-empty must match `/^\d+$/` 1–100 else HTTP 400 `fields.limit = "Limit must be an integer between 1 and 100"`; default 20.
- Selects `status != 'queued'`, `ORDER BY created_at DESC, rowid DESC LIMIT ?` (all customers; not customer-scoped).
- Response HTTP 200:

```json
{
  "messages": [
    {
      "id": "…",
      "batchId": "…",
      "msisdn": "8801712345678",
      "operator": "grameenphone",
      "status": "delivered",
      "category": "transactional",
      "senderId": "NON-MASKING",
      "title": "Order 48213 OTP",
      "message": "Your OTP is 4821",
      "chargedMinor": "40",
      "detail": null,
      "createdAt": "2026-12-18T14:25:27.425Z",
      "deliveredAt": "2026-12-18T14:25:32.430Z"
    }
  ]
}
```

- Intended CI pattern: send OTP via the sim API to a unique test number → poll `GET /gotisms/__api/messages?to=<number>` with the admin bearer token until a message with expected text appears → extract OTP from `message`. `status` may still be `sent` right after send (DLR flips ~5s later); OTP text is available immediately.
- Note: no catch-all under `/__api/*` — only this exact route plus `/__api/wallet/reset` exist; unknown paths fall through to Hono's default 404 text.

### Balance reset — `POST /gotisms/__api/wallet/reset`

Admin maintenance endpoint to restore the seeded account wallet after draining it with tests.

- Auth: `requireAdminBearer` (`Authorization: Bearer <ADMIN_TOKEN>`). Missing/wrong token → HTTP 401 `{"statusCode":401,"error":"Unauthorized","message":"Missing or invalid admin token"}`; unset secret → HTTP 503 `{"statusCode":503,"error":"Not configured","message":"ADMIN_TOKEN is not configured"}`.
- Behaviour: `await resetSeededWallet(c.env)` executes

```sql
INSERT INTO gotisms_wallets (customer_id, available_minor, reserved_minor, low_balance_threshold_minor, credit_limit_minor)
VALUES ('11111111-2222-4333-8444-555555555555', 49920, 0, 10000, NULL)
ON CONFLICT(customer_id) DO UPDATE SET available_minor = excluded.available_minor, reserved_minor = 0
```

  and reloads the row. Only the seeded account (`SEEDED_CUSTOMER_ID`) is touched; batches, messages, queued campaigns, scheduled sends, and idempotency rows are **not** modified. In-flight messages keep their own ledger bookkeeping — later `progressDlrs` releases use `MAX(0, reserved_minor - ?)`, so wallet balances never go negative.
- Success response HTTP 200:

```json
{
  "reset": true,
  "customerId": "11111111-2222-4333-8444-555555555555",
  "availableMinor": "49920",
  "reservedMinor": "0",
  "totalMinor": "49920",
  "creditLimitMinor": null,
  "lowBalanceThresholdMinor": "10000",
  "isLow": false
}
```

  (i.e. `{ reset: true, ...walletResponse(w) }`; the `walletResponse` fields match `GET /api/wallet`.)
- The same helper backs the `/__admin` **Reset GotiSMS balance** button: `POST /__admin/reset-wallet` (admin Basic middleware) performs the reset and redirects **303** to `/__admin?banner=wallet_reset`, whose banner reads `GotiSMS wallet reset to the seeded balance (499.20 BDT available, 0 reserved).` (mapped in `BANNERS` in `src/admin.ts`).
- Not part of `/api/*`: no rate-limit headers, merchant Bearer API keys do not authorize it, and there is no customerId parameter.

### Admin dashboard (`/__admin`, `src/admin.ts`)

Relevant GotiSMS sections (Basic auth via `ADMIN_TOKEN`): credentials table (`api_keys` including the GotiSMS key), counts (`messages`, `batches`), wallet summary (`available`/`reserved` formatted, `isLow`), recent 20 batches (`kind`, `category`, `title`, `sender_id`, `status`, accepted/rejected, formatted charged/reserved, `notice`, created), and the **Staging maintenance** card with the **Reset GotiSMS balance** button (`POST /__admin/reset-wallet`, `onsubmit` confirm prompt, API/CI hint text). Uses `progressDlrs`? No — admin reads DB directly (display only); DLR state reflects lazy/cron updates as of the last read that triggered it.

---

## Background jobs

All in `src/sims/gotisms.ts`; invoked from `src/jobs.ts` every minute (`scheduled` in `src/index.ts`), wrapped in `try/catch` so a failure doesn't break PayStation IPN retries (which run before it).

### `runGotismsJobs(env, now)`

Order:

1. **`processDueScheduled(env, now)`** — selects batches `kind='scheduled' AND status='scheduled' AND run_at IS NOT NULL AND run_at <= ? ORDER BY run_at ASC LIMIT 20`. For each, `executeScheduledBatch`:
   - Loads sender row for `(customer_id, sender_id)`; missing → batch `failed`, notice `Sender ID no longer exists`.
   - `loadRates` + `rateError(batch.category, sender)`; error → batch `failed`, notice = rate error message.
   - Parses `recipients_json`; non-array/bad JSON → batch `failed`, notice `Stored recipients were invalid`.
   - `planRecipients(rates, sender, batch.category, batch.message, recipients)`; fetch wallet; missing or `available_minor < totalCost` → batch `failed`, notice `Insufficient balance at scheduled time: need <totalCost> poisha, have <available> available`.
   - Otherwise one `env.DB.batch`: insert messages `mode="send"` (same accepted/rejected row rules/DLR timing as immediate send), update batch `status='sent', accepted=?, rejected=?, charged_minor=<C>, reserved_minor=<C>, notice=?, executed_at=now, updated_at=now WHERE id=? AND status='scheduled'`, wallet `available_minor -= C, reserved_minor += C`.
   - Failure updates: `status='failed', notice=?, executed_at=now, updated_at=now WHERE id=? AND status='scheduled'` (accepted/rejected stay 0, wallet untouched).
   - Scheduled failures are included in `GET /api/reports/campaigns` (batch status in `sent`,`failed`), with zero counts/notice explaining.
2. **`processPendingCampaigns(env, now)`** — selects `kind='campaign' AND status='pending' AND run_at IS NOT NULL AND run_at <= ? ORDER BY run_at ASC LIMIT 20`. For each:
   - If `/rejectme/i.test(batch.message)` → one `env.DB.batch`: update batch `status='rejected', reserved_minor=0, notice='Campaign rejected by operator (magic REJECTME)', updated_at=now WHERE id=? AND status='pending'`; `DELETE FROM gotisms_messages WHERE batch_id=? AND status='queued'`; wallet `available_minor += held, reserved_minor = MAX(0, reserved_minor - held)` where `held = batch.reserved_minor`.
   - Else approve: fetch queued message rows (`status='queued'`) for batch; per row build `UPDATE gotisms_messages SET status='sent', supplier_status='SUCCESS', deliver_at=? WHERE id=? AND status='queued'` with `deliver_at = msisdn.endsWith("9999") ? NULL : now + 5000`; append `UPDATE gotisms_batches SET status='sent', charged_minor=reserved_minor, executed_at=now, updated_at=now WHERE id=? AND status='pending'`; run `env.DB.batch(stmts)`. Wallet reserved remains held; `charged_minor` becomes equal to the held estimate; queued rows' `charged_minor` were already set at submission.
3. **`progressDlrs(env.DB, now)`** — DLR flip + reserve release (see [Wallet ledger](#wallet-ledger-poisha) & [`progressDlrs` details](#message--batch-lifecycles)).
4. **Idempotency cleanup** — `DELETE FROM gotisms_idempotency WHERE created_at < now - 7 days`.

Idempotency/safety: guarded `WHERE id=? AND status='scheduled'/'pending'` prevents double execution; `progressDlrs` guarded `AND status='sent'` and `MAX(0, ...)` floors; job limits (20/20/200) bound per-tick writes on the free D1 tier (100k writes/day per account).

### Local testing of cron behavior

`npm run dev` runs `wrangler dev --test-scheduled`. Trigger a tick immediately:

```bash
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
```

- DLR: `progressDlrs` runs lazily on reads anyway, so a sent message flips to `delivered` after ~5s when you poll `/api/reports/transactional` or `/api/wallet` — no cron needed.
- Campaign approval: wait ~13s after submission (`run_at = created_at + 12s`), then call `/__scheduled` (or read state? lazy reads do NOT run campaign approval — only `runGotismsJobs` does; however `progressDlrs` lazy reads only handle DLRs). In staging, the 1-minute cron handles it at the next tick (~≤60s after `run_at`).
- To test scheduled execution locally without waiting 60s, create a valid scheduled send (`scheduledAt` ≥ now+1min), then force its `run_at` into the past directly in local D1 and trigger cron:

```bash
npx wrangler d1 execute sims --local --command "UPDATE gotisms_batches SET run_at = 1000 WHERE id = '<batch-id>'"
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
```

  (Never run such SQL against remote staging — it would execute real queued sends immediately. Local dev only.)
- `SMOKE_CRON=1 npm run smoke` (default on localhost) waits ~13s and tests both campaign auto-approve and `REJECTME` rejection/refund plus visibility in the CI endpoint.

---

## Testing & debugging

### Automated

```bash
npm run dev            # terminal 1
npm run smoke          # terminal 2 — [gotisms] and [cron] sections
npm run typecheck
```

`scripts/smoke.mjs` GotiSMS assertions (against local `wrangler dev`):

- auth: missing key on send → 401 envelope `statusCode 401`, `error "Unauthorized"`
- pricing: 6 rates, otp/0 `50`, transactional/0 `40`, promotional/1 `25`; sender IDs order/values/masked flags
- wallet shape: string minor fields, `totalMinor = available + reserved`, `creditLimitMinor null`, rate-limit headers present (`limit 300`, numeric remaining/reset)
- send: normalises `017…` + `+880…`, dedupes duplicate recipient (results length 5 for 6 inputs incl duplicate), accepted 3 / rejected 2, `chargedMinor "120"`, `reservedMinor "120"`, operator mapping (grameenphone/robi/banglalink), DND (`…0000`) reject detail matches `/DND/`, `"12345"` invalid reject
- wallet available decreases by exactly 120; reusing `Idempotency-Key` returns same `batchId`, `Idempotent-Replayed: true`, and no extra charge
- validation: empty body fields → 400 with `fields.recipients/message/senderId/category`
- pricing preview: 2 recipients transactional → `totalMinor "80"`, rate `40`
- masking: `GOTITEST` OTP to GP + airtel → accepted 2, charged `"110"` (60 + 50), notice matches `/1 recipient sent as non-masking/`, per-recipient charges 60/50
- source `…9999`: accepted; later still `status "sent"`, `deliveredAt null` in transactional report
- promotional direct send → 409
- campaign request: hold `reservedMinor "50"`, `chargedMinor "0"`, wallet available −50, listed `pending`; DELETE → `cancelled`, wallet refunded, second DELETE → 409
- scheduled: create future → `status "scheduled"`, listed scheduled; past `scheduledAt` → 400 `fields.scheduledAt`; DELETE → `cancelled`
- DLR: polling transactional report until the sent message flips to `delivered` with non-null `deliveredAt`
- transactional report: `limit=1` returns 1 + `nextCursor`; cursor page returns a different message id; invalid `from`, >92-day range, and `limit=500` → 400
- campaigns report: batch row present with `delivered >= 1`, `failed 2`, category `transactional`; `category=promotional` filter only returns promotional; failures endpoint includes DND entry; unknown batch failures → 404
- human inbox: Basic auth 200 containing message text; no auth → 401
- CI endpoint: Bearer admin token returns the message normalized + delivered; wrong token → 401; no token → 401; invalid `to` → 400
- unknown authed API route → 404 JSON with `statusCode 404`
- `[cron]` (when `SMOKE_CRON` on): creates approval + `REJECTME` campaigns, waits 13s, triggers `/__scheduled`, asserts `approved.status "sent"` with `chargedMinor "25"`, `rejected.status "rejected"` with `reservedMinor "0"`, wallet net −25, and approved promo message visible to CI fetch (`category "promotional"`)
- `[admin]` balance reset: `POST /gotisms/__api/wallet/reset` with wrong token / no token → 401; after spending 40 poisha via a transactional send, the Bearer reset returns 200 with `reset: true`, seeded `customerId`, `availableMinor "49920"`, `reservedMinor "0"`, `totalMinor "49920"`, and `GET /api/wallet` agrees; after spending again, `POST /__admin/reset-wallet` with Basic auth follows the 303 to the admin page containing `GotiSMS wallet reset` and wallet GET returns `49920 / 0` again

### Manual curl recipes

```bash
B=http://127.0.0.1:8787
A="Authorization: Bearer gs_live_sim_ess_0001"
J="Content-Type: application/json"

# Send transactional OTP
curl -s -X POST "$B/gotisms/api/messages/send" -H "$A" -H "$J" -H "Idempotency-Key: manual-$(date +%s)" \
  -d '{"title":"Manual OTP","recipients":["01712345678"],"senderId":"NON-MASKING","message":"Your OTP is 1234","category":"transactional"}'

# Wallet + pricing + sender IDs
curl -s "$B/gotisms/api/wallet" -H "$A"
curl -s "$B/gotisms/api/pricing" -H "$A"
curl -s "$B/gotisms/api/sender-ids/usable" -H "$A"

# Campaign submit → list → cancel
curl -s -X POST "$B/gotisms/api/messages/campaign-requests" -H "$A" -H "$J" \
  -d '{"title":"Eid offer","recipients":["01712345678"],"senderId":"ACMETRADE","message":"Eid Mubarak from Acme"}'
curl -s "$B/gotisms/api/messages/campaign-requests" -H "$A"
curl -s -X DELETE "$B/gotisms/api/messages/campaign-requests/<id>" -H "$A"

# Reports (today UTC)
D=$(date -u +%F)
curl -s "$B/gotisms/api/reports/transactional?from=$D&to=$D&limit=5" -H "$A"
curl -s "$B/gotisms/api/reports/campaigns?from=$D&to=$D" -H "$A"
curl -s "$B/gotisms/api/reports/campaigns/<batchId>/failures" -H "$A"

# Admin surfaces (ADMIN_TOKEN from .dev.vars locally / secret in staging)
curl -s -u "admin:$ADMIN_TOKEN" "$B/gotisms/__inbox?to=01712345678"
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" "$B/gotisms/__api/messages?to=01712345678"

# Balance reset (restores seeded wallet to 49,920 poisha available / 0 reserved)
curl -s -X POST "$B/gotisms/__api/wallet/reset" -H "Authorization: Bearer $ADMIN_TOKEN"
# Admin dashboard button equivalent (Basic auth; follows 303 to the banner page):
curl -s -u "admin:$ADMIN_TOKEN" -X POST "$B/__admin/reset-wallet"
```

(Use `export ADMIN_TOKEN=dev-admin-token` locally.)

### Debugging tools

- Local D1 inspection queries:
  - due scheduled: `SELECT id, title, run_at, status FROM gotisms_batches WHERE kind='scheduled' AND status='scheduled'`
  - pending campaigns: `... kind='campaign' AND status='pending'`
  - due DLRs: `SELECT id, msisdn, status, deliver_at FROM gotisms_messages WHERE status='sent' AND deliver_at IS NOT NULL AND deliver_at <= <now_ms>`
  - wallet invariants: `SELECT available_minor, reserved_minor FROM gotisms_wallets; SELECT id, status, charged_minor, reserved_minor FROM gotisms_batches ORDER BY created_at DESC LIMIT 10;`
- `/__admin` shows credentials, gotisms batch list, wallet. Checkout-style per-message IPN log does not exist for SMS (delivery progression is visible via reports/transcript status and inbox).
- `wrangler tail ess` for production error logs (jobs log `gotisms background job failed:` on exceptions; `onError` returns JSON 500 `{statusCode:500,error:"Internal server error",message}` for `/gotisms/api/*` paths).

---

## Change recipes & agent checklist

### Add or change an API endpoint

1. Add the route in `src/sims/gotisms.ts` **before** the `gotisms.all("/api/*", ...)` catch-all. Any path starting `/api/` automatically gets rate-limit + Bearer auth middleware and `c.get("customerId")` — never trust a customer id from the request body.
2. Follow envelopes: validation via `validationError(c, fields)` (HTTP 400, exact field messages); refusals via `gsError(c, 409, "Refused", "<specific message>")`; not found 404 `{statusCode,error:"Not found",message}`; 401/429 only from middleware. Amounts: integer minor values in DB, strings in JSON (`String(n)`), booleans for flags, ISO strings for timestamps.
3. If the endpoint reads message/wallet state after DLR could be due, call `await progressDlrs(c.env.DB, Date.now())` first (matching wallet/reports/inbox/CI). If it mutates or sends, validate all inputs before side effects; keep DB writes in one `env.DB.batch([...])`; keep `Idempotency-Key` behavior only where documented (or add consistently + doc/test).
4. Update: endpoint table + notes in `gotisms.get("/")`, this doc's endpoint section/table, `scripts/smoke.mjs` assertions. README's sim table if it's a top-level capability. Run `npm run typecheck && npm run smoke`.
5. Keep `docs/gotisms.md` authoritative for response envelopes not specified by upstream docs (campaigns/scheduled/reports/preview/CI); if you intentionally change an envelope, update info page, docs, and smoke in the same change.

### Add/change validation or business rules

- Validation lives in `validateSendRequest` (shared send/campaign/schedule), preview handler (own field checks), report handlers (`parseReportRange`, limit/cursor), inbox/CI handlers, and `normalizeMsisdn`/`planRecipients`.
- Field-error strings are documented and asserted in smoke (e.g. `"Add at least one recipient"`, `"Choose a sender ID"`); keep them in sync with info page notes + docs if changed.
- Pricing/routing changes: update `planRecipients` + `rateError` together (routing and rate availability must match), seeded rates in `src/db/seed.sql`, `/api/pricing` expectations in smoke/docs, and preview parity.

### Change timing, caps or limits

Constants at the top of `src/sims/gotisms.ts`: `DELIVER_DELAY_MS` (5000), `CAMPAIGN_APPROVE_DELAY_MS` (12000), schedule min/max, recipient/message caps, `SEGMENT_LEN` (160), `RATE_LIMIT_PER_MIN` (300). Fake recipient magic suffixes (`0000`, `9999`) and `REJECTME` are inline in `planRecipients`/`processPendingCampaigns`. When changing any:

- Update `scripts/smoke.mjs` timing/expectations (e.g. 13s wait for campaign approve; 5s DLR polling loop; schedule validation cases; rate headers).
- Update info page notes, this doc (magic table + constants section + endpoint text) and README if relevant.
- Keep in mind staging cron runs at 1-minute granularity; tests against staging see those timings rounded up; local `/__scheduled` is immediate.

### Change seeded data (wallet, senders, rates, API keys)

`src/db/seed.sql` uses `INSERT OR IGNORE`, so re-running `npm run db:seed` **does not overwrite existing rows**. For local changes: edit seed and run `npm run db:local:reset && npm run db:local:init && npm run db:local:seed` (or targeted `UPDATE`s via `wrangler d1 execute sims --local --command`). For remote staging: either targeted `UPDATE` via `--remote` with `--yes`, or deliberately reset the staging DB (`reset.sql` → `schema.sql` → `seed.sql`; destructive to staging state — announce it), or insert new rows explicitly; for just the wallet balance, use the **balance reset** button/API. Keep credentials fake. If you change seeded ids/keys/rates, update README credentials table, admin hints, `/api/pricing` expectations in smoke, and this doc.

**Seeded wallet defaults are duplicated in code and SQL:** `SEEDED_CUSTOMER_ID`, `SEEDED_WALLET_AVAILABLE_MINOR` (49920), `SEEDED_WALLET_LOW_BALANCE_THRESHOLD_MINOR` (10000) in `src/sims/gotisms.ts` must match the `gotisms_wallets` row in `src/db/seed.sql`; the balance-reset helper uses the code constants, so bump both together and update README/admin copy and the `[admin]` smoke assertions if the numbers change.

### Change balance reset behaviour

- Target account + defaults: `SEEDED_CUSTOMER_ID` / `SEEDED_WALLET_AVAILABLE_MINOR` / `SEEDED_WALLET_LOW_BALANCE_THRESHOLD_MINOR` and `resetSeededWallet` in `src/sims/gotisms.ts`; SQL uses `ON CONFLICT(customer_id) DO UPDATE SET available_minor = excluded.available_minor, reserved_minor = 0` (threshold/credit preserved on existing rows). If you want a multi-account or custom-amount reset, add it explicitly, keep it admin-gated (Bearer `ADMIN_TOKEN` via `requireAdminBearer`, or Basic via admin dashboard middleware), and never mount it under `/api/*`.
- Wiring: API route `gotisms.post("/__api/wallet/reset", ...)` uses `{ reset: true, ...walletResponse(w) }`; admin button calls `POST /__admin/reset-wallet` → 303 `/__admin?banner=wallet_reset` (banner text in `BANNERS` in `src/admin.ts`, button markup in `src/views/admin.eta`, copy includes the seeded values — update it if the defaults change).
- Response shape reuses `walletResponse`; keep minor values as strings and keep `totalMinor = availableMinor + reservedMinor`. Reset deliberately does not touch batches/messages/idempotency or in-flight bookings, so don't add a side effect that breaks ledger invariants (`MAX(0, ...)` in `progressDlrs` prevents negative reserves after a reset).
- Tests/docs: update the `[admin]` section of `scripts/smoke.mjs` (unauthorized 401 checks, reset proves state changed after spending, both API and admin button paths) plus `gotisms.get("/")` notes, this doc, and README if behavior is user-visible.

### Change the schema

No migration runner; `src/db/schema.sql` is idempotent `CREATE TABLE IF NOT EXISTS`/`CREATE INDEX IF NOT EXISTS`.

1. Edit `schema.sql` (and `seed.sql` if seeded rows needed) and update row interfaces in `src/sims/gotisms.ts` (`BatchRow`, `MessageRow`, handler mappings) + any other file reading those tables (`src/admin.ts`, views data prep).
2. Local: `npm run db:local:reset && npm run db:local:init && npm run db:local:seed`; run typecheck + smoke.
3. Remote: `npm run db:init` will **not** alter existing tables. Apply explicit additive `ALTER TABLE` SQL via `wrangler d1 execute sims --remote --command "..." --yes` (prefer nullable/defaulted columns) or plan a deliberate reset window. Deploy with `npm run deploy` after code + schema changes are consistent (backward-compatible columns first, then code).
4. Update this doc's data model tables and any smoke assertions touching changed columns.

### Edit the inbox view

1. Edit `src/views/gotisms-inbox.eta` (Eta `<%= %>` autoescaped, `<%~ %>` raw for CSS only, `<% %>` code; no includes/layouts/JSX).
2. If new data is needed, extend the object built in the `GET /gotisms/__inbox` handler (`pages.gotismsInbox` input) — keep escaping on for user/message content. Shared styles belong in `src/views/ui.ts` (`statusClass` maps statuses to pill classes).
3. `npm run build:views` (or rely on `predev`/`pretypecheck`/`predeploy`), never edit `src/views/generated.ts` by hand.
4. Update smoke assertion if page text changed; test locally in a browser with Basic auth.

### Agent pre-finish checklist

- [ ] `npm run typecheck` passes (rebuilds views).
- [ ] `npm run smoke` passes against local `npm run dev` (including `[cron]` unless you deliberately ran `SMOKE_CRON=0`; re-run with cron on for timing/campaign changes).
- [ ] Info page `notes`/`endpoints` in `gotisms.get("/")`, `docs/gotisms.md`, README summary (if affected), and `scripts/smoke.mjs` updated for any contract/behavior change.
- [ ] No new outbound `fetch`; money remains integer poisha in DB and strings in public API; Bearer auth middleware untouched for `/api/*`; new routes placed before the `/api/*` catch-all; admin surfaces still gated and fail closed.
- [ ] New read endpoints that surface DLR/wallet state call `progressDlrs`; new mutating endpoints validate first and batch D1 writes; idempotency semantics preserved for `/api/messages/send`.
- [ ] Wallet/balance workflows remain admin-gated (Bearer/Basic `ADMIN_TOKEN`, fail closed), keep poisha strings, never mount admin maintenance under `/api/*`; README + docs + smoke `[admin]` stay in sync with seeded wallet numbers.
- [ ] Schema changes have a local reset + explicit remote plan; `ADMIN_TOKEN` is not committed to repo/docs/seed/smoke.

---

## Known limitations & non-goals

- **Rate limiting is best-effort per isolate**, keyed by `cf-connecting-ip` (or `local`), fixed window from first request in the isolate; not a global D1/distributed counter, resets on isolate eviction/redeploy, and doesn't cover `__inbox`/`__api` routes.
- **No account-management APIs**: no IP whitelist toggle, no API-key regeneration, no masking enablement/provisioning, no sender-ID approval flows, no wallet top-up/custom-amount endpoint. Keys/senders/rates/wallet are seeded in D1; add rows via SQL/seed for new test accounts. The only wallet maintenance is **balance reset** (below).
- **Balance reset scope:** restores only the seeded account's wallet to 49,920 poisha available / 0 reserved via `POST /gotisms/__api/wallet/reset` (Bearer `ADMIN_TOKEN`) or `POST /__admin/reset-wallet` (Basic `ADMIN_TOKEN`). It does not cancel/purge in-flight batches, messages, pending campaigns, scheduled sends, or idempotency entries; later DLRs release reserved with `MAX(0, ...)` so wallet state stays non-negative. Other customer wallets (if added) are untouched. Both routes are admin-gated (fail closed 503 when `ADMIN_TOKEN` is unset); the reset API is not under `/api/*`, so it has no rate-limit headers and rejects merchant API keys.
- **Promotional campaigns only auto-approve after ~12s or reject via `REJECTME` magic** — there is no manual operator approval UI, no campaign text editing, no operator rejection reason beyond the fixed magic notice. Campaign submissions don't support `Idempotency-Key`; only `POST /api/messages/send` does.
- **Scheduled sends** are created only via the API and run via lazy/cron; there is no API to edit a scheduled send (only delete while scheduled). If scheduled execution fails (insufficient balance/sender removed/rate missing), accepted/rejected stay 0 and the reason lives in `notice`.
- **Pre-send rejected message rows from cancelled/rejected campaigns remain in `gotisms_messages`** (only `queued` rows are deleted on cancel/reject), so they can appear in `/__inbox` and `/__api/messages` as `rejected` entries for that batch. Reports exclude cancelled/rejected campaigns (only `status IN ('sent','failed')`), so they don't show there.
- **Money conservation edge**: `…9999` recipients never get a DLR, so their reserved cost stays held forever (intentional test hook); rejected message rows are charged 0. `totalMinor = available + reserved` always holds in stored wallet state.
- **No message cleanup**: old `gotisms_batches`, `gotisms_messages`, and rejected/inbox rows accumulate; only `gotisms_idempotency` has scheduled cleanup (7 days). Free D1 write budget is 100k/day account-wide; large CI runs can consume it. No automatic retention/pruning job.
- **Pagination/shape limits:** campaigns/scheduled lists cap at 100 rows newest-first (no cursor); campaigns report caps at 200 rows, transactional report limit ≤200, date ranges ≤92 days, CI messages limit ≤100, inbox limit 100; no filtering by multiple numbers/categories on CI fetch, no `id` lookup route for a single message/batch beyond failures endpoint.
- **Simulator-grade concurrency:** multi-step operations are guarded with conditional `WHERE ... AND status = ...` updates and run via `env.DB.batch`, but they are not full interactive transactions across reads and writes. Low-probability interleavings are accepted (e.g. a campaign `DELETE` refund racing a cron approval tick); the staging instance assumes light/single-user traffic.
- **Formatting choices:** `title` on messages is stored at creation; transactional report prefers the joined batch title (`b.title ?? m.title`). Messages show `supplier_status='SUCCESS'` for accepted sent/delivered rows; campaign POST `results` reports `supplierStatus:"SUCCESS"` even while rows are `queued` (documented mirror of send result shape). `segments` uses JS `.length` (UTF-16 code units), not grapheme clusters/GSM-7.
- **Upstream docs gaps:** response envelopes for campaigns/scheduled/reports/preview/failures are not specified publicly; this doc defines the sim contract for them. If you integrate against real GotiSMS and observe different shapes, capture fixtures and update the sim, `gotisms.get("/")` notes, smoke, and this doc together.
- **Admin surfaces (`__inbox`, `__api/messages`, `/__admin`) are instance-wide**, not scoped to the key's customer (there is one seeded account; if you add more keys/customers, admin sees all). `workers.dev` exposure means anyone with `ADMIN_TOKEN` can read inbox messages; only fake/test messages belong here.
