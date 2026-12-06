import { callModel } from "./llm";

export function routeMessage(prompt: string): Promise<string> {
  return callModel({
    name: "router",
    model: "acme/large-1",
    system:
      "Route the message to billing, shipping, account or other. Answer with the route only.",
    prompt,
  });
}
