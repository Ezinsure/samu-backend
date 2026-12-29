import { z } from "zod";
import { monthSchema } from "../coa-performance/coa-performance.schemas.js";
import {
  assertValidWeek,
  monthFromIsoWeek,
  type BroadcastPeriodType,
} from "./broadcast-period.js";

export const AUDIENCE_PRESET_KEYS = [
  "active_coas",
  "coa_zero_performance",
  "coa_positive_performance",
  "coa_at_risk",
  "coa_below_percent",
  "coa_above_percent",
  "coa_percent_range",
  "active_tcs",
  "active_admins",
  "certified_agents",
  "all_active_users",
  "selected_users",
] as const;

/** Presets Irembo partners may use (server-enforced). */
export const IREMBO_AUDIENCE_PRESET_KEYS = [
  "active_admins",
  "certified_agents",
] as const;

/** Templates Irembo partners may use (server-enforced). */
export const IREMBO_TEMPLATE_KEYS = ["blank_custom"] as const;

export const audienceFilterSchema = z
  .object({
    preset: z.enum(AUDIENCE_PRESET_KEYS),
    /** Required when preset === selected_users */
    userIds: z.array(z.string().trim().min(1)).max(500).optional(),
    /** Required when preset === coa_below_percent (overall % strictly less than). Also the inclusive upper bound for coa_percent_range. */
    maxPercent: z.number().min(0).max(100).optional(),
    /** Required when preset === coa_above_percent (overall % strictly greater than). Also the inclusive lower bound for coa_percent_range. */
    minPercent: z.number().min(0).max(100).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.preset === "selected_users" && !(val.userIds && val.userIds.length)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Select at least one user for this audience",
        path: ["userIds"],
      });
    }
    if (val.preset === "coa_below_percent" && val.maxPercent == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Enter a maximum overall % (e.g. 5 for under 5%)",
        path: ["maxPercent"],
      });
    }
    if (val.preset === "coa_above_percent" && val.minPercent == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Enter a minimum overall % (e.g. 80 for above 80%)",
        path: ["minPercent"],
      });
    }
    if (val.preset === "coa_percent_range") {
      if (val.minPercent == null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Enter the lower overall % for this range (e.g. 5)",
          path: ["minPercent"],
        });
      }
      if (val.maxPercent == null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Enter the upper overall % for this range (e.g. 10)",
          path: ["maxPercent"],
        });
      }
      if (
        val.minPercent != null &&
        val.maxPercent != null &&
        val.minPercent > val.maxPercent
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "The lower % must be less than or equal to the upper %",
          path: ["minPercent"],
        });
      }
    }
  });

const weekSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-W\d{2}$/, "Use ISO week YYYY-Www");

const periodFieldsSchema = z
  .object({
    periodType: z.enum(["month", "week"]).default("month"),
    month: monthSchema.optional(),
    week: weekSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.periodType === "month" && !val.month) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Select a month",
        path: ["month"],
      });
    }
    if (val.periodType === "week") {
      if (!val.week) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Select a week",
          path: ["week"],
        });
        return;
      }
      try {
        assertValidWeek(val.week);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Invalid ISO week",
          path: ["week"],
        });
      }
    }
  })
  .transform((val) => {
    const periodType = val.periodType as BroadcastPeriodType;
    if (periodType === "week" && val.week) {
      return {
        periodType,
        week: val.week,
        month: monthFromIsoWeek(val.week),
      };
    }
    return {
      periodType: "month" as const,
      week: undefined as string | undefined,
      month: val.month!,
    };
  });

export const createBroadcastSchema = periodFieldsSchema.and(
  z.object({
    subject: z.string().trim().min(3).max(200),
    bodyTemplate: z.string().trim().min(10).max(20000),
    templateKey: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .default("monthly_coa_performance"),
    audienceFilter: audienceFilterSchema,
    /** Previously uploaded attachment ids to link to this campaign. */
    attachmentIds: z.array(z.string().trim().min(1)).max(5).optional(),
    /** Inline banner: none, built-in holiday image, or a custom upload. */
    headerImageMode: z.enum(["none", "holiday", "custom"]).default("none"),
    /** Required when headerImageMode = custom. Uploaded via /broadcasts/attachments. */
    headerImageId: z.string().trim().min(1).optional(),
    /** Sample user for validation only — ignored when sending. */
    previewUserId: z.string().trim().min(1).optional(),
    /** Copied on the first successful recipient email, then sent a campaign summary. */
    ccEmails: z.array(z.string().trim().email().max(200)).max(10).optional(),
    sendNow: z.boolean().default(true),
  }),
);

export const previewBroadcastSchema = periodFieldsSchema.and(
  z.object({
    subject: z.string().trim().min(3).max(200),
    bodyTemplate: z.string().trim().min(10).max(20000),
    audienceFilter: audienceFilterSchema.optional(),
    /** Which recipient to render the preview for. */
    previewUserId: z.string().trim().min(1).optional(),
    headerImageMode: z.enum(["none", "holiday", "custom"]).default("none"),
    headerImageId: z.string().trim().min(1).optional(),
  }),
);

export const resolveAudienceSchema = periodFieldsSchema.and(
  z.object({
    audienceFilter: audienceFilterSchema,
  }),
);

export const listBroadcastsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});

export const listDeliveriesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export type AudienceFilterInput = z.infer<typeof audienceFilterSchema>;
export type CreateBroadcastInput = z.infer<typeof createBroadcastSchema>;
export type PreviewBroadcastInput = z.infer<typeof previewBroadcastSchema>;
export type ResolveAudienceInput = z.infer<typeof resolveAudienceSchema>;
export type ListBroadcastsQuery = z.infer<typeof listBroadcastsQuerySchema>;
export type ListDeliveriesQuery = z.infer<typeof listDeliveriesQuerySchema>;
