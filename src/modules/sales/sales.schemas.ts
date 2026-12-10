import { z } from "zod";
import { leadGeoSchema, serviceLineSchema } from "../leads/leads.schemas.js";

export const saleProductCategorySchema = z.enum([
  "internet_4g",
  "internet_starlink",
  "smartphone",
  "induction_cooker",
  "insurance_policy",
  "other",
]);

const optionalText = (max: number) =>
  z.union([z.string().trim().max(max), z.literal("")]).optional();

/** Client evidence payload aligned with COA performance client rows. */
export const saleEvidenceClientSchema = z.object({
  fullName: z.string().trim().min(2).max(120).optional(),
  phone: optionalText(32),
  email: z
    .union([z.string().trim().email().max(320), z.literal("")])
    .optional(),
  nidNumber: optionalText(20),
  accountRef: optionalText(80),
  simNumber: optionalText(40),
  variantKey: z.string().trim().min(1).max(40).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  gpsLat: z.number().min(-90).max(90).optional(),
  gpsLng: z.number().min(-180).max(180).optional(),
  gpsPhotoKey: z.string().trim().min(1).max(500).optional(),
  stockUnitIds: z.array(z.string().trim().min(1)).max(5).optional(),
  manualSerial: z.boolean().optional(),
});

export const saleInputSchema = z
  .object({
    serviceLine: serviceLineSchema,
    productCategory: saleProductCategorySchema,
    productName: z.string().trim().min(2).max(200),
    quantity: z.number().int().min(1).max(10_000),
    amountRwf: z.number().int().min(0),
    customerName: z.string().trim().min(2).max(160),
    customerPhone: z.string().trim().min(7).max(32),
    geo: leadGeoSchema,
    soldAt: z
      .string()
      .min(10)
      .refine(
        (v) => !Number.isNaN(Date.parse(v)),
        "soldAt must be a valid ISO date",
      ),
    leadId: z.string().min(1).optional(),
    onboardingId: z.string().min(1).optional(),
    depositRwf: z.number().int().min(0).optional(),
    installmentMonths: z.number().int().min(1).max(120).optional(),
    notes: z.string().trim().max(2000).optional(),
    /** Required for Admin/Ops create; ignored for TC (forced to self). */
    tcUserId: z.string().min(1).optional(),
    /** Legacy: pick an existing serialized SIM unit. */
    simStockUnitId: z.string().trim().min(1).optional(),
    /** Preferred for quantity-tracked SIMs: enter serial at sale. */
    simSerial: z.string().trim().min(3).max(80).optional(),
    routerStockUnitId: z.string().trim().min(1).optional(),
    /** Required for internet_4g / smartphone — maps to COA metric variant. */
    variantKey: z.string().trim().min(1).max(40).optional(),
    /** Schema-driven evidence fields (same shape as performance client row). */
    evidence: saleEvidenceClientSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const needsEvidence =
      value.productCategory === "internet_4g" ||
      value.productCategory === "smartphone";
    if (!needsEvidence) return;

    if (!value.variantKey?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["variantKey"],
        message: "Choose a logging option for this product",
      });
    }
    if (!value.evidence) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["evidence"],
        message: "Client evidence fields are required for this product",
      });
    }
  });

export const saleListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(200).optional(),
  serviceLine: serviceLineSchema.optional(),
  tcUserId: z.string().min(1).optional(),
});

export const saleIdParamSchema = z.object({
  id: z.string().min(1),
});

export type SaleInput = z.infer<typeof saleInputSchema>;
export type SaleEvidenceClient = z.infer<typeof saleEvidenceClientSchema>;
export type SaleListQuery = z.infer<typeof saleListQuerySchema>;

/** Categories that also write COA performance evidence. */
export function saleMetricForCategory(
  productCategory: SaleInput["productCategory"],
): { metricKey: string; allowedVariants: string[] } | null {
  if (productCategory === "internet_4g") {
    return {
      metricKey: "internet_subscriptions",
      allowedVariants: ["sim", "router"],
    };
  }
  if (productCategory === "smartphone") {
    return {
      metricKey: "smartphone_installments",
      allowedVariants: ["instalment"],
    };
  }
  return null;
}
