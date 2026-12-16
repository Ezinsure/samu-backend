import { z } from "zod";

export const monthSchema = z
  .string()
  .regex(/^\d{4}-\d{2}$/, "Month must be YYYY-MM");

const optionalText = (max: number) =>
  z
    .union([z.string().trim().max(max), z.literal("")])
    .optional();

const clientRowBase = z.object({
  fullName: z.string().trim().min(2).max(120).optional(),
  phone: optionalText(32),
  email: z
    .union([z.string().trim().email().max(320), z.literal("")])
    .optional(),
  nidNumber: optionalText(20),
  accountRef: optionalText(80),
  simNumber: optionalText(40),
  /** Ezinsure (and similar) geo fields — also stored on PartnerApplicant. */
  province: optionalText(80),
  district: optionalText(80),
  sector: optionalText(80),
  cell: optionalText(80),
  /** Logging variant (e.g. sim, router). */
  variantKey: z.string().trim().min(1).max(40).optional(),
  /** Extra fields for schema-driven variants. */
  data: z.record(z.string(), z.unknown()).optional(),
  gpsLat: z.number().min(-90).max(90).optional(),
  gpsLng: z.number().min(-180).max(180).optional(),
  gpsPhotoKey: z.string().trim().min(1).max(500).optional(),
  /**
   * Stock units consumed by this client row (Phase 4).
   * SIM = 1× sim_4g; HBB/OBB = router_* + sim_4g.
   */
  stockUnitIds: z.array(z.string().trim().min(1)).max(5).optional(),
  /**
   * Pre-system / walk-in devices not in SAMU stock — store serial on evidence
   * without binding or consuming a StockUnit.
   */
  manualSerial: z.boolean().optional(),
});

export const createPerformanceEntrySchema = z.object({
  metricKey: z.string().trim().min(2).max(80),
  month: monthSchema,
  notes: z.string().trim().max(2000).optional(),
  /** Preferred when the metric has variants. */
  variantKey: z.string().trim().min(1).max(40).optional(),
  clients: z.array(clientRowBase).max(50).optional(),
});

export type CreatePerformanceEntryInput = z.infer<
  typeof createPerformanceEntrySchema
>;

/** Per-metric required client fields for metrics without variants. */
export const CLIENT_FIELD_REQUIREMENTS: Record<
  string,
  Array<"phone" | "email" | "nidNumber" | "accountRef" | "simNumber">
> = {
  /** Account number optional → incomplete until filled; email optional. */
  bk_accounts: ["phone", "nidNumber"],
  ezinsure_agents_applied: ["phone", "email"],
  internet_subscriptions: ["phone", "simNumber"],
  internet_agents_applied: ["phone", "nidNumber"],
};

/** Metrics that collect province / district / sector (cell optional unless listed). */
export const CLIENT_GEO_REQUIREMENTS: Record<
  string,
  { depth: "sector" | "cell"; required: boolean }
> = {
  bk_accounts: { depth: "sector", required: true },
  ezinsure_agents_applied: { depth: "cell", required: true },
};

export const updateEvidenceClientSchema = z.object({
  accountRef: optionalText(80),
  email: z
    .union([z.string().trim().email().max(320), z.literal("")])
    .optional(),
  phone: optionalText(32),
  nidNumber: optionalText(20),
  province: optionalText(80),
  district: optionalText(80),
  sector: optionalText(80),
  cell: optionalText(80),
});

export type UpdateEvidenceClientInput = z.infer<
  typeof updateEvidenceClientSchema
>;

/** Attach client + stock serial to a legacy file-only smartphone entry. */
export const enrichLegacyEvidenceSchema = z.object({
  fullName: z.string().trim().min(2).max(200),
  phone: z.string().trim().min(8).max(32),
  stockUnitId: z.string().trim().min(1),
});

export type EnrichLegacyEvidenceInput = z.infer<
  typeof enrichLegacyEvidenceSchema
>;

export const adminEvidenceQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(5000).default(25),
  month: monthSchema.optional(),
  metricKey: z.string().trim().min(1).max(80).optional(),
  variantKey: z.string().trim().min(1).max(40).optional(),
  completionStatus: z.enum(["complete", "incomplete"]).optional(),
  coaUserId: z.string().trim().min(1).optional(),
  district: z.string().trim().min(1).max(80).optional(),
  search: z.string().trim().max(120).optional(),
});

export type AdminEvidenceQuery = z.infer<typeof adminEvidenceQuerySchema>;
