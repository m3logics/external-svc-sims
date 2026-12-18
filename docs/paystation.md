# PayStation BD Simulator (`/paystation`)

Detailed reference for developers and AI agents working on the PayStation BD simulator in `ext-svc-sims`.

Mirrors the public contracts of `https://api.paystation.com.bd` (production) and `https://sandbox.paystation.com.bd` (sandbox). Upstream docs: <https://paystation.com.bd/documentation>. **The simulator never calls PayStation or any external vendor API.**

---

## For AI agents — read this first

**Hard rules**

1. **No upstream calls.** The only `fetch` in PayStation code is Merchant IPN delivery to the merchant-supplied `callback_url` (`attemptIpnDelivery` in `src/sims/paystation.ts`). Never fetch `api.paystation.com.bd`, `sandbox.paystation.com.bd`, or any vendor URL.
2. **Fake credentials only.** Seeded merchants in `src/db/seed.sql` are public test values. Never add real merchant credentials, customer PII, or secrets to code/seed/D1.
3. **Preserve the documented quirks** (string `status_code`s, HTTP 200 business errors, `trx_status` casing differences, method casing, phone masking, unsigned flat-JSON IPN). Consumers depend on them. Changing one is a contract change: update code, the info page notes in `paystation.get("/")`, `scripts/smoke.mjs`, and this doc together.
4. **Views:** edit `src/views/paystation-checkout.eta` (never `src/views/generated.ts` — it is precompiled by `scripts/build-views.mjs`). `npm run build:views` regenerates it; `predev`/`predeploy`/`pretypecheck` do it automatically. No JSX, no includes/layouts, shared CSS comes via `it.css`.
5. **Error responses are part of the contract** (HTTP status, body `status_code`, exact `message` strings). Do not "clean them up" to HTTP 4xx unless the real PayStation docs say so and the doc/smoke tests are updated deliberately.
6. **Checkout flows:** the hosted checkout has two realistic flows — **card** (`POST .../pay-card`, optional 3DS `.../pay-card/otp`) and **mobile MFS** (`POST .../pay-mfs`) — plus the **legacy quick simulator** (`POST .../pay`, direct `outcome=success|failed`). Card validation uses the documented test-card dataset (`TEST_CARDS`): **inline validation errors** (bad/unknown card number, expired date, wrong CVV, invalid MFS account/PIN format) leave the transaction `processing` so the user can retry; **definitive auth failures** (wrong 6-digit OTP, wrong MFS PIN, magic MFS failure accounts) mark it `failed` with `failure_reason`, no IPN. Never accept real card data — only the test-card dataset; card number/CVV are **never persisted** (only method, last4-free trx/payer/channel/reason fields). Keep legacy `/pay` behavior working (automation + smoke depend on it). Update the info page notes, this doc, and smoke when changing checkout rules.
7. **Always verify:** `npm run typecheck && npm run smoke` (with `npm run dev` running locally). For view changes, `npm run build:views` runs via pre-scripts.

**Where things live**

| Concern | File |
|---|---|
| All PayStation routes, IPN engine, formatting helpers | `src/sims/paystation.ts` |
| Card/MFS test data + validation + checkout flow handlers | `src/sims/paystation.ts` (`TEST_CARDS`, `validateCardInput`, `normalizeBdMobile`, `completeTxnSuccess`, `failTxn`, `renderCheckoutPage`, `pay-card*`/`pay-mfs`/`pay` routes) |
| Tables/indexes | `src/db/schema.sql` (`api_keys`, `paystation_transactions`, `ipn_deliveries`) |
| Seeded merchants | `src/db/seed.sql` (`api_keys`, `vendor='paystation'`) |
| Checkout UI template | `src/views/paystation-checkout.eta` (+ CSS/status pills in `src/views/ui.ts`) |
| Sim info page + behavior notes | `paystation.get("/")` handler in `src/sims/paystation.ts` (renders `src/views/sim-info.eta`) |
| Admin dashboard list + Replay button | `src/admin.ts` (`src/views/admin.eta`) |
| Cron entrypoint | `src/jobs.ts` → `runIpnRetries()` in `src/sims/paystation.ts` |
| Mount point | `src/index.ts` → `app.route("/paystation", paystation)` |
| E2E assertions | `scripts/smoke.mjs` (`[paystation]` section) |

---

## At a glance

| Item | Value |
|---|---|
| Mount prefix | `/paystation` (Hono sub-app `paystation`, `strict: false`) |
| Local base URL | `http://127.0.0.1:8787/paystation` |
| Live staging base URL | `https://ess.mrmeaow.workers.dev/paystation` |
| State | D1 tables `paystation_transactions`, `ipn_deliveries`; credentials in `api_keys` (`vendor='paystation'`) |
| V1 status endpoint | `POST /paystation/transaction-status` |
| V2 status endpoint | `POST /paystation/v2/transaction-status` |
| Payment creation | `POST /paystation/initiate-payment` |
| Hosted checkout UI | `GET /paystation/checkout/:id/:token` (`payment_url` returned by initiate) — card + MFS forms, 3DS OTP step, test-data panel, quick controls |
| Checkout payment flows | Card `POST .../pay-card` → optional 3DS `POST .../pay-card/otp`; MFS `POST .../pay-mfs`; legacy quick `POST .../pay` (all require the `:id/:token` from `payment_url`) |
| Info page | `GET /paystation` (HTML, no auth) |
| Admin dashboard | `GET /__admin` (HTTP Basic, password = `ADMIN_TOKEN`), replay: `POST /__admin/replay-ipn` |
| Cron | `* * * * *` → `runIpnRetries` |
| Exports from `src/sims/paystation.ts` | `paystation` (Hono), `getTxn`, `displayMethod`, `buildIpnPayload`, `createIpnDelivery`, `attemptIpnDelivery`, `queueIpnReplay`, `runIpnRetries`, types `TxnRow`, `IpnDeliveryRow`, `PaystationKeyRow` |

### Source map (`src/sims/paystation.ts`)

| Symbol / block | Role |
|---|---|
| `METHODS` / `METHOD_IDS` | Canonical method ids + display labels (12 ids: bkash, nagad, rocket, upay, mastercard, visa, amex, diners, jcb, discover, maestro, unionpay); used by checkout selects, `pay` validation, `displayMethod` |
| `MFS_METHOD_IDS` / `SIM_OTP` / `MFS_DEMO_PIN` | `bkash,nagad,rocket,upay` set; simulator OTP `123456`; MFS demo PIN `1234` |
| `TEST_CARDS` / `TEST_CARD_GROUPS` / `CARD_NETWORK_ORDER` | Documented test-card dataset (25 cards), UI grouping for the test-data panel, network display order |
| `validateCardInput` / `luhnValid` | Test-card lookup, Luhn classification for unknown numbers, expiry (MM/YY or MM/YYYY, expired check) and CVV validation; returns inline error strings |
| `normalizeBdMobile(raw)` | Normalizes `017…` / `88017…` / `+88017…` into `{ local, intl }` or `null` for MFS accounts |
| `completeTxnSuccess` / `failTxn` / `queueIpnAndAttempt` | Atomic success/fail transitions guarded by `status='processing'`; queue IPN delivery + `waitUntil` attempt |
| `getCheckoutTxn` / `renderCheckoutPage` | Checkout token comparison + shared page render (forms, OTP step, errors, test data, IPN deliveries) |
| `displayMethod(id)` | canonical id → display name (`bkash` → `bKash`, `amex` → `American Express`); unknown ids returned unchanged |
| `capStatus(status)` | v1 capitalization (`success` → `Success`) |
| `maskPhone(phone)` | v2 masking: digits only, first 3 digits + `*******` (empty → `""`) |
| `isLocalOrPrivateHostname(hostname)` | SSRF guard helper for `callback_url` validation |
| `lookupMerchant(db, merchantId)` | Enabled PayStation key lookup in `api_keys` |
| `getTxn(db, id)` | Load a transaction by primary key `id` |
| `buildIpnPayload(txn)` | Build flat IPN JSON object |
| `createIpnDelivery(env, txn)` | Insert a new `pending` delivery row (fresh UUID, attempts 0) |
| `attemptIpnDelivery(env, deliveryId)` | Claim + POST + record outcome + schedule retry/fail |
| `queueIpnReplay(env, txn)` | Only for `status='success'` with `trx_id`; creates new delivery row |
| `runIpnRetries(env, now)` | Cron: attempt due `pending`/`retrying` deliveries |
| `paystation` | Hono sub-app with all routes below |

Constants: `IPN_MAX_ATTEMPTS = 3`, `IPN_FETCH_TIMEOUT_MS = 5000`, `SIM_OTP = "123456"`, `MFS_DEMO_PIN = "1234"`.

---

## Shared runtime conventions

- Bindings: `c.env.DB` (D1) and `c.env.ADMIN_TOKEN` (secret; admin routes fail closed `503` when unset). See `src/types.ts` (`AppEnv`).
- All timestamps in D1 are **epoch milliseconds**; formatting helpers are in `src/lib/time.ts`:
  - `fmtDateTime(ms)` → UTC `"YYYY-MM-DD HH:MM:SS"`
  - `fmtDate(ms)` → UTC `"YYYY-MM-DD"`
  - `iso(ms)` → ISO 8601 or `null`
- `readPayload(c)` (`src/lib/http.ts`) parses a JSON object when `Content-Type` includes `application/json`, otherwise form fields (`c.req.parseBody()`); returns `null` if parsing fails. `fieldStr(v)` coerces strings/numbers/booleans/objects into a string.
- `randomHex(bytes)` / `randomTrxId()` / `timingSafeEqualString(a, b)` live in `src/lib/crypto.ts`.
- `safeWaitUntil(c, promise)` (`src/lib/http.ts`) schedules background work with `c.executionCtx.waitUntil`, catching/logging errors and tolerating contexts without an ExecutionContext.

