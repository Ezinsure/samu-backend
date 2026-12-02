import { z } from "zod";
import { monthSchema } from "../coa-performance/coa-performance.schemas.js";

export const createBroadcastSchema = z.object({
  month: monthSchema,
  subject: z
    .string()
    .trim()
    .min(5)
    .max(160)
    .optional(),
  templateKey: z
    .literal("coa_collective_performance")
    .default("coa_collective_performance"),
  audienceFilter: z
    .object({
      roles: z
        .array(z.literal("COMMUNITY_OPPORTUNITY_ASSOCIATE"))
        .default(["COMMUNITY_OPPORTUNITY_ASSOCIATE"]),
      status: z.literal("active").default("active"),
      district: z.string().trim().min(1).max(80).optional(),
    })
    .default({
      roles: ["COMMUNITY_OPPORTUNITY_ASSOCIATE"],
      status: "active",
    }),
  /** When true, enqueue then process outbox immediately in the background. */
  sendNow: z.boolean().default(true),
});

export const previewBroadcastSchema = z.object({
  month: monthSchema,
  coaUserId: z.string().trim().min(1).optional(),
  subject: z.string().trim().min(5).max(160).optional(),
});

export const listBroadcastsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});

export type CreateBroadcastInput = z.infer<typeof createBroadcastSchema>;
export type PreviewBroadcastInput = z.infer<typeof previewBroadcastSchema>;
export type ListBroadcastsQuery = z.infer<typeof listBroadcastsQuerySchema>;
