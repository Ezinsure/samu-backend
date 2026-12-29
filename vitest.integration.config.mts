import { defineConfig } from "vitest/config";

/** Matches docker-compose.test.yml. CI can point TEST_DATABASE_URL elsewhere. */
const DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://samu:samu@localhost:54330/samu_test?schema=public";

/**
 * Integration tests run real services against a disposable PostgreSQL
 * (see docker-compose.test.yml). Unit tests stay in vitest.config.mts.
 */
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    globalSetup: ["tests/integration/support/global-setup.ts"],
    setupFiles: ["tests/integration/support/setup.ts"],
    // Every file shares one database, so files must not run side by side.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // Set explicitly so values from a developer's .env are never used.
    env: {
      NODE_ENV: "test",
      DATABASE_URL,
      JWT_ACCESS_SECRET: "test-access-secret-test-access-secret-0000",
      JWT_REFRESH_SECRET: "test-refresh-secret-test-refresh-secret-000",
      RESEND_API_KEY: "test-key-not-real",
      EZINSURE_VERIFY_MODE: "mock",
    },
  },
});
