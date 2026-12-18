export interface Env {
  DB: D1Database;
  // Set via .dev.vars locally and `wrangler secret put ADMIN_TOKEN` in staging.
  // Protects /__admin (HTTP Basic, password = ADMIN_TOKEN) and /gotisms/__api/* (Bearer).
  ADMIN_TOKEN?: string;
}

export type AppEnv = {
  Bindings: Env;
  Variables: {
    customerId: string;
  };
};
