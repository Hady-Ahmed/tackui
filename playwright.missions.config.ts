import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

const port = process.env.E2E_APP_PORT || "3991";
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  ...base,
  testDir: "./e2e/missions",
  testIgnore: [],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  outputDir: "test-results/missions",
  use: { ...base.use, baseURL, timezoneId: "UTC" },
  webServer: {
    ...base.webServer,
    command: "node e2e/web-server.mjs --missions",
    env: { E2E_APP_PORT: port },
    url: `${baseURL}/api/health?deep=true`,
    reuseExistingServer: false,
    timeout: 180_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
