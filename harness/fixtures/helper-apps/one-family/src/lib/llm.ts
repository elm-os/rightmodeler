import { gateway, generateText } from "ai";

export interface CallOptions {
  name: string;
  model: string;
  system: string;
  prompt: string;
}

// Every model call in the app goes through this helper.
export async function callModel(options: CallOptions): Promise<string> {
  const { text } = await generateText({
    model: gateway(options.model),
    system: options.system,
    prompt: options.prompt,
    telemetry: { functionId: options.name },
  });
  return text.trim();
}
