import { describe, expect, it, vi } from "vitest";
import { detectPublicAtsBoard, fetchPublicAtsJobs } from "./ats-feeds";

describe("public ATS feeds", () => {
  it("allows only exact HTTPS ATS board hosts", () => {
    expect(detectPublicAtsBoard("https://boards.greenhouse.io/acme/jobs/1")?.provider)
      .toBe("greenhouse");
    expect(detectPublicAtsBoard("https://jobs.lever.co/acme/1")?.slug)
      .toBe("acme");
    expect(detectPublicAtsBoard("https://jobs.ashbyhq.com/acme")?.provider)
      .toBe("ashby");
    expect(detectPublicAtsBoard("https://evil.test/boards.greenhouse.io/acme"))
      .toBeNull();
    expect(detectPublicAtsBoard("http://jobs.lever.co/acme")).toBeNull();
    expect(detectPublicAtsBoard("https://user:pass@jobs.lever.co/acme")).toBeNull();
  });

  it("normalizes a Greenhouse feed and never fetches arbitrary result URLs", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({
        jobs: [{
          title: "Engineer",
          absolute_url: "https://boards.greenhouse.io/acme/jobs/1",
          content: "Build things",
          location: { name: "Tel Aviv" },
        }],
      }), { status: 200 }),
    );

    const jobs = await fetchPublicAtsJobs(
      ["https://boards.greenhouse.io/acme/jobs/1"],
      undefined,
      fetcher,
    );

    expect(jobs).toHaveLength(1);
    expect(jobs[0].company).toBe("Acme");
    expect(String(fetcher.mock.calls[0][0])).toContain("boards-api.greenhouse.io");

    const unusedFetcher = vi.fn<typeof fetch>();
    expect(await fetchPublicAtsJobs(
      ["https://not-ats.example/jobs/1"],
      undefined,
      unusedFetcher,
    )).toEqual([]);
    expect(unusedFetcher).not.toHaveBeenCalled();
  });

  it("rejects an oversized streamed response even when Content-Length is absent", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
        controller.close();
      },
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(body, { status: 200 }),
    );

    const jobs = await fetchPublicAtsJobs(
      ["https://boards.greenhouse.io/acme"],
      undefined,
      fetcher,
    );

    expect(jobs).toEqual([]);
  });

  it("rejects a response whose declared length already exceeds the cap", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(body, {
        status: 200,
        headers: { "content-length": String(2 * 1024 * 1024 + 1) },
      }),
    );

    const jobs = await fetchPublicAtsJobs(
      ["https://boards.greenhouse.io/acme"],
      undefined,
      fetcher,
    );

    expect(jobs).toEqual([]);
    expect(cancel).toHaveBeenCalled();
  });
});
