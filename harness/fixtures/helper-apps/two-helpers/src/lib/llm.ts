import { gateway, generateText, streamText } from "ai";

export async function callText(name: string, system: string, prompt: string) {
  const { text } = await generateText({
    model: gateway("acme/large-1"),
    system,
    prompt,
    telemetry: { functionId: name },
  });
  return text.trim();
}

export function callStream(name: string, system: string, prompt: string) {
  return streamText({
    model: gateway("acme/large-1"),
    system,
    prompt,
    telemetry: { functionId: name },
  });
}
