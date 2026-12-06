import { callModel } from "./llm";

export function keywords(prompt: string): Promise<string> {
  return callModel(
    "enricher",
    "enrich-keywords",
    "List three keywords for the document, separated by commas.",
    prompt,
  );
}
