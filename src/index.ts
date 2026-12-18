import { Hono } from "hono";
import type { AppEnv, Env } from "./types";
import { admin } from "./admin";
import { gotisms } from "./sims/gotisms";
import { paystation } from "./sims/paystation";
import { runScheduledJobs } from "./jobs";
import { pages } from "./views";

const app = new Hono<AppEnv>({ strict: false });

app.get("/", (c) => {
  const origin = new URL(c.req.url).origin;
  return c.html(
    pages.home({
      paystationBase: `${origin}/paystation`,
      gotismsBase: `${origin}/gotisms`,
    })
  );
});

// Single worker, path-prefixed simulators (workers.dev serves one hostname per worker).
app.route("/paystation", paystation);
app.route("/gotisms", gotisms);
app.route("/__admin", admin);

app.onError((err, c) => {
  console.error("unhandled error:", err);
  const path = new URL(c.req.url).pathname;
  const message = err instanceof Error ? err.message : String(err);
  if (path.startsWith("/gotisms/api/")) {
    return c.json({ statusCode: 500, error: "Internal server error", message }, 500);
  }
  return c.json({ error: "internal_error", message }, 500);
});

export default {
  fetch: app.fetch,
  scheduled: (_controller, env, ctx) => {
    ctx.waitUntil(runScheduledJobs(env));
  },
} satisfies ExportedHandler<Env>;
