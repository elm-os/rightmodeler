import { callModel } from "./llm";

export function summarize(prompt: string) {
  return callModel(
    "enrich-summary",
    "Summarize the document in one sentence.",
    prompt,
  );
}
