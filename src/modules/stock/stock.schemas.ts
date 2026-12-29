import { z } from "zod";
import { normalizeSerial } from "./stock-serial.js";

export const stockUnitStatusSchema = z.enum([
  "in_warehouse",
  "in_transit",
  "with_holder",
  "sold",
  "replaced_out",
  "returned_by_customer",
  "damaged",
  "returned_to_supplier",
  "written_off",
]);

export const createStockTypeSchema = z.object({
  key: z
    .string()
    .trim()
    .min(2)
    .max(60)
    .regex(/^[a-z][a-z0-9_]*$/, "Key must be snake_case letters/numbers"),
  label: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
});

export const updateStockTypeSchema = z
  .object({
    label: z.string().trim().min(2).max(120).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    enabled: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    lowStockThreshold: z.number().int().min(0).max(100_000).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "Provide at least one field to update",
  });

/** Append a select option onto a type's attributesSchema field (e.g. phone models). */
export const addAttributeOptionSchema = z.object({
  fieldKey: z.string().trim().min(1).max(80),
  value: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((v) => v.toLowerCase() !== "other", {
      message: 'Use a concrete value, not "Other"',
    }),
  label: z.string().trim().min(1).max(120).optional(),
});

export const agingQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(3650).default(30),
  status: z
    .enum(["with_holder", "in_transit", "returned_by_customer"])
    .optional(),
});

const isoDateRequired = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

export const salesReportQuerySchema = z.object({
  from: isoDateRequired,
  to: isoDateRequired,
  typeKey: z.string().trim().max(60).optional(),
  holderUserId: z.string().trim().min(1).optional(),
  brand: z.string().trim().max(80).optional(),
  model: z.string().trim().max(120).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const holderUnitsQuerySchema = z.object({
  status: z.enum(["with_holder", "in_transit", "all_unsold"]).default("all_unsold"),
  typeKey: z.string().trim().max(60).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const exportQuerySchema = z.object({
  kind: z.enum([
    "units",
    "by_holder",
    "movements",
    "intake_batches",
    "catalog",
  ]),
  typeKey: z.string().trim().max(60).optional(),
  holderUserId: z.string().trim().min(1).optional(),
  status: stockUnitStatusSchema.optional(),
  days: z.coerce.number().int().min(1).max(3650).optional(),
  batchId: z.string().trim().min(1).optional(),
});

export const serialSchema = z
  .string()
  .trim()
  .min(3)
  .max(80)
  .transform(normalizeSerial);

const optionalIsoDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .optional();

const unitAttributesSchema = z
  .record(z.string().trim().min(1).max(80), z.string().trim().max(120))
  .optional();

const intakeLineSchema = z
  .object({
    typeKey: z.string().trim().min(2).max(60),
    serials: z.array(serialSchema).max(1000).optional(),
    /** Quantity-tracked types (e.g. SIMs) use quantity instead of serials. */
    quantity: z.number().int().min(1).max(100_000).optional(),
    condition: z.string().trim().max(80).optional(),
    attributes: unitAttributesSchema,
  })
  .superRefine((value, ctx) => {
    const hasSerials = Boolean(value.serials?.length);
    const hasQty = Boolean(value.quantity);
    if (hasSerials === hasQty) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide either serials or quantity for each line",
        path: ["serials"],
      });
    }
  });

export const intakeUnitsSchema = z
  .object({
    /** Single-line shorthand (legacy). Prefer `lines` for multi brand/model. */
    typeKey: z.string().trim().min(2).max(60).optional(),
    serials: z.array(serialSchema).min(1).max(1000).optional(),
    quantity: z.number().int().min(1).max(100_000).optional(),
    condition: z.string().trim().max(80).optional(),
    attributes: unitAttributesSchema,
    notes: z.string().trim().max(2000).optional(),
    /** Display name for this intake shipment; auto-generated when omitted. */
    label: z.string().trim().min(2).max(120).optional(),
    supplierRef: z.string().trim().max(120).optional(),
    /** Calendar date the shipment was received (defaults to today). */
    receivedAt: optionalIsoDate,
    /** One or more type/attribute/serial groups in the same batch. */
    lines: z.array(intakeLineSchema).min(1).max(50).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.lines && value.lines.length > 0) return;
    const hasSerials = Boolean(value.typeKey && value.serials?.length);
    const hasQty = Boolean(value.typeKey && value.quantity);
    if (!hasSerials && !hasQty) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide typeKey with serials or quantity, or a lines array",
      });
    }
  });

