import { OpenTelemetry } from "@ai-sdk/otel";
import { registerTelemetry } from "ai";

// Spans carry timing and token usage only: prompts and outputs are never recorded.
export function register() {
  registerTelemetry(
    new OpenTelemetry({ recordInputs: false, recordOutputs: false }),
  );
}
