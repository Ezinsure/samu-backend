import { z } from "zod";

export const formTemplatePurposeSchema = z.enum([
  "visit",
  "evaluation",
  "attendance_meta",
]);

export const formQuestionTypeSchema = z.enum([
  "short_text",
  "long_text",
  "single_select",
  "multi_select",
  "radio",
  "checkbox",
  "yes_no",
]);

export const formQuestionSchema = z.object({
  id: z.string().min(1).max(64),
  type: formQuestionTypeSchema,
  label: z.string().trim().min(1).max(500),
  required: z.boolean().default(false),
  options: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  sortOrder: z.number().int().min(0).default(0),
  /** Auto-grade key for evaluations: option label, or "yes"/"no" for yes_no. */
  correctOption: z.string().trim().min(1).max(200).optional(),
});

export const formTabSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(200),
  sortOrder: z.number().int().min(0).default(0),
  questions: z.array(formQuestionSchema).max(100),
});

export const formTabsSchema = z.array(formTabSchema).min(1).max(20);

export const createFormTemplateSchema = z.object({
  key: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase kebab-case keys"),
  title: z.string().trim().min(2).max(200),
  description: z.string().trim().max(2000).optional(),
  purpose: formTemplatePurposeSchema,
  tabs: formTabsSchema,
});

export const updateFormTemplateDraftSchema = z.object({
  title: z.string().trim().min(2).max(200).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  tabs: formTabsSchema.optional(),
});

export const listFormTemplatesQuerySchema = z.object({
  purpose: formTemplatePurposeSchema.optional(),
  status: z.enum(["draft", "published", "archived"]).optional(),
});

export const formTemplateIdParamSchema = z.object({
  id: z.string().min(1),
});

export const submitFormResponseSchema = z.object({
  templateVersionId: z.string().min(1),
  subjectType: z.enum(["visit", "agent", "meeting", "evaluation_campaign"]),
  subjectId: z.string().min(1),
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

export type CreateFormTemplateInput = z.infer<typeof createFormTemplateSchema>;
export type UpdateFormTemplateDraftInput = z.infer<
  typeof updateFormTemplateDraftSchema
>;
export type ListFormTemplatesQuery = z.infer<
  typeof listFormTemplatesQuerySchema
>;
export type SubmitFormResponseInput = z.infer<typeof submitFormResponseSchema>;
