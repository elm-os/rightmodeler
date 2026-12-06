import { callModel } from "./llm";

export function summarize(prompt: string): Promise<string> {
  return callModel(
    "enricher",
    "enrich-summary",
    "Summarize the document in one sentence.",
    prompt,
  );
}
