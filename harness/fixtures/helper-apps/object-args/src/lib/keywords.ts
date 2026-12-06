import { callModel } from "./llm";

export function keywords(prompt: string): Promise<string> {
  return callModel({
    name: "enrich-keywords",
    model: "acme/large-1",
    system: "List three keywords for the document, separated by commas.",
    prompt,
  });
}
