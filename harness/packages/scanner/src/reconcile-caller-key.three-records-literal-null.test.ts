import { describe, expect, it } from "vitest";

import { exhaust, RECORD_OPTIONS } from "./test-support/caller-key-oracle.js";

// One of six files that split the three-record exhaustive domain of reconcile-caller-key.test.ts
// by its first record, so that no one file keeps a worker busy for long.
const first = { kind: "literal", model: null } as const;

describe("caller-key reconcile pass, exhaustive", () => {
  it(`exhaustive: three records, the first ${first.kind} with model ${first.model}`, async () => {
    const arrangements = RECORD_OPTIONS.flatMap((second) =>
      RECORD_OPTIONS.map((third) => [first, second, third]),
    );
    const { cases, failures } = await exhaust(arrangements);
    expect(failures).toEqual([]);
    expect(cases).toBe(36 * 1028 * 2);
  });
});
