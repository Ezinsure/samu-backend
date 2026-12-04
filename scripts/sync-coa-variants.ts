/**
 * One-off: upsert COA metric variant field schemas from the code catalog.
 * Usage: npx tsx scripts/sync-coa-variants.ts
 */
import "dotenv/config";
import { ensureCoaMetricVariants } from "../src/modules/coa-metrics/coa-metric-variants.service.js";
import { prisma } from "../src/lib/prisma.js";

async function main() {
  const n = await ensureCoaMetricVariants();
  console.log(`Upserted ${n} variants`);

  const sim = await prisma.coaMetricVariant.findFirst({
    where: { key: "sim" },
    select: { label: true, fieldSchema: true },
  });
  console.log("SIM variant fields:");
  console.log(JSON.stringify(sim?.fieldSchema, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
