import type { Context } from "hono";
import type { AppEnv } from "../types";
import { timingSafeEqualString } from "./crypto";

/**
 * Gate for human-facing admin pages (/__admin, /gotisms/__inbox):
 * HTTP Basic with any username and password === ADMIN_TOKEN.
 * Returns a Response when access is denied, or null when the request may proceed.
 */
export async function requireAdminBasic(c: Context<AppEnv>): Promise<Response | null> {
  const token = c.env.ADMIN_TOKEN;
  if (!token) {
    return c.text("ADMIN_TOKEN is not configured. Set it in .dev.vars locally or via `wrangler secret put ADMIN_TOKEN`.", 503);
  }
  const header = c.req.header("authorization") ?? "";
  const m = /^Basic\s+(.+)$/i.exec(header);
  if (m) {
    try {
      const decoded = atob(m[1].trim());
      const idx = decoded.indexOf(":");
      if (idx >= 0) {
        const pass = decoded.slice(idx + 1);
        if (await timingSafeEqualString(pass, token)) return null;
      }
    } catch {
      // malformed base64 — fall through to 401
    }
  }
  return new Response("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="ext-svc-sims", charset="UTF-8"', "Content-Type": "text/plain; charset=utf-8" },
  });
}

/**
 * Gate for machine-facing admin/CI endpoints (GotiSMS OTP fetch):
 * Authorization: Bearer <ADMIN_TOKEN>.
 */
export async function requireAdminBearer(c: Context<AppEnv>): Promise<Response | null> {
  const token = c.env.ADMIN_TOKEN;
  if (!token) {
    return c.json({ statusCode: 503, error: "Not configured", message: "ADMIN_TOKEN is not configured" }, 503);
  }
  const header = c.req.header("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (m && (await timingSafeEqualString(m[1].trim(), token))) return null;
  return c.json({ statusCode: 401, error: "Unauthorized", message: "Missing or invalid admin token" }, 401);
}
