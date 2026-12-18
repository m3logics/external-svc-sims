import type { Context } from "hono";
import type { AppEnv } from "../types";

/**
 * Reads a request body as a JSON object (application/json) or as form fields
 * (urlencoded / multipart, the way PayStation's curl examples send data).
 * Returns null when the body cannot be parsed.
 */
export async function readPayload(c: Context<AppEnv>): Promise<Record<string, unknown> | null> {
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  try {
    if (ct.includes("application/json")) {
      const parsed = await c.req.json();
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    }
    const form = await c.req.parseBody();
    return form as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Coerces a body field to a string (objects/arrays become JSON text, missing -> ""). */
export function fieldStr(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v && typeof v === "object") {
    try {
      return JSON.stringify(v);
    } catch {
      return "";
    }
  }
  return "";
}

/** Schedules background work via waitUntil, tolerating contexts without an ExecutionContext. */
export function safeWaitUntil(c: Context<AppEnv>, promise: Promise<unknown>): void {
  const guarded = promise.catch((err) => console.error("background task failed:", err));
  try {
    c.executionCtx.waitUntil(guarded);
  } catch {
    // No ExecutionContext (unit-style invocation) — the promise still runs.
  }
}
