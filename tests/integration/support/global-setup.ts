import { execFileSync } from "node:child_process";
import path from "node:path";
import type { TestProject } from "vitest/node";
import { assertDisposableDatabase } from "./test-database.js";

/** Runs once before all integration tests: brings the schema up to date. */
export default function setup(project: TestProject) {
  // The same URL the tests get, from vitest.integration.config.mts.
  const databaseUrl: string | undefined = project.config.env.DATABASE_URL;
  assertDisposableDatabase(databaseUrl);

  // Call the Prisma CLI through Node so this works the same on every OS.
  const prismaCli = path.resolve("node_modules/prisma/build/index.js");
  try {
    execFileSync(process.execPath, [prismaCli, "migrate", "deploy"], {
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: "pipe",
    });
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(
      "Could not prepare the test database. Is it running? Try `npm run test:db:up`.\n" +
        `${stdout?.toString() ?? ""}${stderr?.toString() ?? ""}`,
    );
  }
}
