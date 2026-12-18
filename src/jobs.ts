import type { Env } from "./types";
import { runIpnRetries } from "./sims/paystation";
import { runGotismsJobs } from "./sims/gotisms";

/** Cron entrypoint (every minute): IPN retries, scheduled SMS, campaign approval, DLR progression. */
export async function runScheduledJobs(env: Env): Promise<void> {
  const now = Date.now();
  try {
    await runIpnRetries(env, now);
  } catch (err) {
    console.error("paystation ipn retry job failed:", err);
  }
  try {
    await runGotismsJobs(env, now);
  } catch (err) {
    console.error("gotisms background job failed:", err);
  }
}
