import { generateText } from "ai";

import { LAYER, modelFor } from "./models";

// An earlier version called generateText({ model, prompt }) once per batch.
export const ROUTER_NOTE = "Replies to routed messages use streamText( later.";

export function batchLabel(n: number): string {
  return `generateText(${n}) routes per batch`;
}

export async function routeMessages(messages: string[]): Promise<string[]> {
  return Promise.all(
    messages.map(async (prompt) => {
      const { text } = await generateText({
        model: modelFor(LAYER.router),
        system:
          "Route the message to billing, shipping, account or other. Answer with the route only.",
        prompt,
        telemetry: { functionId: "router" },
      });
      return text.trim();
    }),
  );
}
