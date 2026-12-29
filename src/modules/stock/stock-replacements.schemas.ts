import { z } from "zod";
import {
  personNameSchema,
  rwandaMobileSchema,
} from "../../lib/field-validation.js";
import { serialSchema } from "./stock.schemas.js";

export const lookupReplacementQuerySchema = z.object({
  /** Always the full serial: partial search would expose other people's clients. */
  serial: serialSchema,
  typeKey: z.string().trim().min(2).max(60).default("router"),
});

export const createReplacementSchema = z
  .object({
    /** Device handed out, from the user's own stock. */
    newUnitId: z.string().trim().min(1),
    /** Device collected, whether or not SAMU already knows it. */
    oldSerial: serialSchema,
    reason: z.enum(["no_power", "no_signal", "physical_damage", "other"]),
    note: z.string().trim().max(2000).optional(),
    /** Needed when SAMU has no client for the old device, or to correct one. */
    client: z
      .object({ name: personNameSchema, phone: rwandaMobileSchema })
      .optional(),
    /** Links the swap to a known client when the old serial cannot. */
    clientRef: z
      .object({
        type: z.enum(["sale", "coa_evidence_client"]),
        id: z.string().trim().min(1),
      })
      .optional(),
    /** Only when the client also changes SIM. */
    sim: z
      .object({
        newSerial: serialSchema,
        /** Overrides the SIM SAMU has on file. Leave out if lost or unreadable. */
        oldSerial: serialSchema.optional(),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.reason === "other" && !value.note) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["note"],
        message: "Describe the problem",
      });
    }
  });

/** Sent by the client so that a retry never creates a second swap. */
export const idempotencyKeySchema = z.string().trim().min(8).max(100).optional();

export type LookupReplacementQuery = z.infer<
  typeof lookupReplacementQuerySchema
>;
export type CreateReplacementInput = z.infer<typeof createReplacementSchema>;
