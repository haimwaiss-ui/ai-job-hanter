import { describe, expect, it } from "vitest";
import { normalizeJobSpyRows } from "@/lib/jobs/jobspy";

describe("JobSpy normalization", () => {
  it("normalizes LinkedIn, Indeed and Google Jobs results", () => {
    const jobs = normalizeJobSpyRows([
      {
        site: "linkedin",
        title: "Data Analyst",
        company: "Example",
        location: "Tel Aviv",
        description: "SQL and Python",
        source_url: "https://www.linkedin.com/jobs/view/123",
        application_url: "https://careers.example.com/jobs/123",
        date_posted: "2026-11-29",
        job_type: "Full-time",
        is_remote: false,
      },
      {
        site: "indeed",
        title: "BI Analyst",
        company: "Acme",
        source_url: "https://il.indeed.com/viewjob?jk=123",
        application_url: "https://il.indeed.com/viewjob?jk=123",
      },
      {
        site: "google",
        title: "Automation Engineer",
        company: "Robotics Ltd",
        source_url: "https://www.google.com/search?q=jobs",
        application_url: "https://robotics.example/jobs/1",
      },
    ]);

    expect(jobs).toHaveLength(3);
    expect(jobs.map((job) => job.provider)).toEqual([
      "jobspy_linkedin",
      "jobspy_indeed",
      "jobspy_google",
    ]);
    expect(jobs[0].location).toBe("Tel Aviv");
  });

  it("rejects unsafe URLs and malformed provider output", () => {
    expect(normalizeJobSpyRows([{
      site: "linkedin",
      title: "Unsafe",
      company: "Example",
      source_url: "http://localhost/admin",
      application_url: "https://example.com/apply",
    }])).toEqual([]);
    expect(normalizeJobSpyRows("not-an-array")).toEqual([]);
  });
});
