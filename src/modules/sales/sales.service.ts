import type { Sale, SaleProductCategory, ServiceLine } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { prisma } from "../../lib/prisma.js";
import { isNationalReader } from "../../lib/tc-scope.js";
import type { AuthUser } from "../../types/express.js";
import {
  getVariant,
  normalizeClientForVariant,
  type NormalizedClientRow,
} from "../coa-metrics/coa-metric-variants.service.js";
import { bindSerialFromHolderBalance } from "../stock/stock-balance.service.js";
import { consumeUnits, restoreUnitsForRef } from "../stock/stock-sales.service.js";
import {
  saleMetricForCategory,
  type SaleInput,
  type SaleListQuery,
} from "./sales.schemas.js";

export type PublicSale = {
  id: string;
  tcUserId: string;
  serviceLine: ServiceLine;
  productCategory: SaleProductCategory;
  productName: string;
  quantity: number;
  amountRwf: number;
  customerName: string;
  customerPhone: string;
  leadId?: string;
  onboardingId?: string;
  depositRwf?: number;
  installmentMonths?: number;
  geo: { province: string; district: string; sector: string };
  soldAt: string;
  notes?: string;
  tcName?: string;
  simStockUnitId?: string;
  routerStockUnitId?: string;
  variantKey?: string;
  evidenceData?: Record<string, unknown>;
  performanceEntryId?: string;
  evidenceClientId?: string;
  customerReturnedAt?: string;
  customerReturnReason?: string;
};

function canWriteCoap(role: AuthUser["role"]): boolean {
  return (
    role === "ADMIN" ||
    role === "OPERATIONS_MANAGER" ||
    role === "TERRITORY_COORDINATOR"
  );
}

