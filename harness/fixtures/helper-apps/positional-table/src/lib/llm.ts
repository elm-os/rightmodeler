import { generateText } from "ai";

import { modelFor, type Layer } from "./models";

// Every model call in the app goes through this helper.
export async function callModel(
  layer: Layer,
  name: string,
  system: string,
  prompt: string,
): Promise<string> {
  const { text } = await generateText({
    model: modelFor(layer),
    system,
    prompt,
    telemetry: { functionId: name },
  });
  return text.trim();
}