export const previewIntakeSchema = z
  .object({
    typeKey: z.string().trim().min(2).max(60).optional(),
    serials: z.array(z.string().trim().min(1).max(120)).min(1).max(1000).optional(),
    quantity: z.number().int().min(1).max(100_000).optional(),
    lines: z
      .array(
        z
          .object({
            typeKey: z.string().trim().min(2).max(60),
            serials: z
              .array(z.string().trim().min(1).max(120))
              .max(1000)
              .optional(),
            quantity: z.number().int().min(1).max(100_000).optional(),
          })
          .superRefine((value, ctx) => {
            const hasSerials = Boolean(value.serials?.length);
            const hasQty = Boolean(value.quantity);
            if (hasSerials === hasQty) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Provide either serials or quantity for each line",
              });
            }
          }),
      )
      .min(1)
      .max(50)
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.lines && value.lines.length > 0) return;
    const hasSerials = Boolean(value.typeKey && value.serials?.length);
    const hasQty = Boolean(value.typeKey && value.quantity);
    if (!hasSerials && !hasQty) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide typeKey with serials or quantity, or a lines array",
      });
    }
  });

export const listIntakeBatchesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
  typeKey: z.string().trim().max(60).optional(),
});

export const listUnitsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(20),
  search: z.string().trim().max(120).optional(),
  typeKey: z.string().trim().max(60).optional(),
  status: stockUnitStatusSchema.optional(),
  holderUserId: z.string().trim().min(1).optional(),
  intakeBatchId: z.string().trim().min(1).optional(),
  /** Default newest (lists). Use oldest for FIFO assign preview. */
  sort: z.enum(["newest", "oldest"]).default("newest"),
  /**
   * When true, scope to the caller's usable stock:
   * - TC/COA: units they hold
   * - Admin: warehouse (unassigned) + units held by the admin (not other users)
   */
  mine: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});

/** Validate pasted serials before creating an assignment. */
export const previewAssignmentSchema = z.object({
  typeKey: z.string().trim().min(2).max(60),
  serials: z.array(z.string().trim().min(1).max(80)).min(1).max(500),
});

export const createAssignmentSchema = z
  .object({
    toUserId: z.string().trim().min(1),
    unitIds: z.array(z.string().trim().min(1)).min(1).max(200).optional(),
    typeKey: z.string().trim().min(2).max(60).optional(),
    quantity: z.number().int().min(1).max(100_000).optional(),
    note: z.string().trim().max(2000).optional(),
    reasonCode: z.string().trim().max(80).optional(),
  })
  .superRefine((value, ctx) => {
    const hasUnits = Boolean(value.unitIds?.length);
    const hasQty = Boolean(value.typeKey && value.quantity);
    if (hasUnits === hasQty) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide either unitIds, or typeKey with quantity",
        path: ["unitIds"],
      });
    }
  });

export const respondQuantityAssignmentSchema = z.object({
  accept: z.boolean(),
  note: z.string().trim().max(2000).optional(),
});

export const listTransfersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z
    .enum([
      "draft",
      "pending",
      "accepted",
      "partially_accepted",
      "declined",
      "cancelled",
    ])
    .optional(),
  kind: z.enum(["assignment", "return"]).optional(),
  toUserId: z.string().trim().min(1).optional(),
  fromUserId: z.string().trim().min(1).optional(),
  /** Match either assignee or sender (admin filter-by-user). */
  userId: z.string().trim().min(1).optional(),
  search: z.string().trim().max(120).optional(),
  createdFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  createdTo: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  sort: z.enum(["newest", "oldest"]).default("newest"),
  mine: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  direction: z.enum(["incoming", "outgoing"]).optional(),
});

