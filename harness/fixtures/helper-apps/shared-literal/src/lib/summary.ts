import { callModel } from "./llm";

export function summarize(prompt: string): Promise<string> {
  return callModel({
    name: "enrich-summary",
    system: "Summarize the document in one sentence.",
    prompt,
  });
}
