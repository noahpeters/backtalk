import { defineConfig } from "@playwright/test";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
const external = process.env.E2E_BASE_URL;
const baseURL = external || "http://127.0.0.1:8794";
if (external && !process.env.BOOTSTRAP_SECRET)
  throw new Error("Set BOOTSTRAP_SECRET for external verification.");
if (!external) {
  process.env.BACKTALK_LOCAL_TEST_SECRET ||= randomUUID();
  process.env.BOOTSTRAP_SECRET = process.env.BACKTALK_LOCAL_TEST_SECRET;
}
export default defineConfig({
  testDir: "e2e",
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  use: {
    actionTimeout: 10000,
    baseURL,
    launchOptions:
      !process.env.CI && existsSync("/usr/bin/chromium")
        ? { executablePath: "/usr/bin/chromium" }
        : {},
  },
  webServer: external
    ? undefined
    : {
        command:
          "npm run build && wrangler d1 migrations apply DB --local --persist-to .wrangler/e2e && wrangler dev --local --ip 127.0.0.1 --port 8794 --persist-to .wrangler/e2e --var BOOTSTRAP_SECRET:$BOOTSTRAP_SECRET",
        env: {
          WRANGLER_SEND_METRICS: "false",
          WRANGLER_LOG_PATH: ".wrangler/logs",
          CI: "true",
        },
        url: baseURL + "/health",
        timeout: 120_000,
      },
});