---

## Credentials & authentication

Seeded fake merchants (`src/db/seed.sql`, `api_keys.vendor = 'paystation'`):

| merchantId | password | label |
|---|---|---|
| `204-16537301811` | `gamepass` | PayStation docs example merchant |
| `104-1653730183` | `gamecoderstorepass` | PayStation public sandbox test merchant |

(Also visible on `/__admin`.)

Rules:

- **Initiate payment:** body must contain `merchantId` + `password`. The handler looks up `api_keys WHERE vendor='paystation' AND key=merchantId AND enabled=1` and compares `secret` vs password with `timingSafeEqualString`. Missing/unknown merchant or wrong password → HTTP **200** with `{"status_code":"2001","status":"failed","message":"Invalid Token."}`.
- **Status v1/v2:** only the `merchantId` **header** is checked (header names are case-insensitive); no password is accepted or required. Missing/unknown header → same `2001 Invalid Token.` body over HTTP 200.
- Passwords are stored plaintext in D1 **only because they are fake simulator values**. Never seed real credentials.

---

## Data model

Schema lives in `src/db/schema.sql`. Inspect local state with:

```bash
npx wrangler d1 execute sims --local --command "SELECT * FROM paystation_transactions ORDER BY created_at DESC LIMIT 10"
npx wrangler d1 execute sims --local --command "SELECT * FROM ipn_deliveries ORDER BY created_at DESC LIMIT 10"
```

### `api_keys` (shared with GotiSMS)

| Column | Notes |
|---|---|
| `vendor` | `'paystation'` for this sim |
| `key` | PayStation `merchantId` |
| `secret` | PayStation `password` (fake) |
| `customer_id` | unused for PayStation (nullable) |
| `label` | human description shown on admin |
| `enabled` | `1` = active; `0` disables merchant (auth fails) |
| `created_at` | epoch ms |
| PK | `(vendor, key)` |

### `paystation_transactions`

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT PK | `crypto.randomUUID()` |
| `invoice_number` | TEXT | unique per merchant (`UNIQUE (merchant_id, invoice_number)`) |
| `merchant_id` | TEXT | `merchantId` from initiate |
| `payment_amount` | INTEGER | integer BDT, > 0 |
| `currency` | TEXT | default `BDT` |
| `pay_with_charge` | INTEGER | `0` or `1` |
| `reference` | TEXT nullable | optional |
| `cust_name`, `cust_phone`, `cust_email` | TEXT | required at initiate |
| `cust_address`, `checkout_items`, `opt_a`, `opt_b`, `opt_c` | TEXT nullable | optional (objects serialized via `fieldStr`) |
| `callback_url` | TEXT | IPN target URL (validated http/https + SSRF guard) |
| `emi` | INTEGER | `0` or `1` (default 0) |
| `checkout_token` | TEXT | 32 lowercase hex chars (`randomHex(16)`), secret part of the checkout URL |
| `status` | TEXT | `processing` \| `success` \| `failed` \| `refund` (refund is not currently produced by any route) |
| `channel` | TEXT nullable | checkout flow used: `quick` (legacy `/pay`), `card`, `mfs`; `NULL` until a flow completes/fails |
| `failure_reason` | TEXT nullable | reason shown on the declined checkout page for `failed` rows (set by card/MFS definitive failures; cleared on success; `NULL` for legacy quick decline) |
| `trx_id` | TEXT nullable | 12 uppercase alphanumerics generated on approval |
| `payment_method` | TEXT nullable | canonical lowercase id: `bkash` \| `nagad` \| `rocket` \| `upay` \| `mastercard` \| `visa` \| `amex` \| `diners` \| `jcb` \| `discover` \| `maestro` \| `unionpay` |
| `payer_mobile_no` | TEXT nullable | legacy quick: submitted phone (falls back to `cust_phone`); card: `txn.cust_phone`; MFS: normalized **local** account number (`01XXXXXXXXX`) |
| `created_at` | INTEGER | epoch ms |
| `updated_at` | INTEGER | epoch ms |
| `paid_at` | INTEGER nullable | epoch ms when approved (`success`) |

Indexes: `idx_ps_txn_merchant_created(merchant_id, created_at)`, `idx_ps_txn_trx_id(trx_id)`.

### `ipn_deliveries`

| Column | Notes |
|---|---|
| `id` | UUID PK |
| `transaction_id` | references `paystation_transactions.id` (no FK constraint) |
| `url` | snapshot of `callback_url` at queue time |
| `payload` | JSON string of the IPN body |
| `attempts` | number of attempts already claimed |
| `max_attempts` | default `3` (`IPN_MAX_ATTEMPTS`) |
| `status` | `pending` \| `retrying` \| `delivered` \| `failed` |
| `next_attempt_at` | epoch ms when the next attempt may run; `NULL` once terminal |
| `last_http_status` | INTEGER nullable (null for network/timeout errors) |
| `last_response` | first 500 chars of response body, or `NULL` if empty |
| `last_error` | error string on failure, `NULL` on success |
| `created_at`, `updated_at` | epoch ms |
| `delivered_at` | epoch ms on success, else `NULL` |

Indexes: `idx_ipn_due(status, next_attempt_at)`, `idx_ipn_txn(transaction_id, created_at)`.

---

## Endpoint contracts

All PayStation JSON responses use `Content-Type: application/json`. Remember the **status-code convention**: business errors return HTTP **200** with `status_code` in the body. Only malformed request bodies (HTTP 400), the magic timeout (HTTP 504, plain text), the info page (HTML), and checkout errors use non-200 HTTP codes.

### `GET /paystation` (info page, no auth)

Renders `src/views/sim-info.eta` via `pages.simInfo`. Content includes base URL, upstream docs link, endpoint table, and a notes list reflecting every quirk/magic value below. **If you change behavior, update the `notes` array in the `paystation.get("/")` handler.**

### `POST /paystation/initiate-payment`

Creates a `processing` transaction and returns a simulated Hosted Checkout URL.

