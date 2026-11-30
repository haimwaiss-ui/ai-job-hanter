import { z } from "zod";
import type { AtsJob } from "@/lib/jobs/ats-feeds";

const MAX_BYTES = 4 * 1024 * 1024;
const remoteOkJob = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  position: z.string().trim().min(1).max(300),
  company: z.string().trim().min(1).max(200),
  location: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  date: z.string().nullable().optional(),
  url: z.string().url(),
  apply_url: z.string().url().optional(),
  tags: z.array(z.string().max(80)).max(50).optional(),
}).passthrough();

function safeRemoteOkUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["remoteok.com", "www.remoteok.com"].includes(url.hostname) ||
        url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

async function readLimited(response: Response): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length && /^\d+$/.test(length) && Number(length) > MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > MAX_BYTES - total) {
        await reader.cancel("Remote OK response exceeded size limit").catch(() => undefined);
        return null;
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } catch {
    await reader.cancel("Remote OK response read failed").catch(() => undefined);
    return null;
  } finally {
    try { reader.releaseLock(); } catch { /* stream already closed */ }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

function queryTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^a-z0-9]+/g)
    .filter((term) => term.length >= 3)
    .filter((term) => !["the", "and", "for", "with", "senior", "junior", "israel"].includes(term)))]
    .slice(0, 12);
}

/**
 * Free public Remote OK feed. No API key, account, proxy or paid scraper is used.
 * The feed requires a visible source credit and a followed link to Remote OK.
 */
export async function fetchRemoteOkJobs(
  query: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<AtsJob[]> {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetcher("https://remoteok.com/api", {
    method: "GET",
    headers: { Accept: "application/json", "User-Agent": "AIJobHunter/1.0" },
    cache: "no-store",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) return [];
  const raw = await readLimited(response);
  const parsed = z.array(z.unknown()).max(1001).safeParse(raw);
  if (!parsed.success) return [];

  const terms = queryTerms(query);
  return parsed.data.slice(1).flatMap((item) => {
    const job = remoteOkJob.safeParse(item);
    if (!job.success) return [];
    const sourceUrl = safeRemoteOkUrl(job.data.url);
    if (!sourceUrl) return [];
    const text = [job.data.position, ...(job.data.tags ?? []), job.data.description ?? ""]
      .join(" ").toLowerCase();
    if (terms.length && !terms.some((term) => text.includes(term))) return [];
    const published = job.data.date ? new Date(job.data.date) : null;
    return [{
      provider: "remoteok" as const,
      title: job.data.position,
      company: job.data.company,
      location: job.data.location?.trim() || "Remote",
      description: job.data.description?.slice(0, 8000) ?? null,
      sourceUrl,
      applicationUrl: sourceUrl,
      publishedAt: published && !Number.isNaN(published.getTime()) ? published.toISOString() : null,
      employmentType: null,
      remote: true,
    }];
  }).slice(0, 100);
}
