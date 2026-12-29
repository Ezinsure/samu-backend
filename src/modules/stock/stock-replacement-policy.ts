import type { StockUnitStatus, UserRole } from "@prisma/client";
import { isHoStaff } from "../../lib/roles.js";

/**
 * The rules of a device swap, kept free of database access so they are easy to
 * read and test. The API applies them; the UI only displays the outcome.
 */

export type OldDevicePlan =
  | {
      /**
       * create:  SAMU has never seen this serial, so add it as faulty
       * collect: move the existing unit to faulty
       * link:    it is already faulty, so only attach it to the swap
       */
      action: "create" | "collect" | "link";
      /** The user must say why stock disagrees with what is in their hand. */
      needsExplanation: boolean;
      /** Stock said someone else had it, so admins should know. */
      recordsWereWrong: boolean;
    }
  | { action: "blocked"; reason: string };

const BLOCKED_REASONS: Partial<Record<StockUnitStatus, string>> = {
  in_transit:
    "This device is in transit between two people. Finish or cancel that transfer first.",
  returned_to_supplier: "This device was already sent back to the supplier.",
  written_off: "This device was already written off.",
  replaced_out: "This device was already replaced.",
};

/** Decide what a swap does to the device coming back from the client. */
export function planOldDevice(
  unit: { status: StockUnitStatus; holderUserId: string | null } | null,
  context: {
    actorId: string;
    onOpenReturn: boolean;
    /** Already exchanged since it was last given to a client. */
    alreadyReplaced: boolean;
  },
): OldDevicePlan {
  if (!unit) {
    return { action: "create", needsExplanation: false, recordsWereWrong: false };
  }

  const blocked = BLOCKED_REASONS[unit.status];
  if (blocked) return { action: "blocked", reason: blocked };
  if (context.onOpenReturn) {
    return {
      action: "blocked",
      reason:
        "This device is on an open return to the office. Complete or cancel that return first.",
    };
  }

  const isMine = unit.holderUserId === context.actorId;
  switch (unit.status) {
    case "sold":
      return {
        action: "collect",
        needsExplanation: false,
        recordsWereWrong: false,
      };

    case "damaged":
    case "returned_by_customer": {
      // Without this, one broken device could be exchanged again and again.
      if (context.alreadyReplaced) {
        return {
          action: "blocked",
          reason: "The client already received a replacement for this device.",
        };
      }
      const action = unit.status === "damaged" ? "link" : "collect";
      // A faulty unit with no holder is at the office, as expected.
      const expected =
        isMine || (unit.status === "damaged" && unit.holderUserId === null);
      return {
        action,
        needsExplanation: !expected,
        recordsWereWrong: !expected,
      };
    }

    default:
      // Stock says it was never handed to a client.
      return {
        action: "collect",
        needsExplanation: true,
        recordsWereWrong: !isMine,
      };
  }
}

/**
 * Any TC or COA can swap any client's device, but full contact details stay
 * with head office and whoever has been serving that client.
 */
export function canSeeClientContact(
  actor: { id: string; role: UserRole },
  swap: { soldByUserId: string | null; performedByUserId?: string },
): boolean {
  if (isHoStaff(actor.role)) return true;
  if (swap.soldByUserId) return swap.soldByUserId === actor.id;
  // No known seller: the person who did the swap typed the details in.
  return swap.performedByUserId === actor.id;
}

/** "0781234412" becomes "078****412": enough to confirm, not enough to call. */
export function maskPhone(phone: string): string {
  if (phone.length < 9) return "****";
  return `${phone.slice(0, 3)}****${phone.slice(-3)}`;
}
