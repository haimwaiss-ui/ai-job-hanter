import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/20261128134500_worker_queue_rate_limits.sql"),
  "utf8",
);

describe("worker queue rate-limit migration security", () => {
  it("extends only the existing private tenant rate-limit table", () => {
    expect(migration).toMatch(/alter table private\.user_api_rate_limits/i);
    expect(migration).toMatch(/user_id uuid/i);
    expect(migration).toMatch(/worker_scrape/);
    expect(migration).toMatch(/worker_ai/);
    expect(migration).toMatch(/worker_submission/);
    expect(migration).not.toMatch(/create table/i);
  });

  it("uses fixed per-queue quotas and a bounded atomic counter", () => {
    expect(migration).toMatch(/when 'worker_scrape' then\s+v_limit := 2;\s+v_window_seconds := 60/i);
    expect(migration).toMatch(/when 'worker_ai' then\s+v_limit := 10;\s+v_window_seconds := 60/i);
    expect(migration).toMatch(/when 'worker_submission' then\s+v_limit := 3;\s+v_window_seconds := 60/i);
    expect(migration).toMatch(/on conflict \(user_id, bucket\) do update/i);
    expect(migration).toMatch(/least\(limits\.request_count \+ 1, v_limit \+ 1\)/i);
    expect(migration).toMatch(/least\(\s*v_window_seconds,\s*greatest\(\s*1,/i);
  });

  it("derives tenant identity from auth.uid() and grants RPC only to authenticated", () => {
    expect(migration).toMatch(/v_user_id uuid := auth\.uid\(\)/i);
    expect(migration).toMatch(/security definer\s+set search_path = ''/i);
    expect(migration).toMatch(/revoke all on function public\.consume_user_api_rate_limit\(text\)[\s\S]*?from public, anon, authenticated, service_role/i);
    expect(migration).toMatch(/grant execute on function public\.consume_user_api_rate_limit\(text\)\s+to authenticated/i);
    expect(migration).not.toMatch(/grant execute on function public\.consume_user_api_rate_limit\(text\)\s+to [^;]*service_role/i);
  });
});
