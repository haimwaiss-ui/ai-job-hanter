import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { z } from "zod";
import type { AtsJob, AtsProvider } from "@/lib/jobs/ats-feeds";

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const jobSpyRowSchema = z.object({
  site: z.enum(["linkedin", "indeed", "google"]),
  title: z.string().trim().min(1).max(300),
  company: z.string().trim().min(1).max(200),
  location: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  source_url: z.string().url(),
  application_url: z.string().url(),
  date_posted: z.string().nullable().optional(),
  job_type: z.string().nullable().optional(),
  is_remote: z.boolean().nullable().optional(),
}).strict();

const providerBySite: Record<z.infer<typeof jobSpyRowSchema>["site"], AtsProvider> = {
  linkedin: "jobspy_linkedin",
  indeed: "jobspy_indeed",
  google: "jobspy_google",
};

function safeHttps(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

export function normalizeJobSpyRows(raw: unknown): AtsJob[] {
  const rows = z.array(jobSpyRowSchema).max(30).safeParse(raw);
  if (!rows.success) return [];
  return rows.data.flatMap((row) => {
    const sourceUrl = safeHttps(row.source_url);
    const applicationUrl = safeHttps(row.application_url);
    if (!sourceUrl || !applicationUrl) return [];
    const parsedDate = row.date_posted ? new Date(row.date_posted) : null;
    return [{
      provider: providerBySite[row.site],
      title: row.title,
      company: row.company,
      location: row.location?.slice(0, 240) ?? null,
      description: row.description?.slice(0, 8000) ?? null,
      sourceUrl,
      applicationUrl,
      publishedAt: parsedDate && !Number.isNaN(parsedDate.getTime())
        ? parsedDate.toISOString()
        : null,
      employmentType: row.job_type?.slice(0, 80) ?? null,
      remote: row.is_remote ?? null,
    }];
  });
}

/**
 * Runs the open-source JobSpy package in a bounded Python subprocess.
 * This is a best-effort free source; the caller must not block a web request on it.
 */
export async function searchJobSpyJobs(
  query: string,
  location: string,
  signal?: AbortSignal,
): Promise<AtsJob[]> {
  if (signal?.aborted) throw new Error("JOBSPY_ABORTED");
  const executable = process.env.JOBSPY_PYTHON?.trim() || "python3";
  const script = resolve(process.cwd(), "scripts/jobspy-search.py");

  return new Promise<AtsJob[]>((resolvePromise, rejectPromise) => {
    const child = spawn(executable, [script], {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;

    const finish = (error?: Error, value: AtsJob[] = []) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      if (error) rejectPromise(error);
      else resolvePromise(value);
    };
    const stop = (code: string) => {
      child.kill("SIGTERM");
      finish(new Error(code));
    };
    const onAbort = () => stop("JOBSPY_ABORTED");
    const timeout = setTimeout(() => stop("JOBSPY_TIMEOUT"), 35_000);

    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        stop("JOBSPY_OUTPUT_TOO_LARGE");
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => finish(new Error("JOBSPY_PROCESS_UNAVAILABLE")));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error("JOBSPY_PROCESS_FAILED"));
        return;
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        finish(undefined, normalizeJobSpyRows(parsed));
      } catch {
        finish(new Error("JOBSPY_INVALID_OUTPUT"));
      }
    });
    child.stdin.on("error", () => finish(new Error("JOBSPY_INPUT_FAILED")));
    child.stdin.end(JSON.stringify({
      query: query.slice(0, 300),
      location: location.slice(0, 120),
    }));
  });
}