export const returnReasonSchema = z.enum([
  "no_sales",
  "faulty",
  "end_of_contract",
  "excess_stock",
  "other",
]);

export const createQuantityReturnSchema = z.object({
  typeKey: z.string().trim().min(2).max(60),
  quantity: z.number().int().min(1).max(100_000),
  reasonCode: returnReasonSchema,
  note: z.string().trim().max(2000).optional(),
  submit: z.boolean().optional(),
});

export const createReturnSchema = z.object({
  unitIds: z.array(z.string().trim().min(1)).min(1).max(200),
  reasonCode: returnReasonSchema,
  note: z.string().trim().max(2000).optional(),
  /** When true, create as pending (submitted); otherwise draft. */
  submit: z.boolean().optional(),
  items: z
    .array(
      z.object({
        unitId: z.string().trim().min(1),
        condition: z.string().trim().max(80).optional(),
        note: z.string().trim().max(500).optional(),
      }),
    )
    .max(200)
    .optional(),
});

export const updateReturnSchema = z
  .object({
    reasonCode: returnReasonSchema.optional(),
    note: z.string().trim().max(2000).nullable().optional(),
    unitIds: z.array(z.string().trim().min(1)).min(1).max(200).optional(),
    items: z
      .array(
        z.object({
          unitId: z.string().trim().min(1),
          condition: z.string().trim().max(80).nullable().optional(),
          decision: z
            .enum(["pending", "accepted", "missing", "wrong", "declined"])
            .optional(),
          decisionNote: z.string().trim().max(500).nullable().optional(),
        }),
      )
      .min(1)
      .max(200)
      .optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "Provide at least one field to update",
  });

export const confirmReturnSchema = z.object({
  note: z.string().trim().max(2000).optional(),
});

export const commentReturnSchema = z.object({
  note: z.string().trim().min(1).max(2000),
});

export const cancelReturnSchema = z.object({
  note: z.string().trim().max(2000).optional(),
});

export const transferItemDecisionSchema = z.enum([
  "accepted",
  "missing",
  "wrong",
  "declined",
]);

export const respondTransferSchema = z.object({
  decisions: z
    .array(
      z.object({
        itemId: z.string().trim().min(1),
        decision: transferItemDecisionSchema,
        note: z.string().trim().max(500).optional(),
      }),
    )
    .min(1)
    .max(200),
  note: z.string().trim().max(2000).optional(),
});

export const declineTransferSchema = z.object({
  note: z.string().trim().max(2000).optional(),
});

export type CreateStockTypeInput = z.infer<typeof createStockTypeSchema>;
export type UpdateStockTypeInput = z.infer<typeof updateStockTypeSchema>;
export type AddAttributeOptionInput = z.infer<typeof addAttributeOptionSchema>;
export type IntakeUnitsInput = z.infer<typeof intakeUnitsSchema>;
export type PreviewIntakeInput = z.infer<typeof previewIntakeSchema>;
export type ListUnitsQuery = z.infer<typeof listUnitsQuerySchema>;
export type ListIntakeBatchesQuery = z.infer<typeof listIntakeBatchesQuerySchema>;
export type AgingQuery = z.infer<typeof agingQuerySchema>;
export type ExportQuery = z.infer<typeof exportQuerySchema>;
export type SalesReportQuery = z.infer<typeof salesReportQuerySchema>;
export type HolderUnitsQuery = z.infer<typeof holderUnitsQuerySchema>;
export const listAvailableUnitsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  typeKey: z.string().trim().max(60).optional(),
  search: z.string().trim().max(120).optional(),
  holderUserId: z.string().trim().min(1).optional(),
});

