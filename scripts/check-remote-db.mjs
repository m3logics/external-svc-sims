// Preflight for `npm run db:init` / `npm run db:seed` (the remote variants).
// Fails fast with instructions if wrangler.jsonc still has the LOCAL-PLACEHOLDER
// database_id — local dev accepts that placeholder, but the Cloudflare API
// rejects it with "Invalid uuid [code: 7400]".
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));
const raw = readFileSync(file, "utf8");
const match = /"database_id"\s*:\s*"([^"]*)"/.exec(raw);
const id = (match?.[1] ?? "").trim();
const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

if (!isUuid) {
  console.error(`
Remote D1 is not configured yet in wrangler.jsonc (database_id = "${id || "missing"}").

"LOCAL-PLACEHOLDER" only works for local dev (npm run db:local:*).
Remote commands need the real Cloudflare D1 database UUID.

  1. Create the database (or find an existing one):
       npx wrangler d1 create sims      # prints the UUID
       npx wrangler d1 list             # if you already created it

  2. Paste that UUID into wrangler.jsonc:
       "d1_databases": [{ "binding": "DB", "database_name": "sims", "database_id": "<uuid>" }]

  3. Re-run:
       npm run db:init
       npm run db:seed
`);
  process.exit(1);
}
