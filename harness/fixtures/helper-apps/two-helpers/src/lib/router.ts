import { callText } from "./llm";

export function routeMessage(prompt: string) {
  return callText(
    "router",
    "Route the message to billing, shipping, account or other. Answer with the route only.",
    prompt,
  );
}
