import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    environment: "node", include: ["tests/**/*.test.ts"], hookTimeout: 60000, testTimeout: 30000,
    env: { DEMO_COOKIE_SECRET: "vitest-only-secret-vitest-only-0123456789" }, // tests that run in production mode need a demo cookie secret, as production does
  }, // PGlite suites boot a database in beforeAll and compete for CPU when files run in parallel
});
