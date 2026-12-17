import { z } from "zod";
import { serviceLineSchema } from "../../lib/service-lines.js";

export const VISIT_PURPOSES = [
  "Agent Visit",
  "Ezinsure Support",
  "Performance Review",
  "Problem Solving",
  "COAP Education",
  "COAP Onboarding Support",
  "COAP Sales Follow-up",
  "Community Feedback",
] as const;

export const visitPurposeSchema = z.enum(VISIT_PURPOSES);

/** Default purpose after the capture form dropped the purpose field. */
export const DEFAULT_VISIT_PURPOSE = "Agent Visit" as const;

/** Interim branding checklist (jacket / badge / tariff) when no published visit form. */
export const visitBrandingChecklistSchema = z.object({
  jacket: z.boolean(),
  badge: z.boolean(),
  tariff: z.boolean(),
});

/** Answers against a published FormTemplateVersion (Irembo visit forms). */
export const visitFormChecklistSchema = z.object({
  kind: z.literal("form"),
  templateVersionId: z.string().min(1),
  answers: z.record(
    z.string(),
    z.union([
      z.string(),
      z.array(z.string()),
      z.boolean(),
      z.number(),
      z.null(),
    ]),
  ),
  /** Optional questionId → label for visit detail display. */
  labels: z.record(z.string(), z.string().max(500)).optional(),
});

export const visitChecklistSchema = z.union([
  visitFormChecklistSchema,
  visitBrandingChecklistSchema,
]);

export const visitValidationSchema = z.enum(["accepted", "flagged", "rejected"]);

export const confirmationStatusSchema = z.enum([
  "pending",
  "confirmed",
  "disputed",
  "expired",
  "delivery_failed",
]);

export const visitPhotoRefSchema = z.object({
  storageKey: z.string().min(1).max(512),
  fileName: z.string().trim().min(1).max(200),
  contentType: z.string().trim().min(3).max(120),
  sizeBytes: z.coerce.number().int().positive().max(15_000_000),
});

export const visitCreateSchema = z.object({
  agentId: z.string().min(1),
  /** Omitted on new capture UI — defaults to Agent Visit. */
  purpose: visitPurposeSchema.optional().default(DEFAULT_VISIT_PURPOSE),
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime(),
  location: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    // Browser GPS often reports huge accuracy (indoors / coarse location).
    // Cap after parse so a noisy reading never blocks visit submit.
    accuracyMeters: z
      .number()
      .positive()
      .max(1_000_000)
      .optional()
      .transform((value) =>
        value === undefined ? undefined : Math.min(Math.round(value), 100_000),
      ),
  }),
  activities: z.string().trim().min(1).max(4000),
  outcome: z.string().trim().min(1).max(4000),
  challenges: z.string().trim().max(2000).optional(),
  supportNeeded: z.string().trim().max(2000).optional(),
  checklist: visitChecklistSchema,
  photos: z.array(visitPhotoRefSchema).min(1).max(10),
  deviceInfo: z.string().trim().max(500).optional(),
  /** Single primary service line preferred; array kept for compatibility. */
  serviceLines: z.array(serviceLineSchema).min(1).max(6).optional(),
});

export const visitListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(200).optional(),
  tcUserId: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  validation: visitValidationSchema.optional(),
  confirmation: confirmationStatusSchema.optional(),
  purpose: visitPurposeSchema.optional(),
});

export const visitIdParamSchema = z.object({
  id: z.string().min(1),
});

export const visitPatchSchema = z.object({
  confirmationStatus: confirmationStatusSchema.optional(),
  validation: visitValidationSchema.optional(),
  flaggedReason: z.string().trim().max(500).optional(),
  challenges: z.string().trim().max(2000).optional(),
  supportNeeded: z.string().trim().max(2000).optional(),
});

/** Agent portal or signed email link: confirm or dispute a pending visit. */
export const visitAgentConfirmSchema = z.object({
  decision: z.enum(["confirmed", "disputed"]),
  /** Optional note — especially useful when disputing. */
  note: z.string().trim().max(1000).optional(),
});

export const visitConfirmTokenParamSchema = z.object({
  token: z.string().min(20).max(2000),
});

export type VisitCreateInput = z.infer<typeof visitCreateSchema>;
export type VisitListQuery = z.infer<typeof visitListQuerySchema>;
export type VisitPatchInput = z.infer<typeof visitPatchSchema>;
export type VisitAgentConfirmInput = z.infer<typeof visitAgentConfirmSchema>;
