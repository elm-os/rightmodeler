import { readFileSync } from "node:fs";

import { minimumTrialsForFloor } from "@rightmodeler/kernel";
import { IGNORED_DIRECTORIES } from "@rightmodeler/scanner";
import { describe, expect, it } from "vitest";

import { openAiJsonlAdapter } from "./data/adapters.js";

const doc = readFileSync(
  new URL("../docs/reference-cases.md", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");

describe("reference cases doc", () => {
  it("lists the directory names the scanner ignores", () => {
    const line = doc
      .split("\n")
      .find((text) => text.startsWith("- Files under these directory names:"));
    expect(line).toBe(
      `- Files under these directory names: ${[...IGNORED_DIRECTORIES].map((name) => `\`${name}\``).join(", ")}.`,
    );
  });

  it("states the held-out case counts the kernel requires at the default floor", () => {
    expect(doc).toContain("At the default quality floor of 0.85");
    const rows = [...doc.matchAll(/^\| (\d+) +\| (\d+) +\|$/gmu)].map(
      (match) => [Number(match[1]), Number(match[2])],
    );
    expect(rows).toEqual(
      [1, 3, 6].map((candidates) => [
        candidates,
        minimumTrialsForFloor(0.85, candidates),
      ]),
    );
  });

  it("gives an example line the OpenAI log reader reads as one case", () => {
    const example = /```json\n([\s\S]*?)\n```/u.exec(doc)?.[1];
    expect(example).toBeDefined();
    const [run] = openAiJsonlAdapter.adapt([JSON.parse(example!)]);
    expect(run?.steps).toEqual([
      expect.objectContaining({
        family: "summarize",
        model: "acme/large-1",
        systemPrompt: "Summarize the article in two sentences.",
        usage: { inputTokens: 31, outputTokens: 14 },
        output: {
          role: "assistant",
          content:
            "The library extended its weekend hours. Visits rose 18 percent this spring.",
        },
      }),
    ]);
  });
});
