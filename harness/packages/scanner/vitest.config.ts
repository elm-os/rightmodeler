import { defineConfig } from "vitest/config";

// The exhaustive and swarm suites here are CPU bound and shared runners vary severalfold in
// speed, so the timeout is a hang guard only, sized so slow machines are never failed for it.
export default defineConfig({
  test: { testTimeout: 60_000 },
});
