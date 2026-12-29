import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // These need PostgreSQL: see vitest.integration.config.mts.
    exclude: ["tests/integration/**", "node_modules/**"],
    // Unit tests never touch a real database or mail provider; these values
    // only satisfy the env validation in src/config/env.ts.
    env: {
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://test:test@localhost:5432/test",
      JWT_ACCESS_SECRET: "test-access-secret-test-access-secret-0000",
      JWT_REFRESH_SECRET: "test-refresh-secret-test-refresh-secret-000",
    },
  },
});
