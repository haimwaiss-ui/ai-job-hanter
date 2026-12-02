import type { WorkerQueueName } from "./contracts";

export type WorkerQueueRateLimitBucket =
  | "worker_scrape"
  | "worker_ai"
  | "worker_submission";

const QUEUE_RATE_LIMIT_BUCKETS: Record<WorkerQueueName, WorkerQueueRateLimitBucket> = {
  "scraper-queue": "worker_scrape",
  "ai-processing-queue": "worker_ai",
  "submission-queue": "worker_submission",
};

export function workerQueueRateLimitBucket(
  queueName: WorkerQueueName,
): WorkerQueueRateLimitBucket {
  return QUEUE_RATE_LIMIT_BUCKETS[queueName];
}
