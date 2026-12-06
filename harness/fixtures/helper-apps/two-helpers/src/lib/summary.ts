import { callText } from "./llm";

export function summarize(prompt: string) {
  return callText(
    "enrich-summary",
    "Summarize the document in one sentence.",
    prompt,
  );
}
