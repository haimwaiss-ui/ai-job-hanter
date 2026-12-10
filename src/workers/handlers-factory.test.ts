import { describe, expect, it } from "vitest";
import { createWorkerHandlers } from "./handlers";

describe("worker handler factory contract", () => {
  it("provides all handlers required by the worker runtime", () => {
    const handlers = createWorkerHandlers();

    expect(typeof handlers.scrape).toBe("function");
    expect(typeof handlers.processAi).toBe("function");
    expect(typeof handlers.submit).toBe("function");
  });
});