export const customerReturnSchema = z.object({
  reasonCode: z.enum([
    "stopped_paying",
    "faulty",
    "cancelled",
    "other",
  ]),
  condition: z.string().trim().max(80).optional(),
  note: z.string().trim().max(2000).optional(),
});

/**
 * Replace a customer's device: outbound new unit from holder stock +
 * inbound faulty return (existing sold unit or pre-system manual serial).
 */
export const replaceUnitSchema = z
  .object({
    newUnitId: z.string().trim().min(1),
    oldUnitId: z.string().trim().min(1).optional(),
    oldSerialManual: z.string().trim().min(3).max(80).optional(),
    clientRefType: z.enum(["coa_evidence_client", "sale"]).optional(),
    clientRefId: z.string().trim().min(1).optional(),
    note: z.string().trim().max(2000).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.oldUnitId && !val.oldSerialManual) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide oldUnitId or oldSerialManual",
        path: ["oldUnitId"],
      });
    }
  });

export const listFaultyQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
  typeKey: z.string().trim().max(60).optional(),
});

/** Admin correction of unit metadata (serial, attributes, condition, notes). */
export const updateStockUnitSchema = z
  .object({
    serial: serialSchema.optional(),
    attributes: unitAttributesSchema.nullable().optional(),
    condition: z.string().trim().max(80).nullable().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
    reasonCode: z.enum([
      "intake_typo",
      "data_correction",
      "relabel",
      "serial_replacement",
    ]),
    note: z.string().trim().min(3).max(2000),
  })
  .superRefine((value, ctx) => {
    const hasField =
      value.serial !== undefined ||
      value.attributes !== undefined ||
      value.condition !== undefined ||
      value.notes !== undefined;
    if (!hasField) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide at least one field to update",
      });
    }
  });

export const confirmFaultySchema = z.object({
  unitIds: z.array(z.string().trim().min(1)).min(1).max(200),
  note: z.string().trim().max(2000).optional(),
});

export const disposeFaultySchema = z.object({
  unitIds: z.array(z.string().trim().min(1)).min(1).max(200),
  action: z.enum(["return_to_supplier", "deactivate"]),
  note: z.string().trim().max(2000).optional(),
  supplierRef: z.string().trim().max(120).optional(),
});

export type CreateAssignmentInput = z.infer<typeof createAssignmentSchema>;
export type PreviewAssignmentInput = z.infer<typeof previewAssignmentSchema>;
export type RespondQuantityAssignmentInput = z.infer<
  typeof respondQuantityAssignmentSchema
>;
export type ListTransfersQuery = z.infer<typeof listTransfersQuerySchema>;
export type RespondTransferInput = z.infer<typeof respondTransferSchema>;
export type DeclineTransferInput = z.infer<typeof declineTransferSchema>;
export type ListAvailableUnitsQuery = z.infer<
  typeof listAvailableUnitsQuerySchema
>;
export type CustomerReturnInput = z.infer<typeof customerReturnSchema>;
export type ReplaceUnitInput = z.infer<typeof replaceUnitSchema>;
export type CreateReturnInput = z.infer<typeof createReturnSchema>;
export type CreateQuantityReturnInput = z.infer<
  typeof createQuantityReturnSchema
>;
export type UpdateReturnInput = z.infer<typeof updateReturnSchema>;
export type ConfirmReturnInput = z.infer<typeof confirmReturnSchema>;
export type CommentReturnInput = z.infer<typeof commentReturnSchema>;
export type CancelReturnInput = z.infer<typeof cancelReturnSchema>;
export type ListFaultyQuery = z.infer<typeof listFaultyQuerySchema>;
export type ConfirmFaultyInput = z.infer<typeof confirmFaultySchema>;
export type DisposeFaultyInput = z.infer<typeof disposeFaultySchema>;
export type UpdateStockUnitInput = z.infer<typeof updateStockUnitSchema>;
