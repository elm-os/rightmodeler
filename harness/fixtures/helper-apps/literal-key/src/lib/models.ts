import { gateway } from "ai";

// One model per task layer, changed here and nowhere else.
const MODELS = {
  router: "acme/large-1",
  enricher: "acme/large-1",
  agent: "acme/large-1",
  vision: "acme/large-1",
};

export type Layer = keyof typeof MODELS;

export const LAYER = {
  router: "router",
  enricher: "enricher",
  agent: "agent",
  vision: "vision",
} as const satisfies Record<Layer, Layer>;

export function modelFor(layer: Layer) {
  return gateway(MODELS[layer]);
}
