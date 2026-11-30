import { z } from "zod";
import type { AtsJob } from "@/lib/jobs/ats-feeds";

const rowSchema = z.record(z.string(), z.unknown());
const rowsSchema = z.array(rowSchema).max(100);
const MAX_DATASET_BYTES = 2 * 1024 * 1024;

export type ApifySocialSource = "linkedin" | "facebook" | "x";

const ACTORS: Record<ApifySocialSource, string> = {
  linkedin: "subimpact/linkedin-jobs-api",
  facebook: "automation_craft/facebook-search-scraper",
  x: "xquik/x-tweet-scraper",
};

function text(row: Record<string, unknown>, keys: string[], max = 12000): string | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, max);
  }
  return null;
}

function safeUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    const allowed = host === "linkedin.com" || host.endsWith(".linkedin.com") ||
      host === "facebook.com" || host.endsWith(".facebook.com") ||
      host === "x.com" || host.endsWith(".x.com") ||
      host === "twitter.com" || host.endsWith(".twitter.com");
    if (!allowed) return null;
    return url.toString();
  } catch {
    return null;
  }
}

async function readJsonLimited(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const length = response.headers.get("content-length");
  if (length && /^\d+$/.test(length) && Number(length) > MAX_DATASET_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw new Error("APIFY_DATASET_TOO_LARGE");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > MAX_DATASET_BYTES - size) {
        await reader.cancel("Apify dataset exceeds size limit").catch(() => undefined);
        throw new Error("APIFY_DATASET_TOO_LARGE");
      }
      size += value.byteLength;
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* stream already released */ }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}

function safeApplicationUrl(value: string | null, fallback: string): string {
  if (!value) return fallback;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      ? url.toString()
      : fallback;
  } catch {
    return fallback;
  }
}

function actorInput(source: ApifySocialSource, query: string, location: string) {
  switch (source) {
    case "linkedin":
      return {
        searches: [{ keywords: query.slice(0, 120), location: location.slice(0, 100) }],
        maxJobsPerSearch: 10,
        maxTotalJobs: 10,
        includeDetails: true,
      };
    case "facebook":
      return {
        searchQueries: [query.slice(0, 120)],
        sortBy: "recent",
        maxPostsPerQuery: 10,
        maxPosts: 10,
        deepSearch: false,
      };
    case "x":
      return {
        searchTerms: [query.slice(0, 120)],
        maxItems: 10,
        queryType: "Latest",
      };
  }
}

function normalizeRows(source: ApifySocialSource, raw: unknown[]): AtsJob[] {
  const parsed = rowsSchema.safeParse(raw);
  if (!parsed.success) return [];
  return parsed.data.flatMap((row) => {
    const url = safeUrl(text(row, source === "linkedin"
      ? ["jobUrl", "url", "job_url"]
      : source === "facebook"
        ? ["postUrl", "url", "permalink", "post_url"]
        : ["url", "tweetUrl", "postUrl", "permalink"]));
    const title = text(row, ["title", "jobTitle", "text", "postText", "fullText", "content"], 300);
    if (!url || !title) return [];
    const company = text(row, ["companyName", "company", "authorName", "author", "userName", "username"], 200)
      ?? (source === "linkedin" ? "LinkedIn" : source === "facebook" ? "Facebook" : "X");
    const description = text(row, ["descriptionText", "description", "text", "postText", "fullText", "content"]);
    const applyUrl = source === "linkedin"
      ? (text(row, ["applyUrl", "applicationUrl"]) ?? url)
      : (text(row, ["externalUrl", "link", "linkUrl"]) ?? url);
    const safeApply = safeApplicationUrl(applyUrl, url);
    const published = text(row, ["postedAt", "posted_at", "publishedAt", "createdAt", "timestamp"], 80);
    const parsedDate = published ? new Date(published) : null;
    return [{
      provider: source === "linkedin" ? "apify_linkedin" : source === "facebook" ? "apify_facebook" : "apify_x",
      title,
      company,
      location: text(row, ["location", "searchLocation"], 240),
      description,
      sourceUrl: url,
      applicationUrl: safeApply,
      publishedAt: parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : null,
      employmentType: text(row, ["employmentType", "jobType"], 80),
      remote: null,
    }];
  });
}

/**
 * Uses bounded, public-only Apify Actors. Tokens stay server-side and are never
 * included in URLs, logs, queue payloads, or returned data.
 */
export async function searchApifySocialJobs(
  token: string,
  source: ApifySocialSource,
  query: string,
  location: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<AtsJob[]> {
  if (!token.trim()) throw new Error("APIFY_NOT_CONFIGURED");
  const actor = ACTORS[source].replace("/", "~");
  const endpoint = new URL("https://api.apify.com/v2/acts/" + encodeURIComponent(actor) + "/run-sync-get-dataset-items");
  endpoint.searchParams.set("timeout", "45");
  endpoint.searchParams.set("memory", "1024");
  endpoint.searchParams.set("maxItems", "10");
  endpoint.searchParams.set("maxTotalChargeUsd", "0.25");

  const timeout = AbortSignal.timeout(50_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetcher(endpoint.toString(), {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(actorInput(source, query, location)),
    cache: "no-store",
    redirect: "error",
    signal: requestSignal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("APIFY_HTTP_" + response.status);
  }
  const raw = await readJsonLimited(response);
  return normalizeRows(source, Array.isArray(raw) ? raw : []);
}
