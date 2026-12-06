import { gateway } from "ai";

// One model per task layer, changed here and nowhere else.
const MODELS = {
  router: "acme/large-1",
  enricher: "acme/large-1",
};

export type Layer = keyof typeof MODELS;

export function modelFor(layer: Layer) {
  return gateway(MODELS[layer]);
}
