import { describe, expect, it } from "vitest";
import { workerQueueRateLimitBucket } from "./queue-rate-limit";

describe("workerQueueRateLimitBucket", () => {
  it.each([
    ["scraper-queue", "worker_scrape"],
    ["ai-processing-queue", "worker_ai"],
    ["submission-queue", "worker_submission"],
  ] as const)("maps %s to its fixed server-side quota bucket", (queue, bucket) => {
    expect(workerQueueRateLimitBucket(queue)).toBe(bucket);
  });
});
