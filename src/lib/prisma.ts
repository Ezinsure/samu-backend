import { PrismaClient } from "@prisma/client";

/**
 * Single Prisma client instance for the process.
 * Cached on globalThis so tsx hot-reload does not open extra pools.
 *
 * Transactions on Neon: prefer `prisma.$transaction([op1, op2, …])`. Use the
 * interactive form `prisma.$transaction(async (tx) => { … })` when a write
 * depends on an earlier one, such as stock changes that must not race. Keep it
 * short: read and validate before opening it, never call another service
 * (mail, HTTP) inside it, and set a timeout if it makes several round trips.
 * One that runs too long fails with P2028 and is rolled back.
 */
const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