**Request parsing:** content type containing `application/json` → body must parse as a JSON object; otherwise treated as form fields (`parseBody`: urlencoded/multipart, the way PayStation's curl snippets send data). Unparseable body → **HTTP 400** `{"status_code":"400","status":"failed","message":"Invalid request body."}`.

**Auth:** `merchantId` + `password` (see above). Auth runs before field validation: missing either → `2001 Invalid Token.` → wrong creds → same.

**Body parameters**

| Param | Required | Rules / behavior |
|---|---|---|
| `merchantId` | yes | must match enabled PayStation key |
| `password` | yes | must match key secret |
| `invoice_number` | yes | trimmed; unique per merchant |
| `payment_amount` | yes | positive integer, digits only (`/^\d+$/`, safe integer) → stored as number |
| `cust_name`, `cust_phone`, `cust_email` | yes | trimmed; non-empty |
| `callback_url` | yes | must parse as `http:` or `https:` URL; private/local hosts blocked for non-local requests (see SSRF guard) |
| `pay_with_charge` | no (default `0`) | if supplied must be `0` or `1` |
| `emi` | no (default `0`) | if supplied must be `0` or `1` |
| `currency` | no (default `BDT`) | trimmed string |
| `reference`, `cust_address`, `checkout_items`, `opt_a`, `opt_b`, `opt_c` | no | trimmed; empty → `NULL`; object/array values JSON-stringified by `fieldStr` |

**Validation failures** (all HTTP **200**, `status:"failed"`):

| Condition | `status_code` | `message` |
|---|---|---|
| Missing one or more of the required fields | `"400"` | `Missing required field(s): <comma-separated field names>.` |
| Bad amount | `"400"` | `Invalid payment_amount. Expected a positive integer.` |
| Bad `pay_with_charge` | `"400"` | `Invalid pay_with_charge. Use 1 (customer pays charge) or 0 (merchant pays charge).` |
| Bad `emi` | `"400"` | `Invalid emi. Use 1 or 0.` |
| Bad URL / scheme | `"400"` | `Invalid callback_url.` |
| Private/local callback host from a non-local request | `"400"` | `Invalid callback_url. It must be publicly reachable from the simulator (localhost/private addresses are only allowed for local dev requests).` |
| Duplicate invoice for the same merchant | `"1008"` | `Duplicate invoice number.` |
| Bad merchant/password | `"2001"` | `Invalid Token.` |

**Magic timeout:** after auth and field validation (before duplicate/insert), if `payment_amount === 888` the handler returns **HTTP 504**, `Content-Type: text/plain; charset=utf-8`, body `Gateway Timeout (simulated by paystation-sim)`. No row is created.

**Success response (HTTP 200):**

```json
{
  "status_code": "200",
  "status": "success",
  "message": "Payment Link Created Successfully.",
  "payment_amount": "100",
  "invoice_number": "90011335545343",
  "payment_url": "https://ess.mrmeaow.workers.dev/paystation/checkout/<uuid>/<32-hex-token>"
}
```

- `payment_amount` is a **string** here.
- `payment_url` is built from the request origin: `${origin}/paystation/checkout/${id}/${checkout_token}` — works locally and in staging without config.
- Side effects: inserts `paystation_transactions` row (`status='processing'`, `checkout_token=randomHex(16)`, timestamps now); `trx_id`, `payment_method`, `payer_mobile_no`, `paid_at` are `NULL`.
- Duplicate race protection: pre-check `SELECT` plus catch of `UNIQUE` constraint error → `1008`.

**Example (form-encoded, docs-style):**

```bash
curl -s -X POST "http://127.0.0.1:8787/paystation/initiate-payment" \
  -H "Accept: application/json" \
  -d "merchantId=204-16537301811" -d "password=gamepass" \
  -d "invoice_number=INV-$(date +%s)" -d "currency=BDT" -d "payment_amount=100" \
  -d "pay_with_charge=0" -d "reference=Order ref" \
  -d "cust_name=Test User" -d "cust_phone=01712345678" -d "cust_email=test@example.com" \
  -d "callback_url=https://example.com/payment/ipn" -d "checkout_items=order-1"
```

(JSON body with the same field names also works.)

### Test cards & checkout test data

The card flow accepts **only** PayStation's documented test cards (25 cards). Expiry is **any future `MM/YY` (or `MM/YYYY`)** with suggested value **`12/30`**; CVV is **`123`** except American Express **`1234`**. The simulator's OTP is **`123456`**.

Cards marked **3DS OTP** require the `POST .../pay-card/otp` step; cards marked **No 3DS** (two non-enrolled UnionPay cards) are captured immediately when the card form is submitted.

| Network (method id) | Card number (as displayed) | 3-D Secure |
|---|---|---|
| Mastercard (`mastercard`) | `5123 4500 0000 0008` | 3DS OTP |
| Mastercard | `2223 0000 0000 0007` | 3DS OTP |
| Mastercard | `5111 1111 1111 1118` | 3DS OTP |
| Mastercard | `2223 0000 0000 0023` | 3DS OTP |
| Visa (`visa`) | `4508 7500 1574 1019` | 3DS OTP |
| Visa | `4012 0000 3333 0026` | 3DS OTP |
| American Express (`amex`, CVV `1234`) | `3718 816344 98004` | 3DS OTP |
| American Express (`amex`, CVV `1234`) | `3718 811271 60004` | 3DS OTP |
| American Express (`amex`, CVV `1234`) | `3718 812455 60002` | 3DS OTP |
| American Express (`amex`, CVV `1234`) | `3718 819117 67006` | 3DS OTP |
| Diners Club (`diners`) | `3012 3400 0000 00` | 3DS OTP |
| Diners Club | `3625 9600 0000 12` | 3DS OTP |
| JCB (`jcb`) | `3528 0000 0000 0007` | 3DS OTP |
| JCB | `3528 1111 0000 0001` | 3DS OTP |
| Discover (`discover`) | `6011 0031 7998 8686` | 3DS OTP |
| Discover | `6011 9632 8009 9774` | 3DS OTP |
| Maestro (`maestro`) | `5000 0000 0000 0000 005` | 3DS OTP |
| Maestro | `5666 5555 4444 3333` | 3DS OTP |
| UnionPay (`unionpay`) | `6201 0899 9999 5464` | 3DS OTP |
| UnionPay | `6201 0899 9999 1455` | 3DS OTP |
| UnionPay | `6201 0899 9999 4020` | 3DS OTP |
| UnionPay | `6201 0899 9999 9300` | 3DS OTP |
| UnionPay | `6201 0899 9999 4749` | 3DS OTP |
| UnionPay | `6214 2399 9999 9611` | No 3DS (captures immediately) |
| UnionPay | `6214 2399 9999 9546` | No 3DS (captures immediately) |

Card input validation order (`validateCardInput`):

1. Strip spaces/dashes; must be 12–19 digits → else inline error `Enter a valid card number.`
2. Exact match in `TEST_CARDS`; if absent: fails Luhn → `Invalid card number.`; passes Luhn → `Unknown test card. Use one of the simulator test cards listed below.`
3. Expiry matches `MM/YY` or `MM/YYYY` with month 01–12 → else `Enter expiry as MM/YY.`; expired when the first day of the month after expiry ≤ now (UTC) → `Card has expired.`
4. CVV must be digits of expected length (4 for Amex, 3 otherwise) → else `Enter the 4-digit CVV.` / `Enter the 3-digit CVV.`; must equal the card's expected test CVV → else `Incorrect CVV. Use the test CVV shown in the simulator test data.`

All four are **inline errors** rendered on the processing checkout page (HTTP 200); the transaction remains `processing` so the payer can correct details and retry.

**Mobile banking (MFS) test data:** providers are `bkash`, `nagad`, `rocket`, `upay`. Any valid BD mobile number (`01712345678`, `8801712345678`, `+8801712345678`; normalized to local `01XXXXXXXXX` for storage/display and international `8801XXXXXXXXX` internally) works with demo PIN **`1234`** (4 digits). Magic accounts (checked after PIN):

| Trigger | Definitive outcome |
|---|---|
| PIN is not 4 digits / account format invalid / provider invalid | Inline error; transaction stays `processing` (retryable) |
| Wrong 4-digit PIN (not `1234`) | `failed`, `failure_reason: "Incorrect PIN."` |
| Valid mobile ending local digits `0000` | `failed`, `failure_reason: "Insufficient balance in the mobile account."` |
| Valid mobile ending local digits `9999` | `failed`, `failure_reason: "Mobile account is not registered."` |
| Valid account + PIN `1234` | `success`, method id stored, `payer_mobile_no` = local account, IPN queued |

### Checkout page — `GET /paystation/checkout/:id/:token`

Simulated Hosted Checkout for humans/testers (not part of PayStation's server API). Renders `pages.paystationCheckout` (`src/views/paystation-checkout.eta`) via `renderCheckoutPage`.

- `getCheckoutTxn`: looks up transaction by `id`, compares `checkout_token` with `token` via `timingSafeEqualString`; missing txn or mismatch → **HTTP 404** plain text `Checkout session not found`.
- Data passed to the template (built by `renderCheckoutPage`):
  - `txn`: `{ id, invoice_number, merchant_id, payment_amount, currency, status, trx_id, payment_method (display name or null), payer_mobile_no, cust_name, cust_phone, cust_email, callback_url, reference, order_date_time (formatted created_at), channel, failure_reason }`
  - `statusClass`, `isProcessing` (`status === "processing"`)
  - `methods`: all 12 `[{ id, label }]`; `mfsMethods`: the 4 MFS providers `[{ id, label }]`
  - `actionBase`: `${origin}/paystation/checkout/${id}/${token}` (form action prefix)
  - `banner`: query `replayed=1` → `IPN replay queued — see the delivery log below.`; `replayed=0` → `Nothing to replay: Merchant IPN is only sent for successful transactions.`; else `null`
  - `error`: inline error banner text (from POST renders) or `null`
  - `otpStep`: `null` or `{ card_number, expiry, cvv, last4, networkLabel }` when showing the 3DS authentication step
  - `cardForm`: `{ card_number, expiry, card_name }` (retained on inline errors; CVV is never echoed)
  - `mfsForm`: `{ method, account }` (retained on inline errors; PIN is never echoed)
  - `testCardGroups`: grouped test-card rows `[{ networkLabel, cards: [{ number, display, threeDs, cvv, expiry }] }]`; `demoPin` (`1234`), `simOtp` (`123456`)
  - `deliveries`: latest **25** IPN rows for the transaction (`ORDER BY created_at DESC, id DESC`), each `{ created_at (formatted), status, status_class, attempts, max_attempts, last_http_status, last_error, last_response }`
- Page sections / states:
  - **Always:** summary card (invoice, amount, status pill, merchant, customer, reference, callback URL, created; plus trx_id / display method / payer mobile / channel when present), and the **IPN delivery log** card at the bottom (last 25 rows; queued time, status pill, `attempts/max_attempts`, last HTTP status `—` if null, last error or response or `—`) + retry explanation.
  - **`processing` + `otpStep` set:** "Authenticate your payment" 3DS OTP form (hidden `card_number`, `expiry`, `cvv`; input `otp`, maxlength 6, autofocus; hint shows simulator OTP). Form posts to `{actionBase}/pay-card/otp`. Inline error banner if `error` (e.g. malformed OTP). "Back" link returns to the main checkout GET.
  - **`processing` (main):** optional inline error banner (`banner-error`); **Pay with card** form (`POST {actionBase}/pay-card`: `card_number`, `expiry`, `cvv`, optional `card_name`; HTML ids `card_number`, `expiry`, `cvv`); **Pay with mobile banking** form (`POST {actionBase}/pay-mfs`: select `method` from MFS providers, `account`, `pin`); collapsed `<details>` **Simulator test data** panel listing all test cards grouped by network with 3DS/CVV/expiry and **Use card** buttons (inline page script fills the card form fields), plus MFS/OTP/PIN rules; collapsed `<details>` **Quick simulate** section with the legacy direct form (`POST {actionBase}/pay`: method/phone/outcome directly, heading "Choose payment outcome").
  - **`success`:** "Payment captured" + form `POST {actionBase}/replay-ipn` with **Replay IPN** button.
  - **`failed`:** "Payment declined"; if `failure_reason` present shows `Reason: <failure_reason>`; note that v1 resolves `Failed` and no IPN is sent.

### `POST /paystation/checkout/:id/:token/pay-card`

Realistic card form submission. Accepts `application/x-www-form-urlencoded` (or multipart) body:

| Field | Rules |
|---|---|
| `card_number` | trimmed; spaces/dashes stripped; validated by `validateCardInput` (test-card dataset only) |
| `expiry` | trimmed `MM/YY` or `MM/YYYY`, future month |
| `cvv` | trimmed digits; expected length/value for the matched test card (`123`, or `1234` for Amex) |
| `card_name` | optional; trimmed and capped at 80 chars; echoed back on inline errors only (never persisted) |

- Unknown txn/token → 404 `Checkout session not found`.
- If `txn.status !== "processing"` → **303** redirect to checkout page; no state change.
- **Inline validation failure** (`validateCardInput` returns `{ ok:false, error }`) → **HTTP 200** rendering the main processing page with `error` banner and `cardForm` retained. The transaction stays `processing`; no IPN, no method stored.
- **Valid 3DS-enrolled card** → **HTTP 200** rendering the OTP step (`otpStep` set, hidden inputs carry the normalized card number + expiry + cvv so the OTP submit can re-validate). Transaction still `processing`; nothing persisted yet.
- **Valid non-3DS card** (`threeDs: false`, the two `6214…` UnionPay cards) → immediately `completeTxnSuccess` with `{ method: card.network, payerMobile: txn.cust_phone, channel: "card" }`, then `queueIpnAndAttempt`; returns **303** to checkout URL.
- Card details are never stored in D1: only `payment_method` (network id), `payer_mobile_no` (= customer phone for card flows), `channel='card'`, `trx_id`, `paid_at`.

### `POST /paystation/checkout/:id/:token/pay-card/otp`

3-D Secure OTP authentication step. Form body:

| Field | Rules |
|---|---|
| `card_number`, `expiry`, `cvv` | hidden fields from the OTP page; re-validated with `validateCardInput` |
| `otp` | trimmed; must match `/^\d{6}$/` for inline validation, then must equal `SIM_OTP` (`"123456"`) |

- Unknown txn/token → 404; non-processing txn → 303 redirect to checkout.
- Card fields fail re-validation → HTTP 200 main processing page with inline `error` (retry from scratch); valid card that is not 3DS-enrolled → HTTP 200 inline `error: "This card does not require OTP authentication."`.
- Malformed OTP (not exactly 6 digits) → HTTP 200 OTP step with inline `error: "Enter the 6-digit OTP."` (transaction stays `processing`).
- Wrong 6-digit OTP → `failTxn(env, txn, "3-D Secure authentication failed — incorrect OTP.", "card")` then **303** redirect to checkout (`Payment declined` page shows the reason). Transaction `failed`, `trx_id` NULL, no IPN.
- Correct OTP → `completeTxnSuccess` with `{ method: card.network, payerMobile: txn.cust_phone, channel: "card" }`, `queueIpnAndAttempt`, then **303** redirect to checkout (`Payment captured`; IPN fires).

### `POST /paystation/checkout/:id/:token/pay-mfs`

Mobile banking (bKash/Nagad/Rocket/Upay) flow. Form body:

| Field | Rules |
|---|---|
| `method` | one of `bkash`, `nagad`, `rocket`, `upay` (else inline error `Choose a mobile banking provider.`) |
| `account` | trimmed; must normalize as BD mobile via `normalizeBdMobile` (else inline error `Enter a valid mobile number (e.g. 01712345678).`) |
| `pin` | trimmed; must match `/^\d{4}$/` (else inline error `Enter your 4-digit PIN.`) |

- Unknown txn/token → 404; non-processing txn → 303 redirect to checkout.
- Inline format errors render the main processing page with the `error` banner + `mfsForm` retained (PIN never echoed); transaction stays `processing`.
- Definitive checks (in this order):
  1. `pin !== MFS_DEMO_PIN` (`"1234"`) → `failTxn` reason `"Incorrect PIN."`, channel `mfs`.
  2. normalized local account ends with `"0000"` → reason `"Insufficient balance in the mobile account."`.
  3. normalized local account ends with `"9999"` → reason `"Mobile account is not registered."`.
- Otherwise `completeTxnSuccess` with `{ method, payerMobile: mobile.local, channel: "mfs" }`, `queueIpnAndAttempt`, then **303** redirect to checkout.
- Failures set `status='failed'`, `failure_reason`, `channel='mfs'`, clear `payment_method`/`payer_mobile_no`, keep `trx_id` NULL, and fire no IPN.
- Stored for success: `payment_method` = provider id, `payer_mobile_no` = local normalized number (`01XXXXXXXXX`), `channel='mfs'`.

### `POST /paystation/checkout/:id/:token/pay` (legacy quick simulator)

Direct-outcome control (no card/MFS auth). Preserved for automation + smoke tests; the checkout page exposes it inside the collapsed **Quick simulate** `<details>` block.

Form fields:

| Field | Rules |
|---|---|
| `outcome` | `success` or `failed` |
| `method` | any id in `METHOD_IDS` (all 12 methods: bkash, nagad, rocket, upay, mastercard, visa, amex, diners, jcb, discover, maestro, unionpay) |
| `phone` | trimmed; empty → falls back to `txn.cust_phone` |

- Unknown txn/token → 404 `Checkout session not found`.
- Invalid `outcome` or `method` → **HTTP 400** plain text `Invalid checkout action`.
- If `txn.status !== "processing"` → **303** redirect to checkout; no state change (double-submit safe).
- `outcome=success`: `completeTxnSuccess` with `{ method, payerMobile: phone, channel: "quick" }` → guarded conditional `UPDATE ... WHERE id=? AND status='processing'` sets `status='success'`, `trx_id=randomTrxId()` (12 chars A-Z0-9), `payment_method=method`, `payer_mobile_no=phone`, `paid_at=now`, `updated_at=now`, `channel='quick'`, `failure_reason=NULL`. If 1 row changed → re-fetch, `createIpnDelivery`, `safeWaitUntil(attemptIpnDelivery)`. Returns **303**.
- `outcome=failed`: `failTxn(env, txn, null, "quick")` → `status='failed'`, `payment_method=NULL`, `payer_mobile_no=NULL`, `failure_reason=NULL`, `updated_at=now`, `channel='quick'`. `trx_id` stays NULL; no IPN. Returns **303**.

Method display mapping (`displayMethod`): `bkash→bKash`, `nagad→Nagad`, `rocket→Rocket`, `upay→Upay`, `mastercard→Mastercard`, `visa→Visa`, `amex→American Express`, `diners→Diners Club`, `jcb→JCB`, `discover→Discover`, `maestro→Maestro`, `unionpay→UnionPay`.

Shared success/fail invariants:

- `completeTxnSuccess` generates the 12-char `trx_id` inside its conditional `UPDATE`; if the guard matches 0 rows (already completed/failed) it returns `null` and no second IPN delivery is queued.
- `failTxn` is guarded by `status='processing'`; it clears `payment_method` and `payer_mobile_no`, stores `failure_reason` and `channel`.
- Only success paths call `queueIpnAndAttempt` (IPN is success-only).
- `payment_method` stored is always the canonical lowercase id; v1 returns it verbatim (lowercase), v2/IPN convert via `displayMethod` (e.g. `American Express`).

### `POST /paystation/checkout/:id/:token/replay-ipn`

- Unknown txn/token → 404.
- Uses `queueIpnReplay(env, txn)`: only allowed if `txn.status === 'success'` and `txn.trx_id` is set (i.e. stored `status='success'` and `trx_id` non-null).
- Creates a **new** `ipn_deliveries` row (fresh id, `attempts=0`, fresh payload built from the current transaction), attempts it in the background with `waitUntil`, and redirects:
  - success → `303 {actionBase}?replayed=1`
  - not replayable → `303 {actionBase}?replayed=0`
- This simulates duplicate deliveries; merchant handlers must be idempotent (dedupe on `invoice_number`/`trx_id`).

### `POST /paystation/transaction-status` (Transaction Status v1)

**Headers:** `merchantId` (required).
**Body:** form-encoded (docs style) or JSON object — `invoice_number` (required, trimmed). Parsed with `readPayload`.

| Condition | HTTP | Body |
|---|---|---|
| Missing `merchantId` header | 200 | `{"status_code":"2001","status":"failed","message":"Invalid Token."}` |
| Unparseable body | 400 | `{"status_code":"400","status":"failed","message":"Invalid request body."}` |
| Missing `invoice_number` | 200 | `{"status_code":"400","status":"failed","message":"Missing required field: invoice_number."}` |
| Unknown/disabled merchant | 200 | `2001 Invalid Token.` |
| No row for `(merchant_id, invoice_number)` | 200 | `{"status_code":"2001","status":"failed","message":"Transaction not found in system"}` |
| Found | 200 | success JSON below |

**Success response:**

```json
{
  "status_code": "200",
  "status": "success",
  "message": "Transaction found",
  "data": {
    "invoice_number": "2021252525",
    "trx_status": "Success",
    "trx_id": "10XB9900",
    "payment_amount": "100.00",
    "order_date_time": "2026-12-18 14:24:56",
    "payer_mobile_no": "01712345678",
    "payment_method": "bkash",
    "reference": "Some Ref Info",
    "checkout_items": "order-1"
  }
}
```

Field formatting (v1):

| Field | Rule |
|---|---|
| `trx_status` | `capStatus(txn.status)`: `Processing` / `Success` / `Failed` / `Refund` (**capitalized**) |
| `trx_id` | `txn.trx_id ?? ""` |
| `payment_amount` | `txn.payment_amount.toFixed(2)` **string** (`"100.00"`) |
| `order_date_time` | `fmtDateTime(txn.created_at)` (order creation, not paid time) |
| `payer_mobile_no` | full stored number or `""` |
| `payment_method` | canonical **lowercase id** (`bkash`, `nagad`, …) or `""` |
| `reference`, `checkout_items` | stored value or `""` |

Lookup is by `merchant_id + invoice_number`, so `processing` and `failed` transactions are visible here.

### `POST /paystation/v2/transaction-status` (Transaction Status v2)

**Headers:** `merchantId`, plus `Content-Type: application/json` per docs.
**Body:** JSON object `{ "trxId": "..." }` (parsed via `readPayload`, so form-encoded `trxId` also works as a dev convenience). `trxId` required & trimmed.

| Condition | HTTP | Body |
|---|---|---|
| Missing `merchantId` header | 200 | `2001 Invalid Token.` |
| Unparseable body | 400 | `400 Invalid request body.` |
| Missing `trxId` | 200 | `{"status_code":"400","status":"failed","message":"Missing required field: trxId."}` |
| Unknown/disabled merchant | 200 | `2001 Invalid Token.` |
| No row for `(merchant_id, trx_id)` | 200 | `{"status_code":"2001","status":"failed","message":"Transaction not found in system"}` |
| Found | 200 | success JSON below |

Lookup is by `merchant_id + trx_id`. Since `trx_id` is only assigned on approval, only `success` transactions are found (before payment / after decline v2 returns `2001 Transaction not found in system`).

**Success response:**

```json
{
  "status_code": "200",
  "status": "success",
  "message": "Transaction found",
  "data": {
    "invoice_number": "59734251219",
    "trx_status": "success",
    "trx_id": "CG20D8AYB4121",
    "trx_amount": 2,
    "trx_date": "2026-12-18",
    "request_amount": "2.00",
    "payment_amount": "2.00",
    "order_date_time": "2026-12-18 20:21:13",
    "payer_mobile_no": "017*******",
    "payment_method": "bKash",
    "reference": "Event Ticket"
  }
}
```

Field formatting (v2):

| Field | Rule |
|---|---|
| `trx_status` | raw lowercase status (`success` / `processing` / `failed` / `refund`) |
| `trx_id` | `txn.trx_id ?? ""` |
| `trx_amount` | **number** (integer BDT) |
| `trx_date` | `fmtDate(txn.paid_at ?? txn.created_at)` → `YYYY-MM-DD` |
| `request_amount`, `payment_amount` | `.toFixed(2)` **strings** |
| `order_date_time` | `fmtDateTime(txn.created_at)` |
| `payer_mobile_no` | `maskPhone(...)`: digits-only, first 3 chars + `*******`; empty stored value → `""` |
| `payment_method` | `displayMethod(id)` (`bKash`, `Nagad`, …) or `""` |
| `reference` | stored value or `""` |

### Merchant IPN (outbound `POST` to `callback_url`)

The simulator delivers an IPN **only** after a successful checkout approval (and on Replay). Full engine details are in [IPN delivery engine](#ipn-delivery-engine).

**Payload builder (`buildIpnPayload(txn)`):**

```json
{
  "invoice_number": "17874750000",
  "trx_status": "Success",
  "trx_id": "CG20D8AYB4121",
  "trx_amount": 600,
  "order_date_time": "2026-08-01 15:52:28",
  "payment_method": "Nagad",
  "reference": "Nagad"
}
```

| Field | Rule |
|---|---|
| `invoice_number` | `txn.invoice_number` |
| `trx_status` | always `"Success"` (capitalized) |
| `trx_id` | `txn.trx_id ?? ""` |
| `trx_amount` | JSON **number** = `txn.payment_amount` (integer BDT) |
| `order_date_time` | `fmtDateTime(txn.paid_at ?? txn.updated_at)` |
| `payment_method` | display name (`bKash`, `Nagad`, …) or `""` |
| `reference` | included **only if** `txn.reference` is truthy; omitted otherwise |

**Delivery request:** `POST {callback_url}`, headers `Content-Type: application/json` and `User-Agent: ext-svc-sims-paystation-ipn/1.0`. **No signature, no auth header** — flat JSON, success-only, mirroring PayStation's docs. Merchant must respond 2xx to acknowledge; non-2xx/timeouts retry. Recommended merchant-side checks (also good test assertions): invoice exists/pending, `trx_status === "Success"`, `trx_amount` matches expected amount, dedupe by `trx_id`/`invoice_number` (duplicates are possible via retries and Replay).

---

## Fidelity quirks & invariants (preserve these)

| # | Quirk | Where implemented |
|---|---|---|
| 1 | `status_code` is a **JSON string** (`"200"`, `"1008"`, `"2001"`, `"400"`), not a number | `psJson` / `psFail`, every route |
| 2 | Business errors return **HTTP 200** with `status:"failed"`; only malformed body is HTTP 400 and magic timeout is HTTP 504 (plain text) | `psFail` / route returns |
| 3 | `trx_status` casing differs: **v1 capitalized**, **v2 lowercase**, **IPN `Success`** | `capStatus`, v1 data, v2 data, `buildIpnPayload` |
| 4 | `payment_method`: v1 lowercase id, v2/IPN display name | v1 data (`txn.payment_method`), v2 (`displayMethod`), IPN (`displayMethod`) |
| 5 | Money: v1 `payment_amount` string `"100.00"`; v2 `trx_amount` number + `request_amount`/`payment_amount` strings; initiate `payment_amount` string `"100"`; IPN `trx_amount` number | each formatter |
| 6 | v1 `payer_mobile_no` full / v2 masked first-3-digits + `*******` | `maskPhone` |
| 7 | Only `successful` payments have `trx_id`; v2 lookup by `trxId` cannot find `processing`/`failed` | `paystation.ts` checkout pay + v2 handler |
| 8 | Status endpoints authenticate with `merchantId` **header only** — no password; initiate with `merchantId`+`password` body | route handlers |
| 9 | IPN is unsigned, flat JSON, success-only; restore/retry semantics on non-2xx; replay produces duplicates | `buildIpnPayload`, `attemptIpnDelivery` |
| 10 | Dates are UTC; `order_date_time` format `YYYY-MM-DD HH:MM:SS`; v2 `trx_date` `YYYY-MM-DD` | `src/lib/time.ts` |
| 11 | `payment_amount=888` → HTTP 504 without creating a row | initiate handler |
| 12 | `callback_url` private/loopback hosts rejected for non-local requests; allowed for local dev requests | `isLocalOrPrivateHostname` |
| 13 | Methods cover 12 ids (4 MFS providers + 8 card networks); v1 stores/returns canonical lowercase ids, v2/IPN use display names via `displayMethod` | `METHODS`, `displayMethod` |
| 14 | Checkout has realistic card + MFS flows plus the legacy quick flow; `channel` records `card`/`mfs`/`quick`, `failure_reason` holds the declined reason shown on the checkout page | `completeTxnSuccess`, `failTxn`, `renderCheckoutPage` |
| 15 | Inline card/MFS format errors (bad card number, unknown test card, expired date, wrong CVV, invalid mobile/PIN format) return HTTP 200 and leave the txn `processing` (retryable) — they do not set `failed` | `validateCardInput`, `normalizeBdMobile`, `pay-card`/`pay-mfs` handlers |
| 16 | Definitive auth failures — wrong 6-digit OTP (`"3-D Secure authentication failed — incorrect OTP."`), wrong MFS PIN (`"Incorrect PIN."`), MFS local digits ending `0000` (`"Insufficient balance in the mobile account."`), ending `9999` (`"Mobile account is not registered."`) — mark `failed`, clear method/phone/trx, store `failure_reason` + `channel`, no IPN | `failTxn`, `pay-card/otp`, `pay-mfs` |
| 17 | Card flow accepts the documented 25-card `TEST_CARDS` dataset only; expiry is future `MM/YY` or `MM/YYYY`, CVV `123` (`1234` Amex); non-3DS UnionPay `6214…` cards skip OTP; card number/CVV/cardholder name are never persisted | `validateCardInput`, `TEST_CARDS`, checkout handlers |

---

## Checkout view & UI editing

- Template: `src/views/paystation-checkout.eta`. Rendered by `pages.paystationCheckout` (`src/views/index.ts`), which injects shared CSS (`src/views/ui.ts` → `it.css`). All checkout page data is assembled in `renderCheckoutPage` (`src/sims/paystation.ts`); `GET` uses it for banners and POST handlers reuse it for inline errors + the OTP step so page/state stay consistent.
- States rendered by the template:
  1. `isProcessing && otpStep` → 3DS "Authenticate your payment" form (`POST {actionBase}/pay-card/otp`, hidden `card_number`/`expiry`/`cvv`, input `otp`, error banner if `error`).
  2. `isProcessing` → optional `error` banner; card form (`POST .../pay-card`; ids `card_number`, `expiry`, `cvv` + optional `card_name`); MFS form (`POST .../pay-mfs`; select `method` from `mfsMethods`, `account`, `pin`); collapsed test-data `<details>` (cards grouped by `testCardGroups`, **Use card** buttons with `data-card`/`data-expiry`/`data-cvv`, MFS/OTP/PIN rules, `#fill-note`); collapsed quick-simulate `<details>` containing the legacy `POST .../pay` form (heading `Choose payment outcome`).
  3. `status === "success"` → "Payment captured" + Replay IPN form.
  4. otherwise (`failed`) → "Payment declined" + optional `Reason: <failure_reason>`.
  5. IPN delivery log card always rendered at the bottom.
- The inline `<script>` at the bottom wires `[data-fill-card]` buttons to fill `#card_number`, `#expiry`, `#cvv` and updates `#fill-note`; it contains no Eta interpolation and no user data — keep it static.
- Eta syntax used: `<%= expr %>` escaped output, `<%~ expr %>` raw output (only `it.css`), `<% code %>` control flow. Autoescape is enabled at build time in `scripts/build-views.mjs`.
- **Always rebuild after editing a `.eta` file:** `npm run build:views` (produces `src/views/generated.ts`; `typecheck` / `dev` / `deploy` also trigger it via pre-hooks). If running `wrangler dev` directly, run `npm run build:views` yourself.
- Adding fields/flows:
  - New card form input → add it in the card `<form>`, parse in the `POST .../pay-card` handler via `fieldStr(form.<name>)`, validate explicitly, and persist through `completeTxnSuccess`/`failTxn` if needed. Keep inline errors as HTTP 200 page renders (`renderCheckoutPage(..., { error, cardForm })`).
  - New MFS provider → add its id to `METHODS` and `MFS_METHOD_IDS` (it then appears in `mfsMethods`, is accepted by `pay-mfs`, and is a valid legacy quick method). No schema change (`payment_method` is text).
  - New test card → append to `TEST_CARDS` with matching `network`, `networkLabel`, `threeDs`, `cvv`, expiry; `TEST_CARD_GROUPS` is derived from `CARD_NETWORK_ORDER` + `TEST_CARDS`. Update the test-card table in this doc and smoke coverage. Only documented fake test numbers belong here — never accept real PANs or add real card data.
  - New network → add `{ id, label }` to `METHODS`, add the id to `CardNetwork` + `CARD_NETWORK_ORDER`, add test cards, update docs/smoke; `displayMethod` automatically covers v2/IPN labels while v1 stores/returns the raw lowercase id.
  - Changing OTP/PIN → update `SIM_OTP` / `MFS_DEMO_PIN`, info page notes, test-data panel copy (uses `it.simOtp`/`it.demoPin`), smoke, and this doc.
  - New banner → extend query param handling in `GET /checkout/:id/:token` (or redirect query) and pass `banner` to `renderCheckoutPage`.
- Security/UX notes: the page is accessible to anyone holding the full `payment_url` token (no separate login — inherent for hosted checkout). Card PANs/CVVs/cardholder names are fake test values and are never stored; hidden OTP-step fields exist only so the second request can re-validate the same fake test card statelessly (there is no D1 write between steps). Don't add secrets/PII to template data or the page script.

---

## IPN delivery engine

All functions are in `src/sims/paystation.ts`.

### Queueing

- `createIpnDelivery(env, txn)` inserts a row with: UUID `id`, `transaction_id=txn.id`, `url=txn.callback_url`, `payload=JSON.stringify(buildIpnPayload(txn))`, `attempts=0`, `max_attempts=3`, `status='pending'`, `next_attempt_at=now`, `created_at=now`, `updated_at=now`.
- Trigger points:
  1. Checkout approval (`POST .../pay`, outcome `success`) → new row; immediate background attempt via `safeWaitUntil(c, attemptIpnDelivery(env, deliveryId))`.
  2. Replay from checkout (`POST .../replay-ipn`) or admin (`POST /__admin/replay-ipn`) → `queueIpnReplay` creates a **new** row; immediate background attempt.

### Attempt claim (atomic, double-fire safe)

`attemptIpnDelivery(env, deliveryId)`:

1. Read row; return if missing, status not in (`pending`,`retrying`), or `attempts >= max_attempts`.
2. `now = Date.now()`, `attemptNo = row.attempts + 1`.
3. Conditional claim update:

```sql
UPDATE ipn_deliveries
SET attempts = ?, status = 'retrying', next_attempt_at = ?, updated_at = ?
WHERE id = ? AND attempts = ? AND status IN ('pending','retrying')
  AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
```

   - Bound: `attemptNo`, `now + IPN_FETCH_TIMEOUT_MS + 30_000` (= now + 35s placeholder), `now`, `deliveryId`, `row.attempts`, `now`.
   - If `meta.changes === 0`, another caller (cron or immediate `waitUntil`) already claimed the attempt → return.
4. Perform the POST with `fetch(row.url, ...)`:
   - `method: "POST"`, headers `Content-Type: application/json` + `User-Agent: ext-svc-sims-paystation-ipn/1.0`, `body: row.payload`, `redirect: "manual"`, `signal: AbortSignal.timeout(5000)`.
   - On response: record `httpStatus = res.status`; `responseText = (await res.text())` truncated to 500 chars, `null` when empty; if not 2xx (status < 200 || status >= 300) set error `Non-2xx response (HTTP <status>)`.
   - On thrown error: `httpStatus` stays `null`, `responseText` stays `null`, error = `Timed out after 5000ms` for `TimeoutError`/`AbortError`, else `Request failed: <message or string>`. Note `redirect: "manual"` means 3xx responses are treated as non-2xx failures.
5. Record outcome using `doneAt = Date.now()`:

| Outcome | Row update |
|---|---|
| `httpStatus` in `[200, 299]` | `status='delivered'`, `next_attempt_at=NULL`, `last_http_status`, `last_response`, `last_error=NULL`, `delivered_at=doneAt`, `updated_at=doneAt` |
| Failed and `attemptNo >= max_attempts` | `status='failed'`, `next_attempt_at=NULL`, `last_http_status`, `last_response`, `last_error`, `updated_at=doneAt` |
| Failed and `attemptNo < max_attempts` | `status='retrying'`, `next_attempt_at = doneAt + 30_000 * attemptNo` (**30s after attempt 1, 60s after attempt 2**), `last_http_status`, `last_response`, `last_error`, `updated_at=doneAt` |

Consequences: maximum **3 attempts** total (initial + 2 retries), each with a 5s fetch timeout. `attempts` counts claimed attempts (so `attempts=1` means one HTTP try happened).

### Cron retries (`runIpnRetries`)

```sql
SELECT id FROM ipn_deliveries
WHERE status IN ('pending','retrying')
  AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?
ORDER BY next_attempt_at ASC LIMIT 25
```

Runs for each due row: `await attemptIpnDelivery(env, row.id)`. Called from `src/jobs.ts` every minute (see [Background jobs](#background-jobs)). Because the claim checks `next_attempt_at <= now`, the 30s/60s backoff is honored; with the 1-minute staging cron, retries happen at roughly the next due minute tick.

### Replay semantics

- Replay creates a brand-new `ipn_deliveries` row with the same URL/payload and its own `attempts=0`; it does **not** reset or copy history from earlier rows.
- The delivery log therefore shows multiple rows for the same transaction (original + replays), each with independent status/attempt counts.
- Admin button: `POST /__admin/replay-ipn` (Basic auth; form field `transaction_id`) — looks up txn, calls `queueIpnReplay`, attempts via `waitUntil`, then redirects to `/__admin?banner=replayed` (or `notfound` if transaction missing, `notsuccess` if not successful). Banner strings live in `src/admin.ts` (`BANNERS`).

### SSRF guard on `callback_url`

At `initiate-payment`, after URL/protocol validation:

- `isLocalOrPrivateHostname(hostname)` returns `true` for (case-insensitive, brackets stripped):
  - `localhost`, `*.localhost`, `*.local`, `*.internal`
  - any IPv6 literal (hostname contains `:`)
  - IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12` (second octet 16–31), `192.168.0.0/16`
- Rule: if callback host is local/private **and** the incoming request's own host is **not** local/private → reject with `status_code:"400"` (see message table above). Local dev requests (origin `localhost`/`127.0.0.1`) are allowed to target localhost callbacks (needed by `npm run smoke` and local testing). Public staging backends on Workers work cloud-to-cloud.
- `new URL()` normalization means alternate numeric IP encodings resolve to dotted-quad hostnames before this check.

**Do not remove this guard or add redirects/timeout removal casually** — simulate staging is public internet; the guard prevents the simulator from being used to POST mock payloads to internal addresses.

---

## Background jobs

- `src/jobs.ts` → `runScheduledJobs(env)` runs every minute (`scheduled` export in `src/index.ts`):
  - `try { await runIpnRetries(env, now) } catch` — logs and continues if it fails.
  - Then GotiSMS jobs (`runGotismsJobs(env, now)`), isolated in their own `try/catch`.
- `runIpnRetries(env, now = Date.now())` signature accepts `now` for testability; `jobs.ts` passes a shared `now`.
- Local testing: with `npm run dev` (`--test-scheduled`), trigger a tick with:

```bash
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
```

- Remote staging: cron runs at **minute granularity**; retries and the ~12s GotiSMS campaign timings land on the next minute boundary there. Locally you can force a tick instantly.
- If you add a background task: put it in `src/jobs.ts` with its own error isolation, keep it idempotent (cron may overlap/retry), and bound work per tick (`LIMIT`) to respect D1 write limits (100k/day per account).

---

## Magic values & test helpers summary

| Trigger | Behavior |
|---|---|
| `payment_amount = 888` on `initiate-payment` | HTTP 504 plain text timeout; no transaction created |
| Card form: valid **3DS OTP** test card (e.g. Visa `4508 7500 1574 1019`, expiry `12/30`, CVV `123`) | Shows "Authenticate your payment" OTP step; OTP `123456` captures + fires IPN; wrong 6-digit OTP marks `failed` with reason `3-D Secure authentication failed — incorrect OTP.`; malformed OTP is an inline error |
| Card form: UnionPay `6214 2399 9999 9611` or `6214 2399 9999 9546` (No 3DS) | Captured immediately without OTP (`payment_method` `unionpay`, display `UnionPay`) |
| Card form: invalid / unknown (Luhn-valid but not in dataset) / expired / wrong CVV | Inline error on processing page (HTTP 200); transaction stays `processing` and retryable |
| MFS form: valid BD mobile number (`017…`, `88017…`, `+88017…`) + PIN `1234` | Captures; method id stored; `payer_mobile_no` normalized local `01XXXXXXXXX`; IPN fired with display provider name |
| MFS form: wrong 4-digit PIN (not `1234`) | `failed`, reason `Incorrect PIN.`, no IPN |
| MFS form: valid mobile ending `0000` (local digits) | `failed`, reason `Insufficient balance in the mobile account.`, no IPN |
| MFS form: valid mobile ending `9999` (local digits) | `failed`, reason `Mobile account is not registered.`, no IPN |
| MFS form: invalid mobile format or non-4-digit PIN or invalid provider | Inline error on processing page (HTTP 200); transaction stays `processing` |
| Legacy `POST .../pay` with `outcome=success` / `failed` | Quick simulator: captures with `channel='quick'` (+ 12-char `trx_id`, IPN) or declines with no reason (`failure_reason=NULL`), no IPN |
| Leave checkout in processing | Stays `processing` (v1 shows `Processing`; v2 returns not found) |
| Replay IPN button / `POST .../replay-ipn` / admin Replay | New delivery row, duplicate unsigned IPN |
| Duplicate `invoice_number` for same merchant | `status_code:"1008"`, message `Duplicate invoice number.` |
| `callback_url` on localhost/private host | Allowed only when request origin host is local; otherwise `status_code:"400"` |
| `callback_url` unreachable/500 | Initial attempt → `retrying`; 30s then 60s retries by cron; after 3 failures `failed` |
| Checkout test-data panel **Use card** button | Fills the card form with that card's number, expiry `12/30`, and CVV (set via element ids; requires JS — data is also listed as text) |

Seeded fake merchants: `204-16537301811` / `gamepass` (docs example) and `104-1653730183` / `gamecoderstorepass` (public sandbox test). Both are fake. Full test-card table: [Test cards & checkout test data](#test-cards--checkout-test-data).

---

## Testing & debugging

### Automated

```bash
npm run dev            # terminal 1 (local D1 must be initialised + seeded)
npm run smoke          # terminal 2 — includes the [paystation] section
npm run typecheck
```

What `scripts/smoke.mjs` asserts for PayStation (all against a local server + throwaway localhost IPN receiver on a random port):

- initiate success (`200`, `status_code "200"`, `payment_amount "100"`, `payment_url` shape)
- duplicate invoice → `1008`; wrong password → `2001` (HTTP 200); `payment_amount=888` → HTTP 504; invalid `callback_url` scheme → `status_code "400"`
- v1 `Processing` before payment; v1 bad merchant header → `2001`; v2 unknown `trxId` → `2001`
- checkout page renders card form, MFS form, test-data panel (incl. documented test cards) and legacy quick controls; quick approve (legacy `/pay`) → "Payment captured"
- IPN delivery arrives at local receiver with exact payload rules (`trx_status "Success"`, numeric `trx_amount`, display method `bKash`, timestamp format, `reference`)
- v1 after payment: `Success`, lowercase method `bkash`, matching `trx_id`, full phone
- v2 by `trxId`: lowercase `success`, numeric `trx_amount`, string amounts, display method, masked phone `017*******`, `invoice_number`, `YYYY-MM-DD` date
- replay IPN produces a second delivery
- decline flow → v1 `Failed`, empty `trx_id`/method, and **no** IPN
- card flow: malformed number / unknown Luhn-valid card / expired date / wrong CVV are inline errors that leave the txn `Processing`; valid 3DS Visa moves to the OTP step (`Authenticate your payment`), malformed OTP is inline, wrong 6-digit OTP marks `Failed` with reason text and no IPN; correct OTP (`123456`, Visa) captures (`Success`, `visa`, 12-char `trx_id`) and delivers IPN with `payment_method: "Visa"` + numeric `trx_amount`
- non-3DS UnionPay `6214 2399 9999 9611` captures immediately without OTP (`payment_method: "unionpay"`)
- MFS flow: invalid mobile format is an inline error that stays `Processing`; valid `+8801712345678` + PIN `1234` (`bkash`) captures with `payer_mobile_no: "01712345678"`; wrong PIN / account ending `0000` / account ending `9999` decline (`Failed`, empty `trx_id`) with matching reason text and no IPN
- `/__admin`: 401 unauthenticated, 200 with Basic auth, contains seeded invoice; info pages return 200

Manual test reference for retries: point `callback_url` at a local receiver that returns HTTP 500 on the first request and 200 after; observe the checkout log `1/3 500 retrying`, trigger `/__scheduled` after ≥30s, observe `2/3 200 delivered`.

### Manual curl recipes

```bash
B=http://127.0.0.1:8787

# 1. Initiate (form-encoded)
curl -s -X POST "$B/paystation/initiate-payment" \
  -d "merchantId=204-16537301811" -d "password=gamepass" \
  -d "invoice_number=MANUAL-$(date +%s)" -d "payment_amount=100" -d "pay_with_charge=0" \
  -d "cust_name=Manual" -d "cust_phone=01712345678" -d "cust_email=manual@example.com" \
  -d "callback_url=http://127.0.0.1:8799/ipn"

# 2. v1 status (works before payment)
curl -s -X POST "$B/paystation/transaction-status" \
  -H "merchantId: 204-16537301811" -d "invoice_number=<invoice>"

# 3. v2 status (only after a successful approval; use the trx_id from v1 or the checkout page)
curl -s -X POST "$B/paystation/v2/transaction-status" \
  -H "merchantId: 204-16537301811" -H "Content-Type: application/json" \
  -d '{"trxId":"<trx_id>"}'

# 4. Magic timeout (HTTP 504)
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$B/paystation/initiate-payment" \
  -d "merchantId=204-16537301811" -d "password=gamepass" \
  -d "invoice_number=MANUAL-888-$(date +%s)" -d "payment_amount=888" \
  -d "cust_name=Manual" -d "cust_phone=01712345678" -d "cust_email=manual@example.com" \
  -d "callback_url=http://127.0.0.1:8799/ipn"
```

```bash
# 5. Realistic checkout flows (use the payment_url from step 1)

# Card — inline invalid attempt (HTTP 200, page re-renders with error, txn still processing)
curl -s -X POST "<payment_url>/pay-card" \
  -d "card_number=4111 1111 1111 1111" -d "expiry=12/30" -d "cvv=123" | grep -o "Unknown test card[^<]*"

# Card — valid 3DS Visa: returns OTP step HTML; then submit OTP 123456 with hidden card fields
curl -s -X POST "<payment_url>/pay-card" \
  -d "card_number=4508 7500 1574 1019" -d "expiry=12/30" -d "cvv=123" -d "card_name=Manual"
curl -s -X POST "<payment_url>/pay-card/otp" \
  -d "card_number=4508750015741019" -d "expiry=12/30" -d "cvv=123" -d "otp=123456"
# Wrong 6-digit OTP (e.g. otp=000000) declines: "3-D Secure authentication failed — incorrect OTP."

# Card — non-3DS UnionPay captures immediately (no OTP)
curl -s -X POST "<payment_url>/pay-card" \
  -d "card_number=6214 2399 9999 9611" -d "expiry=12/30" -d "cvv=123"

# Mobile banking (MFS) — valid account + PIN 1234 captures
curl -s -X POST "<payment_url>/pay-mfs" -d "method=bkash" -d "account=+8801712345678" -d "pin=1234"
# Wrong PIN (0000) / magic account ending 0000 or 9999 decline with a reason on the page
```

To approve/decline manually: open the `payment_url` in a browser (local or staging) and use the **Pay with card** / **Pay with mobile banking** forms (open “Simulator test data” inside the page for copyable test cards and **Use card** quick-fill buttons), or the collapsed **Quick simulate** direct buttons. Programmatically, `POST {payment_url}/pay` with form `method=bkash&phone=01712345678&outcome=success` still works (then follow up with v1/v2 queries).

### Debugging tools

- `/__admin`: credentials, recent transactions with checkout links, recent IPN deliveries with status/attempts/HTTP/error + Replay button. Auth: HTTP Basic, any username, `password = ADMIN_TOKEN`.
- Checkout page IPN delivery log (no auth beyond checkout token): fine-grained per-transaction retry visibility.
- Local DB inspection via `npx wrangler d1 execute sims --local --command "..."`.
  - pending/retrying deliveries: `SELECT id, transaction_id, status, attempts, next_attempt_at, last_http_status, last_error FROM ipn_deliveries WHERE status IN ('pending','retrying')`
  - due calculation uses epoch ms `Date.now()`.
  - checkout flow debug: `SELECT invoice_number, status, channel, failure_reason, trx_id, payment_method FROM paystation_transactions ORDER BY created_at DESC LIMIT 10` (`channel` = `quick`/`card`/`mfs`; `failure_reason` surfaces on the declined checkout page).
- Cloudflare logs: `wrangler tail ess` (production errors from `try/catch` logs / `onError`).
- Local dev server logs all requests (useful to see 303 redirects & fetch attempts).

---

## Change recipes & maintenance checklist

### Add or change a PayStation endpoint

1. Add the Hono route in `src/sims/paystation.ts` (mounted under `/paystation`; no global middleware gates PayStation routes, so implement auth explicitly like existing handlers).
2. Follow existing conventions: `readPayload` for JSON/form bodies, `fieldStr` coercion, `psJson`/`psFail` for responses (business errors HTTP 200 + string `status_code`), UTC helpers from `src/lib/time.ts`.
3. Update the README? Only if it changes overview-level facts; always update the sim info page `notes`/`endpoints` in `paystation.get("/")` and this doc.
4. Add assertions to `scripts/smoke.mjs` (`[paystation]` section) and run `npm run typecheck && npm run smoke`.
5. If the endpoint needs a new table/column, see below.

### Change the schema

There is **no migration runner**; `src/db/schema.sql` is an idempotent `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` script.

1. Edit `src/db/schema.sql` (and `src/db/seed.sql` if new seeded rows are needed) and update TS interfaces in `src/sims/paystation.ts` (`TxnRow`, `IpnDeliveryRow`, `PaystationKeyRow`) + handlers.
2. Rebuild local DB: `npm run db:local:reset && npm run db:local:init && npm run db:local:seed`, then restart/rely on hot reload and run smoke.
3. **Remote staging:** `npm run db:init` will NOT alter existing tables (`IF NOT EXISTS` skips existing tables). For additive changes run an explicit `ALTER TABLE ...` via `npx wrangler d1 execute sims --remote --command "..." --yes` (additive columns should be nullable or have defaults) — as done for `channel` and `failure_reason` on `paystation_transactions` — or recreate staging DB: apply `src/db/reset.sql` (destructive!), then `schema.sql`, `seed.sql`. Document/announce any reset. Deploy with `npm run deploy`.
4. `npm run db:init` / `npm run db:seed` run the `predb:*` guard (`scripts/check-remote-db.mjs`) — it only checks that `wrangler.jsonc` has a real UUID.

### Change IPN retry/replay behavior

Touch all of these together:

- `IPN_MAX_ATTEMPTS`, `IPN_FETCH_TIMEOUT_MS`, the claim placeholder (`now + IPN_FETCH_TIMEOUT_MS + 30_000`), the retry delay formula (`30_000 * attemptNo`), and final-status updates in `attemptIpnDelivery`.
- `runIpnRetries` selection query/limit (cron interval is in `wrangler.jsonc`).
- Checkout page copy/log columns (`paystation-checkout.eta`) and admin banner strings (`src/admin.ts`) if semantics changed.
- Info page notes, this doc (`docs/paystation.md`), README summary (if applicable), and `scripts/smoke.mjs` (success/replay/decline assertions; failure/retry can be tested with a 500-returning receiver).
- Never make the payload signed unless it is a deliberate new feature: real PayStation IPNs are unsigned; consumers must not start assuming a signature header the real gateway doesn't send.

### Change formatting/quirks

Quirk formatting lives in: `displayMethod`, `capStatus`, `maskPhone`, `buildIpnPayload`, v1 handler `data` object, v2 handler `data` object, `fmtDateTime`/`fmtDate` in `src/lib/time.ts`. If real PayStation docs change (e.g. casing), update the code **and** the info page notes, this doc's fidelity table, and smoke assertions together.

### Edit the checkout view

1. Edit `src/views/paystation-checkout.eta` (Eta tags; autoescape on; no includes/layouts/JSX). Keep the inline `<script>` static (it only reads `data-card`/`data-expiry`/`data-cvv` attributes and writes form inputs).
2. Adjust page data in `renderCheckoutPage` (`src/sims/paystation.ts`) — that one helper feeds `GET` and all POST re-renders (inline errors, OTP step). Shared styling goes in `src/views/ui.ts`.
3. Run `npm run build:views` (or let `npm run dev` / `typecheck` / `deploy` pre-hooks do it). Never hand-edit `src/views/generated.ts`.
4. Update `scripts/smoke.mjs` assertions for changed page text/flows and verify in a browser locally.

### Change checkout flows: cards, MFS, OTP/PIN

- **Test card dataset** lives in `TEST_CARDS` (+ derived `CARD_NETWORK_ORDER` / `TEST_CARD_GROUPS`) in `src/sims/paystation.ts`; validation lives in `validateCardInput`/`luhnValid`. When adding/changing a card or network, also update `METHODS` (for a new network), the test-card table in this doc, info page notes if behavior changed, and smoke.
- **MFS rules** live in the `POST .../pay-mfs` handler: `MFS_METHOD_IDS` for providers, `normalizeBdMobile` for account parsing, `MFS_DEMO_PIN` for the PIN, and the magic `0000`/`9999` suffix checks after the PIN check. Keep the documented inline-vs-definitive split: format errors render inline (stay `processing`), auth/account failures call `failTxn` (mark `failed` with `failure_reason`, no IPN).
- **3DS OTP step** is stateless: `POST .../pay-card` re-validates the card, then (for `threeDs` cards) renders the OTP form with hidden fake card fields; `POST .../pay-card/otp` re-validates those fields and compares `otp` with `SIM_OTP`. Malformed OTP (not 6 digits) is inline; wrong 6-digit OTP fails the txn. Changing `SIM_OTP`/`MFS_DEMO_PIN` requires updating info notes, template copy (consumes `it.simOtp`/`it.demoPin`), smoke, and this doc.
- **Never persist card data:** nothing writes `card_number`/`cvv`/`card_name` to D1; only `payment_method`, `payer_mobile_no`, `trx_id`, `paid_at`, `channel`, `failure_reason` change. Do not add card-number/CVV columns.
- **Legacy `POST .../pay` must keep working** with the same fields/validation/303 behavior (smoke covers it). New flows set `channel='card'|'mfs'`; legacy sets `channel='quick'` and its decline intentionally leaves `failure_reason=NULL`.
- After flow changes: `npm run typecheck && npm run smoke`, then redeploy with `npm run deploy` (view prebuild runs automatically). No schema change is needed unless you add columns (see schema recipe).

### Agent pre-finish checklist

- [ ] `npm run typecheck` passes (also rebuilds views).
- [ ] `npm run smoke` passes against local `npm run dev` (all sections, or at least `[paystation]` + shared).
- [ ] Info page notes (`paystation.get("/")`), this doc, README summary, and smoke updated if behavior/contract changed.
- [ ] Checkout changes keep inline-vs-definitive failure semantics, legacy `/pay` behavior, fake test-card data only, and no persisted card data; test-card tables/info notes updated.
- [ ] No new outbound fetch except the IPN callback; SSRF guard still applied to `callback_url`; no real secrets/PII added.
- [ ] If schema changed: local DB re-created/reset + remote `ALTER TABLE`/plan noted; if deployed: `npm run deploy` after predeploy view build.
- [ ] `ADMIN_TOKEN` never committed to repo/docs/smoke output.

---

## Known limitations & non-goals

- **No refund API** (`status='refund'` exists only as a schema value; no route produces it). No payouts, no split payments, no internet-banking/bank-transfer channel — checkout offers cards (documented test cards only), bKash/Nagad/Rocket/Upay MFS, and legacy quick controls.
- **Checkout simulation is deterministic, not a real gateway:** card acceptance is limited to the 25-card documented dataset (arbitrary Luhn-valid numbers are rejected as `Unknown test card.`), expiry/CVV rules are fixed (any future date + CVV `123`, or `1234` for Amex), 3DS OTP is the static `SIM_OTP` `123456` (no real ACS, OTP delivery, or attempt counters), and MFS is PIN-only with demo PIN `1234` plus magic account suffixes `0000`/`9999` (no provider APIs, balances, or transaction limits). There are no fee calculations (`pay_with_charge`), EMI eligibility rules, currency restrictions, or persisted card/account holder details beyond `payer_mobile_no`.
- **Card/MFS data handling:** card number/CVV/cardholder name are never persisted, but during a 3DS payment the fake card fields are echoed in hidden inputs on the OTP page (stateless step, no DB write between steps). The simulator only accepts fake documented test data — never enter real card or customer details. MFS PIN is never echoed or stored; the normalized local account number is stored as `payer_mobile_no`.
- **Failure semantics:** inline format errors (HTTP 200 page re-render) leave the transaction `processing`; only definitive auth/account failures set `failed` + `failure_reason`. Wrong OTP/PIN fails the invoice immediately (a new payment link is needed to retry); the legacy `/pay` decline leaves `failure_reason` NULL and shows the generic declined page.
- **No email/phone validation** beyond non-empty strings for customer fields and basic `http(s)` URL validation for `callback_url` (checkout MFS does validate BD mobile format).
- **No real PayStation behavior replication** (fees for `pay_with_charge`, EMI eligibility rules, currency restrictions, charge calculation) — those initiate fields are stored and validated only (`pay_with_charge`/`emi` must be 0/1; `currency` default BDT).
- **IPN retries rely on the cron**: locally use `/__scheduled?cron=*+*+*+*+*` to force ticks; on staging backoff is honored at 1-minute granularity. A worker eviction immediately after `waitUntil` may delay/leave the first attempt for cron, which will pick it up because `next_attempt_at=now` is due.
- **Delivery log retention & UI limits:** only the last 25 deliveries are shown per checkout page; admin shows the last 25 globally; no pagination UI or bulk delete, and no automatic pruning of old `ipn_deliveries` rows (rows accumulate — add a scheduled prune if staging gets noisy).
- **No rate limiting on PayStation routes** (GotiSMS has best-effort per-isolate limiting). workers.dev has no WAF/Access.
- **Checkout access** is by possession of the 32-hex token in the URL; there is no separate login (inherent for a hosted-checkout page). Card number/CVV/cardholder name are never returned by status APIs (`payment_method`, `payer_mobile_no`, `channel` only on the checkout page).
- **Known docs ambiguity handled explicitly:** PayStation's docs mix `trx_status` casing between field descriptions and examples, and v1/v2 examples disagree on method casing/payment_amount formatting. The simulator mirrors the concrete JSON examples as documented in the fidelity table above; if a real integration expects different behavior, record actual sandbox fixtures and update the sim + docs + smoke together.
- **Remote staging is shared** across everyone using the worker; tests that create transactions should target local dev or use unique invoice numbers and be cleaned up intentionally.
