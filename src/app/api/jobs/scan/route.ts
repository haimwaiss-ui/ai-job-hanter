import { NextResponse } from "next/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { parseUserApiRateLimitResult } from "@/lib/http/user-api-rate-limit";
import { jobScanRequestSchema } from "@/lib/validation/job-hunter";
import {
  JOB_SEARCH_GROUPS,
  normalizeJobUrl,
  searchTavilyGroup,
} from "@/lib/jobs/tavily";
import { fetchPublicAtsJobs } from "@/lib/jobs/ats-feeds";
import { searchApifySocialJobs, type ApifySocialSource } from "@/lib/jobs/apify-social";
import { searchJobSpyJobs } from "@/lib/jobs/jobspy";
import { fetchRemoteOkJobs } from "@/lib/jobs/free-feeds";
import type { AtsJob, AtsProvider } from "@/lib/jobs/ats-feeds";
import {
  hasJsonContentType,
  isSameOriginMutation,
  readRequestTextLimited,
  MAX_JSON_BODY_BYTES,
} from "@/lib/http/request-guards";

export const runtime = "nodejs";
export const maxDuration = 60;

type Candidate = {
  url: string;
  applicationUrl: string;
  title: string;
  description: string | null;
  company: string;
  location: string;
  provider: AtsProvider | "tavily";
  publishedAt: string | null;
  employmentType: string | null;
  remote: boolean | null;
  score: number | null;
};

function fromAts(job: AtsJob, fallbackLocation: string): Candidate | null {
  const url = normalizeJobUrl(job.sourceUrl);
  const applicationUrl = normalizeJobUrl(job.applicationUrl);
  if (!url || !applicationUrl) return null;
  return {
    url,
    applicationUrl,
    title: job.title,
    description: job.description,
    company: job.company,
    location: job.location ?? fallbackLocation,
    provider: job.provider,
    publishedAt: job.publishedAt,
    employmentType: job.employmentType,
    remote: job.remote,
    score: null,
  };
}

