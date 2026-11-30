import { describe, expect, it, vi } from "vitest";
import { searchApifySocialJobs } from "@/lib/jobs/apify-social";

describe("searchApifySocialJobs", () => {
  it("runs LinkedIn jobs Actor with bounded input and normalizes public job rows", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.hostname).toBe("api.apify.com");
      expect(url.pathname).toContain("subimpact~linkedin-jobs-api");
      expect(url.searchParams.get("maxItems")).toBe("10");
      expect(url.searchParams.get("maxTotalChargeUsd")).toBe("0.25");
      expect(init?.headers).toMatchObject({ Authorization: "Bearer test-token" });
      const body = JSON.parse(String(init?.body));
      expect(body.searches[0]).toEqual({ keywords: "data analyst Israel", location: "Tel Aviv" });
      return new Response(JSON.stringify([{
        jobUrl: "https://www.linkedin.com/jobs/view/123",
        title: "Data Analyst",
        companyName: "Example Ltd",
        location: "Tel Aviv",
        descriptionText: "Analyze data",
      }]), { status: 200, headers: { "content-type": "application/json" } });
    });
    const jobs = await searchApifySocialJobs("test-token", "linkedin", "data analyst Israel", "Tel Aviv", undefined, fetcher);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      title: "Data Analyst",
      company: "Example Ltd",
      sourceUrl: "https://www.linkedin.com/jobs/view/123",
      provider: "apify_linkedin",
    });
  });

  it("normalizes Facebook public post search results", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify([{
      postUrl: "https://www.facebook.com/example/posts/123",
      text: "דרוש/ה מנתח/ת נתונים",
      authorName: "Example Careers",
    }]), { status: 200 }));
    const jobs = await searchApifySocialJobs("test-token", "facebook", "מנתח נתונים", "Israel", undefined, fetcher);
    expect(jobs[0]).toMatchObject({
      title: "דרוש/ה מנתח/ת נתונים",
      company: "Example Careers",
      provider: "apify_facebook",
    });
  });

  it("normalizes X public posts and rejects non-platform URLs", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify([
      { url: "https://x.com/company/status/456", fullText: "Hiring automation engineer", username: "ExampleCo" },
      { url: "https://evil.example/redirect", fullText: "Not a valid source", username: "bad" },
    ]), { status: 200 }));
    const jobs = await searchApifySocialJobs("test-token", "x", "automation engineer hiring", "Israel", undefined, fetcher);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      title: "Hiring automation engineer",
      company: "ExampleCo",
      provider: "apify_x",
    });
  });

  it("rejects an oversized dataset response", async () => {
    const fetcher = vi.fn(async () => new Response("x".repeat(2 * 1024 * 1024 + 1), { status: 200 }));
    await expect(searchApifySocialJobs("test-token", "x", "jobs", "Israel", undefined, fetcher))
      .rejects.toThrow("APIFY_DATASET_TOO_LARGE");
  });

  it("never calls Apify without a token", async () => {
    const fetcher = vi.fn();
    await expect(searchApifySocialJobs("", "x", "jobs", "Israel", undefined, fetcher))
      .rejects.toThrow("APIFY_NOT_CONFIGURED");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
