import { gateway, generateText } from "ai";

export interface CallOptions {
  name: string;
  system: string;
  prompt: string;
}

// Every model call in the app goes through this helper, on one model.
export async function callModel(options: CallOptions): Promise<string> {
  const { text } = await generateText({
    model: gateway("acme/large-1"),
    system: options.system,
    prompt: options.prompt,
    telemetry: { functionId: options.name },
  });
  return text.trim();
}