export async function POST(request: Request) {
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "Invalid request origin" }, { status: 403 });
  }
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Expected application/json" }, { status: 415 });
  }

  const supabase = await createSupabaseServerClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const bodyRead = await readRequestTextLimited(request, MAX_JSON_BODY_BYTES);
  if (!bodyRead.ok) {
    return NextResponse.json({
      error: bodyRead.reason === "too_large" ? "Request body too large" : "Invalid JSON body",
      code: bodyRead.reason === "too_large" ? "BODY_TOO_LARGE" : "INVALID_JSON",
    }, { status: bodyRead.reason === "too_large" ? 413 : 400 });
  }

  let body: unknown;
  try {
    body = JSON.parse(bodyRead.text);
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsedBody = jobScanRequestSchema.safeParse(body);
  if (!parsedBody.success) {
    return NextResponse.json({ error: "Invalid job search query" }, { status: 422 });
  }

  const { data: profile, error: profileError } = await supabase
    .from("profiles")
    .select("headline,location,skills,preferred_locations")
    .eq("user_id", user.id)
    .maybeSingle();
  if (profileError) {
    return NextResponse.json({ error: "Unable to load search profile" }, { status: 500 });
  }

  const roleAndSkills = [
    parsedBody.data.query,
    profile?.headline,
    ...(profile?.skills ?? []),
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (roleAndSkills.length === 0) {
    return NextResponse.json({
      error: "הזן תפקיד או מיומנויות בפרופיל לפני הפעלת הסריקה.",
      code: "JOB_SEARCH_QUERY_REQUIRED",
    }, { status: 422 });
  }

  const { data: rateLimitData, error: rateLimitError } = await supabase.rpc(
    "consume_user_api_rate_limit",
    { p_bucket: "job_scan" },
  );
  const rateLimit = parseUserApiRateLimitResult(rateLimitData);
  if (rateLimitError || !rateLimit) {
    console.error("job_scan_rate_limit_unavailable", rateLimitError?.code ?? "invalid_result");
    return NextResponse.json({
      error: "שירות הגבלת הבקשות אינו זמין כרגע. נסה שוב מאוחר יותר.",
      code: "JOB_SCAN_RATE_LIMIT_UNAVAILABLE",
    }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  if (!rateLimit.allowed) {
    return NextResponse.json({
      error: "בוצעו יותר מדי סריקות בזמן קצר. נסה שוב בעוד מספר שניות.",
      code: "JOB_SCAN_RATE_LIMITED",
      retryAfterSeconds: rateLimit.retry_after_seconds,
    }, {
      status: 429,
      headers: {
        "Retry-After": String(rateLimit.retry_after_seconds),
        "Cache-Control": "no-store",
      },
    });
  }

  const location = profile?.location ?? "ישראל";
  const query = [
    ...roleAndSkills,
    ...(profile?.preferred_locations ?? []),
    location,
    "Israel",
  ].filter(Boolean).join(" ").slice(0, 500);

  const tavilyKey = process.env.TAVILY_API_KEY;
  const apifyToken = process.env.APIFY_SOCIAL_ENABLED === "true" ? process.env.APIFY_API_TOKEN : undefined;
  const jobSpyEnabled = process.env.JOBSPY_INLINE_ENABLED === "true";

  const controller = new AbortController();
  const requestAbort = () => controller.abort();
  request.signal.addEventListener("abort", requestAbort, { once: true });
  const deadline = setTimeout(() => controller.abort(), 55_000);

  try {
    const tavilyPromise = tavilyKey
      ? Promise.allSettled(JOB_SEARCH_GROUPS.map((group) =>
          searchTavilyGroup(tavilyKey, group, query, controller.signal),
        ))
      : Promise.resolve([]);
    const apifySources: ApifySocialSource[] = ["linkedin", "facebook", "x"];
    const apifyPromise = apifyToken
      ? Promise.allSettled(apifySources.map((source) =>
          searchApifySocialJobs(apifyToken, source, query, location, controller.signal),
        ))
      : Promise.resolve([]);
    const jobSpyPromise = jobSpyEnabled
      ? searchJobSpyJobs(query, location, controller.signal).then(
          (jobs) => ({ status: "fulfilled" as const, value: jobs }),
          () => ({ status: "rejected" as const, value: [] as AtsJob[] }),
        )
      : Promise.resolve({ status: "skipped" as const, value: [] as AtsJob[] });
    const remoteOkPromise = fetchRemoteOkJobs(roleAndSkills.join(" "), controller.signal).then(
      (jobs) => ({ status: "fulfilled" as const, value: jobs }),
      () => ({ status: "rejected" as const, value: [] as AtsJob[] }),
    );

    const [tavilySettled, apifySettled, jobSpyResult, remoteOkResult] = await Promise.all([
      tavilyPromise,
      apifyPromise,
      jobSpyPromise,
      remoteOkPromise,
    ]);

    const tavilyGroups = tavilySettled.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    const tavilyFailed = tavilySettled.length - tavilyGroups.length +
      tavilyGroups.filter((result) => result.error !== undefined).length;
    const tavilyResults = tavilyGroups.flatMap((result) => result.results);
    const apifyJobs = apifySettled.flatMap((result) =>
      result.status === "fulfilled" ? result.value : [],
    );
    const apifyFailed = apifySettled.length - apifyJobs.length;
    const jobSpyJobs = jobSpyResult.status === "fulfilled" ? jobSpyResult.value : [];
    const remoteOkJobs = remoteOkResult.value;

    const atsJobs = await fetchPublicAtsJobs(
      tavilyResults.map((item) => item.url),
      controller.signal,
    );

    const candidates: Candidate[] = [
      ...tavilyResults.flatMap((item) => {
        const url = normalizeJobUrl(item.url);
        if (!url) return [];
        return [{
          url,
          applicationUrl: url,
          title: item.title,
          description: item.content ?? null,
          company: new URL(url).hostname.replace(/^www\./, ""),
          location,
          provider: "tavily" as const,
          publishedAt: item.published_date ?? null,
          employmentType: null,
          remote: null,
          score: item.score ?? null,
        }];
      }),
      ...atsJobs.flatMap((job) => {
        const candidate = fromAts(job, location);
        return candidate ? [candidate] : [];
      }),
      ...jobSpyJobs.flatMap((job) => {
        const candidate = fromAts(job, location);
        return candidate ? [candidate] : [];
      }),
      ...remoteOkJobs.flatMap((job) => {
        const candidate = fromAts(job, "Remote");
        return candidate ? [candidate] : [];
      }),
      ...apifyJobs.flatMap((job) => {
        const candidate = fromAts(job, location);
        return candidate ? [candidate] : [];
      }),
    ];

    const unique = new Map<string, Candidate>();
    for (const candidate of candidates) {
      const previous = unique.get(candidate.url);
      if (!previous ||
          (candidate.provider !== "tavily" && previous.provider === "tavily") ||
          ((candidate.score ?? 0) > (previous.score ?? 0))) {
        unique.set(candidate.url, candidate);
      }
    }

    const urls = [...unique.keys()];
    const { data: existing, error: existingError } = urls.length
      ? await supabase.from("jobs").select("source_url").eq("user_id", user.id).in("source_url", urls)
      : { data: [], error: null };
    if (existingError) {
      console.error("job_search_existing_lookup_failed", existingError.code);
      return NextResponse.json({ error: "לא ניתן לבדוק כפילויות במאגר המשרות." }, { status: 500 });
    }

    const known = new Set((existing ?? []).map((item) => {
      return typeof item.source_url === "string" ? normalizeJobUrl(item.source_url) : null;
    }).filter((value): value is string => Boolean(value)));
    const fresh = [...unique.values()].filter((item) => !known.has(item.url));
    const rows = fresh.map((item) => ({
      user_id: user.id,
      source: "web_search",
      source_url: item.url,
      application_url: item.applicationUrl,
      company_name: item.company.slice(0, 200),
      title: (item.title || "משרה").slice(0, 180),
      description: (item.description ?? "").slice(0, 5000),
      location: item.location.slice(0, 200),
      employment_type: null,
      remote: item.remote ?? false,
      published_at: item.publishedAt,
      raw_metadata: {
        search_provider: item.provider,
        search_query: query.slice(0, 240),
        relevance_score: item.score,
        published_date: item.publishedAt,
        employment_type: item.employmentType,
        remote: item.remote,
      },
      scraped_at: new Date().toISOString(),
    }));

    let inserted: Array<{
      id: string;
      title: string;
      company_name: string;
      location: string | null;
      application_url: string | null;
      source_url: string | null;
      created_at: string;
      raw_metadata: unknown;
    }> = [];
    if (rows.length) {
      const { data, error } = await supabase.from("jobs").insert(rows)
        .select("id,title,company_name,location,application_url,source_url,created_at,raw_metadata");
      if (error) {
        console.error("job_search_save_failed", error.code);
        return NextResponse.json({
          error: "החיפוש הצליח אך שמירת המשרות נכשלה. בדוק הרשאות וטבלת jobs.",
          code: "JOB_SEARCH_SAVE_FAILED",
        }, { status: 500 });
      }
      inserted = data ?? [];
    }

    const sourceCounts = {
      tavily: tavilyResults.length,
      ats: atsJobs.length,
      jobspy: jobSpyJobs.length,
      remoteok: remoteOkJobs.length,
      apify_linkedin: apifyJobs.filter((job) => job.provider === "apify_linkedin").length,
      apify_facebook: apifyJobs.filter((job) => job.provider === "apify_facebook").length,
      apify_x: apifyJobs.filter((job) => job.provider === "apify_x").length,
    };
    const providerStatus = {
      tavily: tavilyKey ? (tavilyFailed ? "partial" : "ok") : "not_configured",
      apify: apifyToken ? (apifyFailed ? "partial" : "ok") : (process.env.APIFY_API_TOKEN ? "disabled" : "not_configured"),
      jobspy: jobSpyEnabled ? (jobSpyResult.status === "fulfilled" ? "ok" : "unavailable") : "not_configured",
      remoteok: remoteOkResult.status === "fulfilled" ? "ok" : "unavailable",
    };

    const { error: eventError } = await supabase.from("user_activity_events").insert({
      user_id: user.id,
      event_type: "scan_requested",
      payload: {
        provider: "combined",
        found: unique.size,
        inserted: inserted.length,
        source_counts: sourceCounts,
        failed_sources: tavilyFailed + apifyFailed + (jobSpyResult.status === "rejected" ? 1 : 0) + (remoteOkResult.status === "rejected" ? 1 : 0),
      },
    });
    if (eventError) console.warn("job_scan_event_write_failed");

    const found = unique.size;
    const jobs = inserted.map((job) => ({
      ...job,
      source_provider: (job.raw_metadata as { search_provider?: string } | null)?.search_provider ?? "unknown",
    }));
    return NextResponse.json({
      jobs,
      found,
      inserted: inserted.length,
      sourceCounts,
      providerStatus,
      failedSources: tavilyFailed + apifyFailed + (jobSpyResult.status === "rejected" ? 1 : 0) + (remoteOkResult.status === "rejected" ? 1 : 0),
      message: `הסריקה המשולבת הסתיימה: נמצאו ${found} תוצאות ייחודיות, ${inserted.length} משרות חדשות נשמרו.`,
    });
  } finally {
    clearTimeout(deadline);
    request.signal.removeEventListener("abort", requestAbort);
  }
}
