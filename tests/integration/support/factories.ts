import type {
  Prisma,
  StockItemType,
  StockUnitStatus,
  UserRole,
} from "@prisma/client";
import { prisma } from "../../../src/lib/prisma.js";
import { consumeUnits } from "../../../src/modules/stock/stock-sales.service.js";
import type { AuthUser } from "../../../src/types/express.js";

/** Small builders so each test states only the details it cares about. */

let sequence = 0;
const next = () => ++sequence;

export async function createUser(
  role: UserRole = "TERRITORY_COORDINATOR",
): Promise<AuthUser> {
  const n = next();
  return prisma.user.create({
    data: {
      email: `user${n}@example.test`,
      name: `User ${n}`,
      passwordHash: "not-a-real-hash",
      role,
      status: "active",
    },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      status: true,
      phone: true,
      avatarInitials: true,
      agentId: true,
      lastLoginAt: true,
    },
  });
}

export async function createRouterType(key = "router"): Promise<StockItemType> {
  return prisma.stockItemType.create({ data: { key, label: `Type ${key}` } });
}

/** SIM cards in a holder's hands; they get a serial only when issued. */
export async function createSimStock(holder: AuthUser, quantity: number) {
  const type = await prisma.stockItemType.create({
    data: { key: "sim_4g", label: "4G SIM", trackingMode: "quantity" },
  });
  await prisma.stockBalance.create({
    data: {
      typeId: type.id,
      holderUserId: holder.id,
      scopeKey: holder.id,
      quantity,
    },
  });
  return type;
}

export async function createUnit(input: {
  type: StockItemType;
  holder?: AuthUser;
  serial?: string;
  status?: StockUnitStatus;
}) {
  return prisma.stockUnit.create({
    data: {
      typeId: input.type.id,
      serial: input.serial ?? `SN${String(next()).padStart(6, "0")}`,
      status: input.status ?? (input.holder ? "with_holder" : "in_warehouse"),
      holderUserId: input.holder?.id ?? null,
    },
  });
}

/** A router sold through the real sale path, so its ledger is realistic. */
export async function createSoldRouter(input: {
  type: StockItemType;
  seller: AuthUser;
  serial?: string;
}) {
  const unit = await createUnit({
    type: input.type,
    holder: input.seller,
    serial: input.serial,
  });
  const sale = await prisma.sale.create({
    data: {
      id: `sale_${next()}`,
      tcUserId: input.seller.id,
      serviceLine: "internet",
      productCategory: "internet_4g",
      productName: "4G router",
      amountRwf: 50_000,
      customerName: "Test Client",
      customerPhone: "0780000000",
      geoProvince: "Kigali",
      geoDistrict: "Gasabo",
      geoSector: "Remera",
      soldAt: new Date(),
      routerStockUnitId: unit.id,
    },
  });
  await prisma.$transaction((tx) =>
    consumeUnits(tx, {
      unitIds: [unit.id],
      actor: input.seller,
      refType: "sale",
      refId: sale.id,
    }),
  );
  return { unit, sale };
}

/** A client row as created when a COA logs an internet activation. */
export async function createCoaClient(
  coa: AuthUser,
  extra: Pick<Prisma.CoaEvidenceClientUncheckedCreateInput, "data"> = {},
) {
  const n = next();
  const metric = await prisma.coaMetric.create({
    data: {
      key: `metric_${n}`,
      label: `Metric ${n}`,
      monthlyTarget: 10,
      evidenceType: "client_rows",
    },
  });
  const entry = await prisma.coaPerformanceEntry.create({
    data: { metricId: metric.id, coaUserId: coa.id, month: "2026-12" },
  });
  return prisma.coaEvidenceClient.create({
    data: {
      entryId: entry.id,
      fullName: `COA Client ${n}`,
      phone: "0781111111",
      ...extra,
    },
  });
}

export function findUnit(id: string) {
  return prisma.stockUnit.findUniqueOrThrow({ where: { id } });
}
