import { callModel } from "./llm";

export function routeMessage(prompt: string): Promise<string> {
  return callModel(
    "router",
    "router",
    "Route the message to billing, shipping, account or other. Answer with the route only.",
    prompt,
  );
}
