import { z } from "zod";

const geoTargetSchema = z.object({
  province: z.string().trim().min(1).max(100),
  district: z.string().trim().min(1).max(100),
  sector: z.string().trim().min(1).max(100),
  cell: z.string().trim().min(1).max(100),
  village: z.string().trim().max(100).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

export const createLocationMoveSchema = z.object({
  /** Optional when AGENT requests for self; required for TC/Admin on behalf. */
  agentId: z.string().min(1).optional(),
  reason: z.string().trim().max(2000).optional(),
  to: geoTargetSchema,
});

export const decideLocationMoveSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  note: z.string().trim().max(2000).optional(),
});

export const listLocationMovesQuerySchema = z.object({
  status: z
    .enum([
      "pending",
      "pending_tc",
      "pending_admin",
      "approved",
      "rejected",
      "cancelled",
    ])
    .optional(),
  agentId: z.string().min(1).optional(),
  district: z.string().trim().min(1).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export const locationMoveIdParamSchema = z.object({
  id: z.string().min(1),
});

export type CreateLocationMoveInput = z.infer<typeof createLocationMoveSchema>;
export type DecideLocationMoveInput = z.infer<typeof decideLocationMoveSchema>;
export type ListLocationMovesQuery = z.infer<typeof listLocationMovesQuerySchema>;
