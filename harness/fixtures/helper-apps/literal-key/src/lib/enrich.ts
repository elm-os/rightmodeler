import { generateText } from "ai";

import { modelFor } from "./models";

export async function enrichDocument(doc: string) {
  const [summary, keywords] = await Promise.all([
    generateText({
      model: modelFor("enricher"),
      system: "Summarize the document in one sentence.",
      prompt: doc,
      telemetry: { functionId: "enrich-summary" },
    }),
    generateText({
      model: modelFor("enricher"),
      system: "List three keywords for the document, separated by commas.",
      prompt: doc,
      telemetry: { functionId: "enrich-keywords" },
    }),
  ]);
  return { summary: summary.text, keywords: keywords.text };
}

export async function enrichWithRetry(doc: string): Promise<string> {
  try {
    return (await generateText({ model: modelFor("enricher"), prompt: doc }))
      .text;
  } catch {
    return (await generateText({ model: modelFor("enricher"), prompt: doc }))
      .text;
  }
}