function monthFromSoldAt(soldAt: Date): string {
  const y = soldAt.getUTCFullYear();
  const m = String(soldAt.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function toPublic(row: Sale, tcName?: string): PublicSale {
  const evidenceData =
    row.evidenceData &&
    typeof row.evidenceData === "object" &&
    !Array.isArray(row.evidenceData)
      ? (row.evidenceData as Record<string, unknown>)
      : undefined;
  return {
    id: row.id,
    tcUserId: row.tcUserId,
    serviceLine: row.serviceLine,
    productCategory: row.productCategory,
    productName: row.productName,
    quantity: row.quantity,
    amountRwf: row.amountRwf,
    customerName: row.customerName,
    customerPhone: row.customerPhone,
    leadId: row.leadId ?? undefined,
    onboardingId: row.onboardingId ?? undefined,
    depositRwf: row.depositRwf ?? undefined,
    installmentMonths: row.installmentMonths ?? undefined,
    geo: {
      province: row.geoProvince,
      district: row.geoDistrict,
      sector: row.geoSector,
    },
    soldAt: row.soldAt.toISOString(),
    notes: row.notes ?? undefined,
    tcName,
    simStockUnitId: row.simStockUnitId ?? undefined,
    routerStockUnitId: row.routerStockUnitId ?? undefined,
    variantKey: row.variantKey ?? undefined,
    evidenceData,
    performanceEntryId: row.performanceEntryId ?? undefined,
    evidenceClientId: row.evidenceClientId ?? undefined,
    customerReturnedAt: row.customerReturnedAt?.toISOString(),
    customerReturnReason: row.customerReturnReason ?? undefined,
  };
}

function assertCanView(tcUserId: string, viewer: AuthUser): void {
  if (isNationalReader(viewer.role) || viewer.role === "ADMIN") return;
  if (viewer.role === "TERRITORY_COORDINATOR" && tcUserId === viewer.id) {
    return;
  }
  throw errors.forbidden();
}

async function assertActiveTc(tcUserId: string): Promise<void> {
  const tc = await prisma.user.findFirst({
    where: {
      id: tcUserId,
      role: "TERRITORY_COORDINATOR",
      status: "active",
    },
  });
  if (!tc) {
    throw errors.badRequest("Selected user is not an active territory coordinator");
  }
}

async function resolveTcUserId(
  input: SaleInput,
  viewer: AuthUser,
): Promise<string> {
  if (viewer.role === "TERRITORY_COORDINATOR") {
    return viewer.id;
  }
  const tcUserId = input.tcUserId;
  if (!tcUserId) {
    throw errors.badRequest("tcUserId is required");
  }
  await assertActiveTc(tcUserId);
  return tcUserId;
}

async function assertOptionalRefs(
  leadId: string | undefined,
  onboardingId: string | undefined,
): Promise<void> {
  if (leadId) {
    const lead = await prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead) throw errors.badRequest("leadId does not exist");
  }
  if (onboardingId) {
    const caseRow = await prisma.onboardingCase.findUnique({
      where: { id: onboardingId },
    });
    if (!caseRow) throw errors.badRequest("onboardingId does not exist");
  }
}

async function normalizeSaleEvidence(
  input: SaleInput,
): Promise<{
  metricKey: string;
  variantKey: string;
  client: NormalizedClientRow;
} | null> {
  const mapping = saleMetricForCategory(input.productCategory);
  if (!mapping) return null;

  const variantKey = input.variantKey?.trim() ?? "";
  if (!mapping.allowedVariants.includes(variantKey)) {
    throw errors.badRequest(
      `variantKey must be one of: ${mapping.allowedVariants.join(", ")}`,
    );
  }
  if (!input.evidence) {
    throw errors.badRequest("Client evidence fields are required for this product");
  }

  const variant = await getVariant(mapping.metricKey, variantKey);
  const client = normalizeClientForVariant(
    {
      ...input.evidence,
      // Prefer explicit commercial customer fields when mapsTo is missing.
      fullName: input.evidence.fullName ?? input.customerName,
      phone: input.evidence.phone ?? input.customerPhone,
      variantKey,
    },
    variant.fieldSchema,
    variant.key,
    0,
  );

  if (mapping.metricKey === "internet_subscriptions") {
    if (variantKey === "sim") {
      if (!client.stockUnitIds.length && !client.simNumber?.trim()) {
        throw errors.badRequest("Enter the SIM serial sold to this customer");
      }
    } else if (!client.stockUnitIds.length) {
      const routerSerial =
        typeof client.data?.routerSerial === "string"
          ? client.data.routerSerial.trim()
          : "";
      if (client.manualSerial) {
        if (routerSerial.length < 3) {
          throw errors.badRequest("Enter the router serial manually");
        }
        if (!client.simNumber?.trim()) {
          throw errors.badRequest(
            "Enter the 4G SIM serial given with this router",
          );
        }
      } else {
        throw errors.badRequest("Pick the router serial from your stock");
      }
    }
  }

  if (mapping.metricKey === "smartphone_installments") {
    if (!client.stockUnitIds.length) {
      throw errors.badRequest("Pick the smartphone serial from your stock");
    }
  }

  return { metricKey: mapping.metricKey, variantKey, client };
}

/**
 * Paginated sales — TC-scoped; national readers see all.
 */
export async function listSales(
  query: SaleListQuery,
  viewer: AuthUser,
): Promise<{
  data: PublicSale[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
}> {
  const where: Prisma.SaleWhereInput = {};

  if (viewer.role === "TERRITORY_COORDINATOR") {
    where.tcUserId = viewer.id;
  } else if (!isNationalReader(viewer.role) && viewer.role !== "ADMIN") {
    return {
      data: [],
      meta: { page: query.page, pageSize: query.pageSize, total: 0, totalPages: 0 },
    };
  }

  if (query.serviceLine) where.serviceLine = query.serviceLine;
  if (query.tcUserId) where.tcUserId = query.tcUserId;
  if (query.search) {
    where.OR = [
      { customerName: { contains: query.search, mode: "insensitive" } },
      { productName: { contains: query.search, mode: "insensitive" } },
      { geoDistrict: { contains: query.search, mode: "insensitive" } },
    ];
  }

  const total = await prisma.sale.count({ where });
  const rows = await prisma.sale.findMany({
    where,
    include: { tcUser: { select: { name: true } } },
    orderBy: { soldAt: "desc" },
    skip: (query.page - 1) * query.pageSize,
    take: query.pageSize,
  });

  return {
    data: rows.map((row) => toPublic(row, row.tcUser.name)),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}

/** Single sale by id (scoped). */
export async function getSaleById(
  id: string,
  viewer: AuthUser,
): Promise<PublicSale> {
  const row = await prisma.sale.findUnique({
    where: { id },
    include: { tcUser: { select: { name: true } } },
  });
  if (!row) {
    throw errors.notFound("Sale not found");
  }
  assertCanView(row.tcUserId, viewer);
  return toPublic(row, row.tcUser.name);
}

/** Create sale (Admin / Ops / TC). */
export async function createSale(
  input: SaleInput,
  viewer: AuthUser,
): Promise<PublicSale> {
  if (!canWriteCoap(viewer.role)) {
    throw errors.forbidden("Not allowed to create sales");
  }

  const tcUserId = await resolveTcUserId(input, viewer);
  await assertOptionalRefs(input.leadId, input.onboardingId);

  const evidenceNorm = await normalizeSaleEvidence(input);
  const soldAt = new Date(input.soldAt);
  const month = monthFromSoldAt(soldAt);

  // Legacy internet path without schema evidence (should not happen after FE update).
  if (
    !evidenceNorm &&
    input.productCategory === "internet_4g" &&
    !input.simStockUnitId &&
    !input.simSerial?.trim()
  ) {
    throw errors.badRequest("Enter the 4G SIM serial sold to this customer");
  }

  const id = `sale-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const row = await prisma.$transaction(async (tx) => {
    let simStockUnitId = input.simStockUnitId ?? null;
    let routerStockUnitId = input.routerStockUnitId ?? null;
    let smartphoneStockUnitId: string | null = null;
    const consumedUnitIds: string[] = [];

    const client = evidenceNorm?.client;
    const variantKey = evidenceNorm?.variantKey;
    const metricKey = evidenceNorm?.metricKey;

    if (client && variantKey && metricKey === "internet_subscriptions") {
      const stockUnitIds = [...client.stockUnitIds];
      let simSerial = client.simNumber?.trim() || input.simSerial?.trim() || "";

      const pickedUnits =
        stockUnitIds.length > 0
          ? await tx.stockUnit.findMany({
              where: { id: { in: stockUnitIds } },
              include: { type: true },
            })
          : [];
      const alreadyHasSim = pickedUnits.some((u) => u.type.key === "sim_4g");
      const routerFromPick = pickedUnits.find(
        (u) => u.type.key === "router" || u.type.key.startsWith("router_"),
      );
      if (routerFromPick) routerStockUnitId = routerFromPick.id;

      if (simSerial && !alreadyHasSim) {
        const simType = await tx.stockItemType.findUnique({
          where: { key: "sim_4g" },
        });
        if (!simType) throw errors.badRequest("4G SIM type is not configured");
        if (simType.trackingMode === "quantity") {
          const bound = await bindSerialFromHolderBalance(tx, {
            type: simType,
            holderUserId: tcUserId,
            serial: simSerial,
            actor: viewer,
            refType: "sale",
            refId: id,
            note: `Sale ${input.productName.trim()}`,
          });
          stockUnitIds.push(bound.id);
          simStockUnitId = bound.id;
          simSerial = bound.serial;
        }
      } else if (alreadyHasSim) {
        const sim = pickedUnits.find((u) => u.type.key === "sim_4g");
        if (sim) simStockUnitId = sim.id;
      }

      for (const uid of stockUnitIds) {
        if (!consumedUnitIds.includes(uid)) consumedUnitIds.push(uid);
      }

      // Sync normalized client stock + serials for evidence row.
      client.stockUnitIds = stockUnitIds;
      client.simNumber = simSerial || client.simNumber;
      if (routerFromPick && client.data) {
        client.data = {
          ...client.data,
          routerSerial: routerFromPick.serial,
        };
      }
    } else if (client && metricKey === "smartphone_installments") {
      const stockUnitIds = [...client.stockUnitIds];
      const units = await tx.stockUnit.findMany({
        where: { id: { in: stockUnitIds } },
        include: { type: true },
      });
      if (units.length !== 1 || units[0]?.type.key !== "smartphone") {
        throw errors.badRequest(
          "Pick exactly one smartphone from your on-hand stock",
        );
      }
      smartphoneStockUnitId = units[0]!.id;
      consumedUnitIds.push(smartphoneStockUnitId);
      const phone = units[0]!;
      const attrs =
        phone.attributes &&
        typeof phone.attributes === "object" &&
        !Array.isArray(phone.attributes)
          ? (phone.attributes as Record<string, unknown>)
          : {};
      client.data = {
        ...((client.data as Record<string, unknown> | null) ?? {}),
        smartphoneSerial: phone.serial,
        brand: typeof attrs.brand === "string" ? attrs.brand : undefined,
        model: typeof attrs.model === "string" ? attrs.model : undefined,
      };
    } else {
      // Legacy internet sale without full evidence schema.
      if (input.simSerial?.trim() && !simStockUnitId) {
        const simType = await tx.stockItemType.findUnique({
          where: { key: "sim_4g" },
        });
        if (!simType) throw errors.badRequest("4G SIM type is not configured");
        const unit = await bindSerialFromHolderBalance(tx, {
          type: simType,
          holderUserId: tcUserId,
          serial: input.simSerial,
          actor: viewer,
          refType: "sale",
          refId: id,
          note: `Sale ${input.productName.trim()}`,
        });
        simStockUnitId = unit.id;
      }

      const unitIds = [
        simStockUnitId && !input.simSerial?.trim() ? simStockUnitId : null,
        input.routerStockUnitId,
      ].filter((uid): uid is string => Boolean(uid));
      for (const uid of unitIds) consumedUnitIds.push(uid);
      if (simStockUnitId && input.simSerial?.trim()) {
        // Bound serial unit already sold via bindSerialFromHolderBalance path —
        // still include for consume if status not sold yet.
        if (!consumedUnitIds.includes(simStockUnitId)) {
          consumedUnitIds.push(simStockUnitId);
        }
      }
    }

    let performanceEntryId: string | null = null;
    let evidenceClientId: string | null = null;
    let evidenceSnapshot: Prisma.InputJsonValue | undefined;

    if (client && variantKey && metricKey) {
      const metric = await tx.coaMetric.findUnique({
        where: { key: metricKey },
        select: { id: true, label: true, enabled: true },
      });
      if (!metric || !metric.enabled) {
        throw errors.badRequest("Matching COA metric is unavailable");
      }

      const entry = await tx.coaPerformanceEntry.create({
        data: {
          metricId: metric.id,
          coaUserId: tcUserId,
          month,
          notes:
            input.notes?.trim() ||
            `Recorded from sale ${id}`,
        },
      });
      performanceEntryId = entry.id;

      const evidenceRow = await tx.coaEvidenceClient.create({
        data: {
          entryId: entry.id,
          fullName: client.fullName,
          phone: client.phone,
          email: client.email,
          nidNumber: client.nidNumber,
          accountRef: client.accountRef,
          simNumber: client.simNumber,
          variantKey: client.variantKey,
          data: (client.data ?? undefined) as Prisma.InputJsonValue | undefined,
          gpsLat: client.gpsLat,
          gpsLng: client.gpsLng,
          gpsPhotoKey: client.gpsPhotoKey,
          stockUnitIds: client.stockUnitIds,
          completionStatus: "complete",
        },
      });
      evidenceClientId = evidenceRow.id;
      evidenceSnapshot = {
        fullName: client.fullName,
        phone: client.phone,
        email: client.email,
        nidNumber: client.nidNumber,
        accountRef: client.accountRef,
        simNumber: client.simNumber,
        variantKey: client.variantKey,
        data: client.data,
        gpsLat: client.gpsLat,
        gpsLng: client.gpsLng,
        gpsPhotoKey: client.gpsPhotoKey,
        stockUnitIds: client.stockUnitIds,
        manualSerial: client.manualSerial ?? false,
        metricKey,
      } as Prisma.InputJsonValue;
    }

    const created = await tx.sale.create({
      data: {
        id,
        tcUserId,
        serviceLine: input.serviceLine,
        productCategory: input.productCategory,
        productName: input.productName.trim(),
        quantity: input.quantity,
        amountRwf: input.amountRwf,
        customerName: input.customerName.trim(),
        customerPhone: input.customerPhone.trim(),
        leadId: input.leadId ?? null,
        onboardingId: input.onboardingId ?? null,
        depositRwf: input.depositRwf ?? null,
        installmentMonths: input.installmentMonths ?? null,
        geoProvince: input.geo.province,
        geoDistrict: input.geo.district,
        geoSector: input.geo.sector,
        soldAt,
        notes: input.notes?.trim() || null,
        simStockUnitId,
        routerStockUnitId: routerStockUnitId ?? null,
        variantKey: variantKey ?? null,
        evidenceData: evidenceSnapshot,
        performanceEntryId,
        evidenceClientId,
      },
      include: { tcUser: { select: { name: true } } },
    });

    const uniqueConsume = [...new Set(consumedUnitIds)].filter(Boolean);
    if (uniqueConsume.length > 0) {
      const units = await tx.stockUnit.findMany({
        where: { id: { in: uniqueConsume } },
        select: { id: true, status: true },
      });
      const toConsume = units
        .filter((u) => u.status !== "sold")
        .map((u) => u.id);
      if (toConsume.length > 0) {
        await consumeUnits(tx, {
          unitIds: toConsume,
          actor: viewer,
          refType: "sale",
          refId: created.id,
          requiredHolderId: tcUserId,
          allowedTypeKeys: [
            "sim_4g",
            "router",
            "router_hbb",
            "router_obb",
            "smartphone",
          ],
          note: `Sale ${created.productName}`,
        });
      }
    }

    // Keep smartphone id on evidence only (Sale model has no smartphone column).
    void smartphoneStockUnitId;

    return created;
  });

  logger.info(
    {
      saleId: row.id,
      amountRwf: row.amountRwf,
      actorUserId: viewer.id,
      performanceEntryId: row.performanceEntryId,
    },
    "Sale created",
  );

  return toPublic(row, row.tcUser.name);
}

/** Update sale (Admin / Ops / owning TC). */
export async function updateSale(
  id: string,
  input: SaleInput,
  viewer: AuthUser,
): Promise<PublicSale> {
  if (!canWriteCoap(viewer.role)) {
    throw errors.forbidden("Not allowed to update sales");
  }

  const existing = await prisma.sale.findUnique({ where: { id } });
  if (!existing) {
    throw errors.notFound("Sale not found");
  }

  if (
    viewer.role === "TERRITORY_COORDINATOR" &&
    existing.tcUserId !== viewer.id
  ) {
    throw errors.forbidden("Sale not in your territory");
  }

  let tcUserId = existing.tcUserId;
  if (
    (viewer.role === "ADMIN" || viewer.role === "OPERATIONS_MANAGER") &&
    input.tcUserId &&
    input.tcUserId !== existing.tcUserId
  ) {
    await assertActiveTc(input.tcUserId);
    tcUserId = input.tcUserId;
  }

  await assertOptionalRefs(input.leadId, input.onboardingId);

  // Evidence-linked sales keep their performance row; commercial fields update only.
  if (existing.performanceEntryId) {
    const row = await prisma.sale.update({
      where: { id },
      data: {
        tcUserId,
        serviceLine: input.serviceLine,
        productCategory: input.productCategory,
        productName: input.productName.trim(),
        quantity: input.quantity,
        amountRwf: input.amountRwf,
        customerName: input.customerName.trim(),
        customerPhone: input.customerPhone.trim(),
        leadId: input.leadId ?? null,
        onboardingId: input.onboardingId ?? null,
        depositRwf: input.depositRwf ?? null,
        installmentMonths: input.installmentMonths ?? null,
        geoProvince: input.geo.province,
        geoDistrict: input.geo.district,
        geoSector: input.geo.sector,
        soldAt: new Date(input.soldAt),
        notes: input.notes?.trim() || null,
      },
      include: { tcUser: { select: { name: true } } },
    });
    logger.info({ saleId: id, actorUserId: viewer.id }, "Sale updated");
    return toPublic(row, row.tcUser.name);
  }

  if (input.productCategory === "internet_4g" && !input.simStockUnitId) {
    throw errors.badRequest(
      "Select a 4G SIM from your stock for internet sales",
    );
  }

  const nextUnitIds = [
    input.simStockUnitId,
    input.routerStockUnitId,
  ].filter((uid): uid is string => Boolean(uid));

  const row = await prisma.$transaction(async (tx) => {
    await restoreUnitsForRef(tx, {
      refType: "sale",
      refId: id,
      actor: viewer,
      note: "Stock restored before sale update",
    });

    const updated = await tx.sale.update({
      where: { id },
      data: {
        tcUserId,
        serviceLine: input.serviceLine,
        productCategory: input.productCategory,
        productName: input.productName.trim(),
        quantity: input.quantity,
        amountRwf: input.amountRwf,
        customerName: input.customerName.trim(),
        customerPhone: input.customerPhone.trim(),
        leadId: input.leadId ?? null,
        onboardingId: input.onboardingId ?? null,
        depositRwf: input.depositRwf ?? null,
        installmentMonths: input.installmentMonths ?? null,
        geoProvince: input.geo.province,
        geoDistrict: input.geo.district,
        geoSector: input.geo.sector,
        soldAt: new Date(input.soldAt),
        notes: input.notes?.trim() || null,
        simStockUnitId: input.simStockUnitId ?? null,
        routerStockUnitId: input.routerStockUnitId ?? null,
        customerReturnedAt: null,
        customerReturnReason: null,
      },
      include: { tcUser: { select: { name: true } } },
    });

    if (nextUnitIds.length > 0) {
      await consumeUnits(tx, {
        unitIds: nextUnitIds,
        actor: viewer,
        refType: "sale",
        refId: updated.id,
        requiredHolderId: tcUserId,
        allowedTypeKeys: ["sim_4g", "router", "router_hbb", "router_obb"],
        note: `Sale ${updated.productName}`,
      });
    }

    return updated;
  });

  logger.info({ saleId: id, actorUserId: viewer.id }, "Sale updated");
  return toPublic(row, row.tcUser.name);
}
