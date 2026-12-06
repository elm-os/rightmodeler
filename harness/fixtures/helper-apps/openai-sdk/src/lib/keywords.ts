import { callModel } from "./llm";

export function keywords(prompt: string) {
  return callModel(
    "enrich-keywords",
    "List three keywords for the document, separated by commas.",
    prompt,
  );
}
