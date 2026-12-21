import { z } from "zod";
import { formTabsSchema } from "../form-templates/form-templates.schemas.js";

export const evaluationIdParamSchema = z.object({
  id: z.string().min(1),
});

export const listEvaluationsQuerySchema = z.object({
  status: z.enum(["draft", "open", "closed"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const evaluationResultsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  /** UI pages stay small; CSV export may request up to 5,000. */
  pageSize: z.coerce.number().int().min(1).max(5_000).default(50),
});

export const createEvaluationSchema = z
  .object({
    title: z.string().trim().min(2).max(200),
    description: z.string().trim().max(2000).optional(),
    externalLink: z.string().trim().url().max(2000).optional(),
    opensAt: z.string().datetime().optional(),
    closesAt: z.string().datetime().optional(),
    /** Publish an existing evaluation template version. */
    templateVersionId: z.string().min(1).optional(),
    /** Or create a new evaluation template + draft version from tabs. */
    tabs: formTabsSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.templateVersionId && !val.tabs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide tabs or templateVersionId",
        path: ["tabs"],
      });
    }
  });

export const updateEvaluationSchema = z.object({
  title: z.string().trim().min(2).max(200).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  externalLink: z.string().trim().url().max(2000).nullable().optional(),
  opensAt: z.string().datetime().nullable().optional(),
  closesAt: z.string().datetime().nullable().optional(),
  tabs: formTabsSchema.optional(),
});

export const submitEvaluationSchema = z.object({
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
});

export type CreateEvaluationInput = z.infer<typeof createEvaluationSchema>;
export type UpdateEvaluationInput = z.infer<typeof updateEvaluationSchema>;
export type ListEvaluationsQuery = z.infer<typeof listEvaluationsQuerySchema>;
export type EvaluationResultsQuery = z.infer<typeof evaluationResultsQuerySchema>;
export type SubmitEvaluationInput = z.infer<typeof submitEvaluationSchema>;
