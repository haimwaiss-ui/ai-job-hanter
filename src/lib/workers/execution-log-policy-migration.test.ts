import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/20261201160000_worker_execution_log_revocation_guard.sql",
  ),
  "utf8",
);

describe("worker execution log revocation guard migration", () => {
  it("requires auth.uid() and the active dedicated worker-session guard", () => {
    expect(migration).toMatch(/user_id = \(select auth\.uid\(\)\)/i);
    expect(migration).toContain("private.is_active_worker_session()");
    expect(migration).toMatch(/for insert to authenticated/i);
  });

  it("does not authorize inserts solely from a possibly stale worker JWT claim", () => {
    expect(migration).not.toMatch(/auth\.jwt\(\)\s*->>\s*'worker'/i);
  });
});
