import { callStream } from "./llm";

export function keywords(prompt: string) {
  return callStream(
    "enrich-keywords",
    "List three keywords for the document, separated by commas.",
    prompt,
  );
}
