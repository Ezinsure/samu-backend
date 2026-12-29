import { afterAll, beforeEach, vi } from "vitest";
import { prisma } from "../../../src/lib/prisma.js";
import { assertDisposableDatabase } from "./test-database.js";

// Check again inside the worker: this is the URL Prisma will really use.
assertDisposableDatabase(process.env.DATABASE_URL);

// No integration test may send a real email.
vi.mock("../../../src/lib/mailer.js", () => ({
  isMailConfigured: () => false,
  sendMail: async () => ({ delivered: false }),
}));

/** Start every test from an empty database, keeping the migration history. */
beforeEach(async () => {
  const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
  `;
  const names = tables.map((t) => `"${t.tablename}"`).join(", ");
  await prisma.$executeRawUnsafe(`TRUNCATE ${names} RESTART IDENTITY CASCADE`);
});

afterAll(async () => {
  await prisma.$disconnect();
});
