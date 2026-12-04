import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const jsonMutationRoutes = [
  "src/app/api/profile/route.ts",
  "src/app/api/applications/route.ts",
  "src/app/api/events/route.ts",
  "src/app/api/jobs/route.ts",
  "src/app/api/preferences/route.ts",
];

describe("JSON mutation route body limits", () => {
  it.each(jsonMutationRoutes)("uses streamed JSON limits in %s", (routePath) => {
    const source = readFileSync(resolve(process.cwd(), routePath), "utf8");

    expect(source).toContain("readRequestJsonLimited");
    expect(source).not.toContain("contentLengthExceeds");
    expect(source).not.toMatch(/request\.json\s*\(/);
  });
});
