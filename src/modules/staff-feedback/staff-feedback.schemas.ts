import { z } from "zod";

export const createStaffFeedbackSchema = z.object({
  category: z.enum(["issue", "suggestion", "other"]),
  subject: z.string().trim().min(3).max(160),
  body: z.string().trim().min(10).max(4000),
});

export const updateStaffFeedbackStatusSchema = z.object({
  status: z.enum(["open", "acknowledged", "closed"]),
});

export const listStaffFeedbackQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(["open", "acknowledged", "closed"]).optional(),
  category: z.enum(["issue", "suggestion", "other"]).optional(),
  mine: z
    .union([z.literal("true"), z.literal("false"), z.boolean()])
    .optional()
    .transform((v) => v === true || v === "true"),
});

export type CreateStaffFeedbackInput = z.infer<typeof createStaffFeedbackSchema>;
export type UpdateStaffFeedbackStatusInput = z.infer<
  typeof updateStaffFeedbackStatusSchema
>;
export type ListStaffFeedbackQuery = z.infer<typeof listStaffFeedbackQuerySchema>;
