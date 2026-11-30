import { z } from "zod";

export type AtsProvider = "greenhouse" | "lever" | "ashby" | "remoteok" | "apify_linkedin" | "apify_facebook" | "apify_x" | "jobspy_linkedin" | "jobspy_indeed" | "jobspy_bayt";

export interface AtsJob {
  provider: AtsProvider;
  title: string;
  company: string;
  location: string | null;
  description: string | null;
  sourceUrl: string;
  applicationUrl: string;
  publishedAt: string | null;
  employmentType: string | null;
  remote: boolean | null;
}

type AtsBoardProvider = "greenhouse" | "lever" | "ashby";
type Board = { provider: AtsBoardProvider; slug: string };

const MAX_ATS_FEED_BYTES = 2 * 1024 * 1024;

const gh = z.object({
  jobs: z.array(z.object({
    title: z.string().min(1).max(300),
    absolute_url: z.string().url(),
    content: z.string().nullable().optional(),
    updated_at: z.string().nullable().optional(),
    location: z.object({ name: z.string().nullable().optional() }).nullable().optional(),
  }).passthrough()).max(1000),
}).passthrough();

const lv = z.array(z.object({
  text: z.string().min(1).max(300),
  hostedUrl: z.string().url(),
  applyUrl: z.string().url().optional(),
  descriptionPlain: z.string().nullable().optional(),
  createdAt: z.number().optional(),
  categories: z.object({
    location: z.string().nullable().optional(),
    commitment: z.string().nullable().optional(),
  }).passthrough().optional(),
  workplaceType: z.string().nullable().optional(),
}).passthrough()).max(1000);

const ab = z.object({
  jobs: z.array(z.object({
    title: z.string().min(1).max(300),
    jobUrl: z.string().url(),
    applyUrl: z.string().url().optional(),
    descriptionPlain: z.string().nullable().optional(),
    publishedAt: z.string().nullable().optional(),
    location: z.string().nullable().optional(),
    employmentType: z.string().nullable().optional(),
    workplaceType: z.string().nullable().optional(),
  }).passthrough()).max(1000),
}).passthrough();

const safe = (value: string): string | null => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      ? url.toString()
      : null;
  } catch {
    return null;
  }
};

const txt = (value: unknown, maxLength = 12_000): string | null =>
  typeof value === "string" && value.trim()
    ? value.trim().slice(0, maxLength)
    : null;

const date = (value: string | number | null | undefined): string | null => {
  if (value == null) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
};

async function readJsonLimited(response: Response): Promise<unknown> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength) &&
      Number(contentLength) > MAX_ATS_FEED_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }

  if (!response.body) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      if (value.byteLength > MAX_ATS_FEED_BYTES - totalBytes) {
        await reader.cancel("ATS feed response exceeded size limit").catch(() => undefined);
        return null;
      }

      totalBytes += value.byteLength;
      chunks.push(value);
    }
  } catch {
    await reader.cancel("ATS feed response could not be read").catch(() => undefined);
    return null;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released after a stream failure.
    }
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function detectPublicAtsBoard(value: string): Board | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;

    const providers: Record<string, AtsBoardProvider> = {
      "boards.greenhouse.io": "greenhouse",
      "jobs.lever.co": "lever",
      "jobs.ashbyhq.com": "ashby",
    };
    const provider = providers[url.hostname];
    const slug = url.pathname.split("/").filter(Boolean)[0];

    return provider && slug && /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(slug)
      ? { provider, slug }
      : null;
  } catch {
    return null;
  }
}

async function read(
  board: Board,
  signal: AbortSignal | undefined,
  fetcher: typeof fetch,
): Promise<AtsJob[]> {
  const urls: Record<AtsBoardProvider, string> = {
    greenhouse: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board.slug)}/jobs?content=true`,
    lever: `https://api.lever.co/v0/postings/${encodeURIComponent(board.slug)}?mode=json`,
    ashby: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board.slug)}?includeCompensation=true`,
  };

  const timeout = AbortSignal.timeout(9_000);
  const response = await fetcher(urls[board.provider], {
    headers: { Accept: "application/json", "User-Agent": "AIJobHunter/1.0" },
    cache: "no-store",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) return [];

  // Upstream ATS responses are public but untrusted. Bound decompressed bytes
  // while streaming; Content-Length is only an early-rejection hint.
  const raw = await readJsonLimited(response);
  const company = board.slug
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());

  if (board.provider === "greenhouse") {
    const parsed = gh.safeParse(raw);
    return parsed.success
      ? parsed.data.jobs.flatMap((job) => {
          const url = safe(job.absolute_url);
          return url ? [{
            provider: board.provider,
            title: job.title,
            company,
            location: txt(job.location?.name, 240),
            description: txt(job.content),
            sourceUrl: url,
            applicationUrl: url,
            publishedAt: date(job.updated_at),
            employmentType: null,
            remote: null,
          }] : [];
        })
      : [];
  }

  if (board.provider === "lever") {
    const parsed = lv.safeParse(raw);
    return parsed.success
      ? parsed.data.flatMap((job) => {
          const url = safe(job.hostedUrl);
          const applicationUrl = safe(job.applyUrl ?? job.hostedUrl);
          if (!url || !applicationUrl) return [];
          const workplace = (job.workplaceType ?? "").toLowerCase();
          return [{
            provider: board.provider,
            title: job.text,
            company,
            location: txt(job.categories?.location, 240),
            description: txt(job.descriptionPlain),
            sourceUrl: url,
            applicationUrl,
            publishedAt: date(job.createdAt),
            employmentType: txt(job.categories?.commitment, 80),
            remote: workplace === "remote" ? true : workplace ? false : null,
          }];
        })
      : [];
  }

  const parsed = ab.safeParse(raw);
  return parsed.success
    ? parsed.data.jobs.flatMap((job) => {
        const url = safe(job.jobUrl);
        const applicationUrl = safe(job.applyUrl ?? job.jobUrl);
        if (!url || !applicationUrl) return [];
        const workplace = (job.workplaceType ?? "").toLowerCase();
        return [{
          provider: board.provider,
          title: job.title,
          company,
          location: txt(job.location, 240),
          description: txt(job.descriptionPlain),
          sourceUrl: url,
          applicationUrl,
          publishedAt: date(job.publishedAt),
          employmentType: txt(job.employmentType, 80),
          remote: workplace.includes("remote") ? true : workplace ? false : null,
        }];
      })
    : [];
}

export async function fetchPublicAtsJobs(
  urls: string[],
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<AtsJob[]> {
  const boards = new Map<string, Board>();
  for (const value of urls) {
    const board = detectPublicAtsBoard(value);
    if (board) boards.set(board.provider + ":" + board.slug, board);
    if (boards.size === 6) break;
  }

  const settled = await Promise.allSettled(
    [...boards.values()].map((board) => read(board, signal, fetcher)),
  );
  return settled.flatMap((result) =>
    result.status === "fulfilled" ? result.value : [],
  );
}
