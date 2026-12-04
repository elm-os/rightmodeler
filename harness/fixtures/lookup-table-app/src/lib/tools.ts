import { dynamicTool, tool } from "ai";
import { z } from "zod";

export const lookupOrder = tool({
  description: "Look up the status of an order by its number.",
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId, status: "shipped" }),
});

export const refundOrder = tool({
  description: "Start a refund for an order.",
  inputSchema: z.object({ orderId: z.string(), reason: z.string() }),
  execute: async ({ orderId }) => ({ orderId, refund: "started" }),
});

export const searchHelp = dynamicTool({
  description: "Search the help center.",
  inputSchema: z.object({ query: z.string() }),
  execute: async () => ({ articles: [] }),
});

export const tools = { lookupOrder, refundOrder, searchHelp };
