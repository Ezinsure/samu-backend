import type { Prisma } from "@prisma/client";
import { env } from "../../config/env.js";
import { brandedTextEmail } from "../../lib/email-templates.js";
import { logger } from "../../lib/logger.js";
import { sendMail } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import { getSettings } from "../../lib/settings.js";
import { createNotifications } from "../notifications/notifications.service.js";
import { listAudiencePresetMeta } from "./broadcast-audience.registry.js";

export type BroadcastAlertEvent = "queued" | "completed" | "failed";

type CampaignAlertRow = {
  id: string;
  subject: string;
  audienceFilter: Prisma.JsonValue;
  month: string;
  status: string;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  createdBy: { name: string; email: string };
};

function audienceLabel(filter: Prisma.JsonValue): string {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) {
    return "custom audience";
  }
  const preset = (filter as { preset?: unknown }).preset;
  if (typeof preset !== "string") return "custom audience";
  const meta = listAudiencePresetMeta().find((p) => p.key === preset);
  const label = meta?.label ?? preset.replace(/_/g, " ");
  const minPercent = (filter as { minPercent?: unknown }).minPercent;
  const maxPercent = (filter as { maxPercent?: unknown }).maxPercent;
  if (preset === "coa_below_percent" && typeof maxPercent === "number") {
    return `${label} (< ${maxPercent}%)`;
  }
  if (preset === "coa_above_percent" && typeof minPercent === "number") {
    return `${label} (> ${minPercent}%)`;
  }
  if (
    preset === "coa_percent_range" &&
    typeof minPercent === "number" &&
    typeof maxPercent === "number"
  ) {
    return minPercent === maxPercent
      ? `${label} (${minPercent}%)`
      : `${label} (${minPercent}%–${maxPercent}%)`;
  }
  if (preset === "selected_users") {
    const ids = (filter as { userIds?: unknown }).userIds;
    const count = Array.isArray(ids) ? ids.length : 0;
    return `${label} (${count})`;
  }
  return label;
}

function campaignHref(campaignId: string): string {
  return `/broadcasts?campaign=${encodeURIComponent(campaignId)}`;
}

function eventCopy(event: BroadcastAlertEvent, campaign: CampaignAlertRow) {
  const audience = audienceLabel(campaign.audienceFilter);
  if (event === "queued") {
    return {
      title: "Broadcast queued",
      body: `${campaign.createdBy.name} queued “${campaign.subject}” to ${campaign.totalRecipients} recipient${campaign.totalRecipients === 1 ? "" : "s"} (${audience}).`,
      subject: `Broadcast queued: ${campaign.subject}`,
      headerTitle: "Broadcast queued",
    };
  }
  if (event === "failed") {
    return {
      title: "Broadcast failed",
      body: `“${campaign.subject}” could not be sent to ${audience}. ${campaign.totalRecipients} recipient${campaign.totalRecipients === 1 ? "" : "s"} were queued.`,
      subject: `Broadcast failed: ${campaign.subject}`,
      headerTitle: "Broadcast failed",
    };
  }
  return {
    title: "Broadcast completed",
    body: `“${campaign.subject}” finished for ${audience}: sent ${campaign.sentCount}, failed ${campaign.failedCount}, skipped ${campaign.skippedCount}.`,
    subject: `Broadcast completed: ${campaign.subject}`,
    headerTitle: "Broadcast completed",
  };
}

async function loadCampaign(campaignId: string): Promise<CampaignAlertRow | null> {
  return prisma.broadcastCampaign.findUnique({
    where: { id: campaignId },
    select: {
      id: true,
      subject: true,
      audienceFilter: true,
      month: true,
      status: true,
      totalRecipients: true,
      sentCount: true,
      failedCount: true,
      skippedCount: true,
      createdBy: { select: { name: true, email: true } },
    },
  });
}

async function listActiveAdmins() {
  return prisma.user.findMany({
    where: { role: "ADMIN", status: "active" },
    select: { id: true, name: true, email: true },
  });
}

async function emailRecipients(): Promise<Array<{ email: string; name: string }>> {
  const settings = await getSettings();
  const recipients = new Map<string, string>();
  for (const email of settings.broadcastNotifyEmails) {
    recipients.set(email, email);
  }
  if (settings.broadcastEmailAdminAccounts) {
    const admins = await listActiveAdmins();
    for (const admin of admins) {
      recipients.set(admin.email.trim().toLowerCase(), admin.name);
    }
  }
  return [...recipients.entries()].map(([email, name]) => ({ email, name }));
}

export async function notifyBroadcastLifecycle(
  campaignId: string,
  event: BroadcastAlertEvent,
): Promise<void> {
  try {
    const campaign = await loadCampaign(campaignId);
    if (!campaign) return;

    const copy = eventCopy(event, campaign);
    const href = campaignHref(campaign.id);
    const admins = await listActiveAdmins();

    if (admins.length > 0) {
      await createNotifications(
        admins.map((admin) => ({
          userId: admin.id,
          type: `broadcast.${event}`,
          title: copy.title,
          body: copy.body,
          href,
          meta: {
            campaignId: campaign.id,
            event,
            status: campaign.status,
          },
        })),
      );
    }

    const emails = await emailRecipients();
    if (emails.length === 0) return;

    const portalUrl = `${env.FRONTEND_ORIGIN.replace(/\/$/, "")}${href}`;
    const details = [
      copy.body,
      "",
      `Subject: ${campaign.subject}`,
      `Audience: ${audienceLabel(campaign.audienceFilter)}`,
      `Period: ${campaign.month}`,
      `Recipients: ${campaign.totalRecipients}`,
      `Sent by: ${campaign.createdBy.name} (${campaign.createdBy.email})`,
      `Status: ${campaign.status}`,
      event === "queued"
        ? null
        : `Delivery: sent ${campaign.sentCount} · failed ${campaign.failedCount} · skipped ${campaign.skippedCount}`,
      "",
      `Open campaign: ${portalUrl}`,
    ]
      .filter((line) => line != null)
      .join("\n");

    const results = await Promise.allSettled(
      emails.map((recipient) =>
        sendMail(
          brandedTextEmail({
            to: recipient.email,
            subject: copy.subject,
            bodyText: `Hi ${recipient.name},\n\n${details}`,
            eyebrow: "Broadcasts",
            headerTitle: copy.headerTitle,
          }),
        ),
      ),
    );
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        logger.error(
          {
            err: result.reason,
            campaignId,
            event,
            to: emails[index]?.email,
          },
          "Failed to email a broadcast alert recipient",
        );
      }
    }
  } catch (err) {
    logger.error(
      { err, campaignId, event },
      "Failed to send broadcast lifecycle alerts",
    );
  }
}
