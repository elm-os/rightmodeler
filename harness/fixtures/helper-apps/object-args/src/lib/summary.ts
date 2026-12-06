import { callModel } from "./llm";

export function summarize(prompt: string): Promise<string> {
  return callModel({
    name: "enrich-summary",
    model: "acme/large-1",
    system: "Summarize the document in one sentence.",
    prompt,
  });
}
