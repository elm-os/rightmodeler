import { generateText, Output } from "ai";
import { z } from "zod";

import { LAYER, modelFor } from "./models";

const schema = z.object({
  vendor: z.string(),
  total: z.number(),
  currency: z.string(),
});

export async function extractInvoices(
  files: Array<{ data: Uint8Array; mediaType: string }>,
) {
  return Promise.all(
    files.map(async (file) => {
      const { output } = await generateText({
        model: modelFor(LAYER.vision),
        output: Output.object({ schema }),
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Read the vendor, total and currency from this invoice.",
              },
              { type: "file", data: file.data, mediaType: file.mediaType },
            ],
          },
        ],
        telemetry: { functionId: "extract-invoice" },
      });
      return output;
    }),
  );
}
