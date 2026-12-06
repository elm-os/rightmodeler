import { callModel } from "./llm";

export function routeMessage(prompt: string) {
  return callModel(
    "router",
    "Route the message to billing, shipping, account or other. Answer with the route only.",
    prompt,
  );
}
