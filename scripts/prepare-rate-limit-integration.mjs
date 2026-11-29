import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

function parseEnvOutput(output) {
  const values = {};
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^([A-Z_]+)=(.*)$/);
    if (!match) continue;

    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = JSON.parse(value);
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

async function main() {
  const githubEnv = process.env.GITHUB_ENV;
  if (!githubEnv) throw new Error("GitHub Actions environment file is unavailable");

  const local = parseEnvOutput(
    execFileSync("supabase", ["status", "-o", "env"], { encoding: "utf8" }),
  );
  const url = local.API_URL;
  const anonKey = local.ANON_KEY;
  const serviceRoleKey = local.SERVICE_ROLE_KEY;

  if (!url || !anonKey || !serviceRoleKey) {
    throw new Error("Local Supabase did not expose the required test credentials");
  }

  const projectLabel = new URL(url).hostname.split(".")[0];
  if (!projectLabel || projectLabel === "lyroizvcfonhgdsibvqv") {
    throw new Error("Refusing to create integration users outside local Supabase");
  }

  const admin = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const publicClient = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const tokens = {};
  for (const label of ["A", "B"]) {
    const email = `rate-limit-${label.toLowerCase()}-${randomUUID()}@example.test`;
    const password = `${randomUUID()}Aa1!${randomUUID()}`;

    const { error: createError } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: `Rate limit integration ${label}` },
    });
    if (createError) throw new Error("Unable to create a local integration user");

    const { data, error: signInError } = await publicClient.auth.signInWithPassword({
      email,
      password,
    });
    if (signInError || !data.session?.access_token) {
      throw new Error("Unable to authenticate a local integration user");
    }
    tokens[label] = data.session.access_token;
    await publicClient.auth.signOut({ scope: "local" });
  }

  appendFileSync(githubEnv, [
    `SUPABASE_URL=${url}`,
    `SUPABASE_ANON_KEY=${anonKey}`,
    `SUPABASE_TEST_PROJECT_ID=${projectLabel}`,
    `TEST_USER_A_ACCESS_TOKEN=${tokens.A}`,
    `TEST_USER_B_ACCESS_TOKEN=${tokens.B}`,
    "",
  ].join("\n"), { mode: 0o600 });
}

main().catch(() => {
  // Never print local service-role keys or test-user access tokens.
  console.error("Local rate-limit integration setup failed");
  process.exitCode = 1;
});
