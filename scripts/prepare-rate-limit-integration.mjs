import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

let stage = "read_local_environment";
let failureCode = "unknown";
let failureDetail = "unknown";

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

function safeErrorCode(error) {
  if (!error || typeof error !== "object") return "unknown";
  if ("code" in error && typeof error.code === "string" &&
      /^[a-z0-9_-]{1,64}$/i.test(error.code)) {
    return error.code;
  }
  if ("status" in error && Number.isInteger(error.status)) {
    return `http_${error.status}`;
  }
  return "unknown";
}

function safeErrorMessage(error) {
  if (!error || typeof error !== "object" || !("message" in error) ||
      typeof error.message !== "string") return "unknown";
  return error.message
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/sb_(?:publishable|secret)_[A-Za-z0-9_-]+/g, "[api-key]")
    .replace(/eyJ[A-Za-z0-9._-]+/g, "[token]")
    .replace(/password[=:]\s*\S+/gi, "password=[redacted]")
    .slice(0, 160) || "unknown";
}

async function main() {
  const githubEnv = process.env.GITHUB_ENV;
  if (!githubEnv) throw new Error("GitHub Actions environment file is unavailable");

  const local = parseEnvOutput(
    execFileSync("supabase", ["status", "-o", "env"], { encoding: "utf8" }),
  );
  const url = local.API_URL;
  // Support both legacy local JWT keys and the current publishable/secret key names.
  const anonKey = local.ANON_KEY ?? local.PUBLISHABLE_KEY;
  const serviceRoleKey = local.SERVICE_ROLE_KEY ?? local.SECRET_KEY;

  stage = "validate_local_credentials";
  if (!url || !anonKey || !serviceRoleKey) {
    throw new Error("Local Supabase did not expose the required test credentials");
  }

  const hostname = new URL(url).hostname;
  if (hostname !== "127.0.0.1" && hostname !== "localhost") {
    throw new Error("Refusing to create integration users outside loopback Supabase");
  }
  const projectLabel = hostname.split(".")[0];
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
    const email = `rate-limit-${label.toLowerCase()}-${randomUUID()}@example.com`;
    const password = `${randomUUID()}Aa1!${randomUUID().slice(0, 12)}`;

    stage = `create_local_user_${label}`;
    const { error: createError } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (createError) {
      failureCode = safeErrorCode(createError);
      failureDetail = safeErrorMessage(createError);
      throw new Error("Unable to create a local integration user");
    }

    stage = `sign_in_local_user_${label}`;
    const { data, error: signInError } = await publicClient.auth.signInWithPassword({
      email,
      password,
    });
    if (signInError || !data.session?.access_token) {
      failureCode = safeErrorCode(signInError);
      failureDetail = safeErrorMessage(signInError);
      throw new Error("Unable to authenticate a local integration user");
    }
    tokens[label] = data.session.access_token;
    await publicClient.auth.signOut({ scope: "local" });
  }

  stage = "write_github_environment";
  appendFileSync(githubEnv, [
    `SUPABASE_URL=${url}`,
    `SUPABASE_ANON_KEY=${anonKey}`,
    `SUPABASE_TEST_PROJECT_ID=${projectLabel}`,
    `TEST_USER_A_ACCESS_TOKEN=${tokens.A}`,
    `TEST_USER_B_ACCESS_TOKEN=${tokens.B}`,
    "",
  ].join("\n"), { mode: 0o600 });
}

main().catch((error) => {
  if (failureCode === "unknown") failureCode = safeErrorCode(error);
  if (failureDetail === "unknown") failureDetail = safeErrorMessage(error);
  // Never print local service-role keys or test-user access tokens.
  console.error(`Local rate-limit integration setup failed at ${stage} (${failureCode}): ${failureDetail}`);
  process.exitCode = 1;
});
