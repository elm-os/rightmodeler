import { streamText, type ModelMessage } from "ai";

import { LAYER, modelFor } from "../../../lib/models";
import { tools } from "../../../lib/tools";

type TOOLS = typeof tools;

export async function POST(request: Request) {
  const { messages }: { messages: ModelMessage[] } = await request.json();
  return streamText<TOOLS, never>({
    model: modelFor(LAYER.agent),
    system: "You are the support agent. Use the tools to look up orders.",
    messages,
    tools,
    telemetry: { functionId: "chat-agent" },
  }).toUIMessageStreamResponse();
}
