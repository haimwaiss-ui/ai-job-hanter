import { describe, expect, it, vi } from "vitest";
import { fetchRemoteOkJobs } from "./free-feeds";

describe("free Remote OK feed", () => {
  it("normalizes public job rows and filters by relevant keywords", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify([
      { last_updated: 1, legal: "Credit Remote OK and link to the original posting" },
      {
        id: "123",
        position: "Senior Data Analyst",
        company: "Example Co",
        location: "Worldwide",
        description: "SQL, dashboards and analytics",
        date: "2026-11-28T10:00:00Z",
        url: "https://remoteok.com/remote-jobs/data-analyst-123",
        apply_url: "https://remoteok.com/remote-jobs/data-analyst-123",
        tags: ["sql", "analytics"],
      },
      {
        id: "456",
        position: "Graphic Designer",
        company: "Design Co",
        url: "https://remoteok.com/remote-jobs/designer-456",
        tags: ["design"],
      },
      {
        id: "789",
        position: "Fake link",
        company: "Bad Co",
        url: "https://evil.example/job",
      },
    ]), { status: 200 }));

    const jobs = await fetchRemoteOkJobs("Data Analyst SQL", undefined, fetcher);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      provider: "remoteok",
      title: "Senior Data Analyst",
      company: "Example Co",
      remote: true,
      sourceUrl: "https://remoteok.com/remote-jobs/data-analyst-123",
    });
  });

  it("returns an empty list for invalid payloads and never follows redirects", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("not-json", { status: 200 }));
    expect(await fetchRemoteOkJobs("developer", undefined, fetcher)).toEqual([]);
    expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: "error" });
  });
});
