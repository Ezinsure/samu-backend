import type { Prisma } from "@prisma/client";
import { env } from "../../config/env.js";
import {
  brandedMail,
  brandedTextEmail,
  emailCtaButton,
  emailKvTable,
  escapeHtml,
  stripEmailMarkupForText,
  textToEmailBodyHtml,
} from "../../lib/email-templates.js";
import { logger } from "../../lib/logger.js";
import { sendMail } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import { getSettings, normalizeBroadcastNotifyEmails } from "../../lib/settings.js";
import { createNotifications } from "../notifications/notifications.service.js";
import { listAudiencePresetMeta } from "./broadcast-audience.registry.js";
import { formatWeekLabel } from "./broadcast-period.js";

export type BroadcastAlertEvent = "queued" | "completed" | "failed";

type CampaignAlertRow = {
  id: string;
  subject: string;
  audienceFilter: Prisma.JsonValue;
  month: string;
  week: string | null;
  periodType: string;
  status: string;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  createdBy: { name: string; email: string };
};

type DeliveryAlertRow = {
  toEmail: string;
  subject: string;
  status: string;
  errorMessage: string | null;
  payload: Prisma.JsonValue;
  toUser: { name: string };
};

const RECIPIENT_LIST_LIMIT = 200;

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

function formatMonthLabel(month: string): string {
  const [yRaw, mRaw] = month.split("-");
  const y = Number(yRaw);
  const m = Number(mRaw);
  if (!y || !m) return month;
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

function periodLabel(campaign: CampaignAlertRow): string {
  if (campaign.periodType === "week" && campaign.week) {
    try {
      return formatWeekLabel(campaign.week);
    } catch {
      return campaign.week;
    }
  }
  return formatMonthLabel(campaign.month);
}

function greetingName(name: string, email: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.toLowerCase() === email.trim().toLowerCase()) {
    return "Hello";
  }
  return `Hi ${trimmed}`;
}

function deliveryBody(payload: Prisma.JsonValue): string {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "";
  }
  const body = (payload as { body?: unknown }).body;
  return typeof body === "string" ? body : "";
}

function recipientLine(row: DeliveryAlertRow): string {
  return `${row.toUser.name} <${row.toEmail}>`;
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
      week: true,
      periodType: true,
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

export async function notifyBroadcastCcSummary(campaignId: string): Promise<void> {
  try {
    const campaign = await prisma.broadcastCampaign.findUnique({
      where: { id: campaignId },
      select: {
        id: true,
        subject: true,
        audienceFilter: true,
        month: true,
        week: true,
        periodType: true,
        status: true,
        totalRecipients: true,
        sentCount: true,
        failedCount: true,
        skippedCount: true,
        ccEmailsJson: true,
        ccSampleSentAt: true,
        ccSummarySentAt: true,
        createdBy: { select: { name: true, email: true } },
      },
    });
    if (!campaign || campaign.ccSummarySentAt) return;

    const ccEmails = normalizeBroadcastNotifyEmails(campaign.ccEmailsJson);
    if (ccEmails.length === 0) return;

    const claimed = await prisma.broadcastCampaign.updateMany({
      where: { id: campaignId, ccSummarySentAt: null },
      data: { ccSummarySentAt: new Date() },
    });
    if (claimed.count === 0) return;

    const audience = audienceLabel(campaign.audienceFilter);
    const period =
      campaign.periodType === "week" && campaign.week
        ? campaign.week
        : campaign.month;
    const href = campaignHref(campaign.id);
    const portalUrl = `${env.FRONTEND_ORIGIN.replace(/\/$/, "")}${href}`;
    const sampleLine = campaign.ccSampleSentAt
      ? "You were copied on the first successfully delivered recipient email."
      : "No recipient email was delivered, so no sample copy was sent.";
    const details = [
      sampleLine,
      "This message is the campaign summary. You will not be copied on the remaining recipient emails.",
      "",
      `Subject: ${campaign.subject}`,
      `Audience: ${audience}`,
      `Period: ${period}`,
      `Recipients: ${campaign.totalRecipients}`,
      `Sent by: ${campaign.createdBy.name} (${campaign.createdBy.email})`,
      `Status: ${campaign.status}`,
      `Delivery: sent ${campaign.sentCount} · failed ${campaign.failedCount} · skipped ${campaign.skippedCount}`,
      "",
      `Open campaign: ${portalUrl}`,
    ].join("\n");

    const results = await Promise.allSettled(
      ccEmails.map((email) =>
        sendMail(
          brandedTextEmail({
            to: email,
            subject: `Broadcast summary: ${campaign.subject}`,
            bodyText: `Hello,\n\n${details}`,
            eyebrow: "Broadcasts",
            headerTitle: "Broadcast summary",
          }),
        ),
      ),
    );
    let deliveredAny = false;
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        logger.error(
          {
            err: result.reason,
            campaignId,
            to: ccEmails[index],
          },
          "Failed to email a broadcast CC summary recipient",
        );
        continue;
      }
      if (result.value.delivered) deliveredAny = true;
    }

    if (!deliveredAny && results.some((result) => result.status === "rejected")) {
      await prisma.broadcastCampaign.update({
        where: { id: campaignId },
        data: { ccSummarySentAt: null },
      });
    }
  } catch (err) {
    logger.error(
      { err, campaignId },
      "Failed to send broadcast CC summary",
    );
  }
}

function finishedAlertCopy(
  event: Extract<BroadcastAlertEvent, "completed" | "failed">,
  campaign: CampaignAlertRow,
  example: DeliveryAlertRow | null,
) {
  const audience = audienceLabel(campaign.audienceFilter);
  if (event === "failed") {
    return {
      subject: `Broadcast failed: ${audience}`,
      headerTitle: "Broadcast failed",
      intro: `“${campaign.createdBy.name}” could not finish the broadcast to ${audience}.`,
    };
  }
  return {
    subject: example
      ? `Broadcast sent: ${example.subject}`
      : `Broadcast sent: ${audience}`,
    headerTitle: "Broadcast sent",
    intro: `${campaign.createdBy.name} sent a broadcast to ${audience}. Below is one email as it was delivered, then everyone who received it.`,
  };
}

function recipientListText(rows: DeliveryAlertRow[]): string[] {
  const shown = rows.slice(0, RECIPIENT_LIST_LIMIT);
  const lines = shown.map((row) => `- ${recipientLine(row)}`);
  if (rows.length > shown.length) {
    lines.push(`- and ${rows.length - shown.length} more. Open the campaign for the full list.`);
  }
  return lines;
}

function recipientListHtml(rows: DeliveryAlertRow[]): string {
  if (rows.length === 0) {
    return `<p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#475569">No recipient email was delivered.</p>`;
  }
  const shown = rows.slice(0, RECIPIENT_LIST_LIMIT);
  const items = shown
    .map(
      (row) =>
        `<li style="margin:0 0 6px">${escapeHtml(row.toUser.name)} &lt;${escapeHtml(row.toEmail)}&gt;</li>`,
    )
    .join("");
  const more =
    rows.length > shown.length
      ? `<p style="margin:8px 0 0;font-size:13px;line-height:1.5;color:#475569">and ${rows.length - shown.length} more. Open the campaign for the full list.</p>`
      : "";
  return `<ul style="margin:0 0 20px;padding-left:18px;font-size:14px;line-height:1.5;color:#0f172a">${items}</ul>${more}`;
}

function buildFinishedAlertEmail(input: {
  to: string;
  name: string;
  campaign: CampaignAlertRow;
  event: Extract<BroadcastAlertEvent, "completed" | "failed">;
  example: DeliveryAlertRow | null;
  delivered: DeliveryAlertRow[];
  undelivered: DeliveryAlertRow[];
  portalUrl: string;
}) {
  const copy = finishedAlertCopy(input.event, input.campaign, input.example);
  const audience = audienceLabel(input.campaign.audienceFilter);
  const period = periodLabel(input.campaign);
  const greeting = greetingName(input.name, input.to);
  const delivery = `sent ${input.campaign.sentCount} · failed ${input.campaign.failedCount} · skipped ${input.campaign.skippedCount}`;
  const exampleBody = input.example ? deliveryBody(input.example.payload) : "";

  const textParts = [
    `${greeting},`,
    "",
    copy.intro,
    "",
    `Audience: ${audience}`,
    `Period: ${period}`,
    `Recipients: ${input.campaign.totalRecipients}`,
    `Sent by: ${input.campaign.createdBy.name} (${input.campaign.createdBy.email})`,
    `Delivery: ${delivery}`,
  ];

  if (input.example) {
    textParts.push(
      "",
      `Example of the email sent to ${input.example.toUser.name}`,
      `To: ${recipientLine(input.example)}`,
      `Subject: ${input.example.subject}`,
      "",
      stripEmailMarkupForText(exampleBody).trim() || "(No message body was stored.)",
    );
  } else {
    textParts.push(
      "",
      "No recipient email was delivered, so there is no example to show.",
    );
  }

  textParts.push(
    "",
    `People who received this email (${input.delivered.length})`,
    ...(input.delivered.length > 0
      ? recipientListText(input.delivered)
      : ["- None"]),
  );

  if (input.undelivered.length > 0) {
    const shown = input.undelivered.slice(0, RECIPIENT_LIST_LIMIT);
    textParts.push(
      "",
      `Not delivered (${input.undelivered.length})`,
      ...shown.map((row) => {
        const reason = row.errorMessage?.trim() || row.status;
        return `- ${recipientLine(row)} — ${reason}`;
      }),
    );
    if (input.undelivered.length > shown.length) {
      textParts.push(
        `- and ${input.undelivered.length - shown.length} more. Open the campaign for the full list.`,
      );
    }
  }

  textParts.push("", `Open campaign: ${input.portalUrl}`);

  const exampleHtml = input.example
    ? `<p style="margin:0 0 8px;font-size:13px;line-height:1.4;color:#475569;text-transform:uppercase;letter-spacing:0.04em">Example of the email sent to ${escapeHtml(input.example.toUser.name)}</p>
<p style="margin:0 0 4px;font-size:14px;line-height:1.5;color:#0f172a"><strong>To:</strong> ${escapeHtml(recipientLine(input.example))}</p>
<p style="margin:0 0 12px;font-size:14px;line-height:1.5;color:#0f172a"><strong>Subject:</strong> ${escapeHtml(input.example.subject)}</p>
<div style="margin:0 0 20px;padding:14px 16px;border:1px solid #e2e8f0;border-radius:6px;background:#f8fafc">${textToEmailBodyHtml(exampleBody || "(No message body was stored.)")}</div>`
    : `<p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#475569">No recipient email was delivered, so there is no example to show.</p>`;

  const undeliveredHtml =
    input.undelivered.length > 0
      ? `<p style="margin:0 0 8px;font-size:13px;line-height:1.4;color:#475569;text-transform:uppercase;letter-spacing:0.04em">Not delivered (${input.undelivered.length})</p>
<ul style="margin:0 0 20px;padding-left:18px;font-size:14px;line-height:1.5;color:#0f172a">${input.undelivered
          .slice(0, RECIPIENT_LIST_LIMIT)
          .map((row) => {
            const reason = escapeHtml(row.errorMessage?.trim() || row.status);
            return `<li style="margin:0 0 6px">${escapeHtml(recipientLine(row))} — ${reason}</li>`;
          })
          .join("")}</ul>${
          input.undelivered.length > RECIPIENT_LIST_LIMIT
            ? `<p style="margin:8px 0 20px;font-size:13px;line-height:1.5;color:#475569">and ${input.undelivered.length - RECIPIENT_LIST_LIMIT} more. Open the campaign for the full list.</p>`
            : ""
        }`
      : "";

  const bodyHtml = `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#0f172a">${escapeHtml(greeting)},</p>
<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#0f172a">${escapeHtml(copy.intro)}</p>
${emailKvTable([
  { label: "Audience", valueHtml: escapeHtml(audience) },
  { label: "Period", valueHtml: escapeHtml(period) },
  { label: "Recipients", valueHtml: escapeHtml(String(input.campaign.totalRecipients)) },
  {
    label: "Sent by",
    valueHtml: escapeHtml(
      `${input.campaign.createdBy.name} (${input.campaign.createdBy.email})`,
    ),
  },
  { label: "Delivery", valueHtml: escapeHtml(delivery) },
])}
${exampleHtml}
<p style="margin:0 0 8px;font-size:13px;line-height:1.4;color:#475569;text-transform:uppercase;letter-spacing:0.04em">People who received this email (${input.delivered.length})</p>
${recipientListHtml(input.delivered)}
${undeliveredHtml}
${emailCtaButton(input.portalUrl, "Open campaign")}`;

  return brandedMail({
    to: input.to,
    subject: copy.subject,
    text: `${textParts.join("\n")}\n\n— Solektra / SAMU`,
    bodyHtml,
    preheader: copy.intro,
    eyebrow: "Broadcasts",
    headerTitle: copy.headerTitle,
  });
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

    // Configured alert emails hear about a finished send, not the queued template.
    if (event === "queued") return;

    const emails = await emailRecipients();
    if (emails.length === 0) return;

    const deliveries = await prisma.broadcastDelivery.findMany({
      where: { campaignId },
      select: {
        toEmail: true,
        subject: true,
        status: true,
        errorMessage: true,
        payload: true,
        toUser: { select: { name: true } },
      },
      orderBy: { createdAt: "asc" },
    });
    const delivered = deliveries.filter((row) => row.status === "sent");
    const undelivered = deliveries.filter(
      (row) => row.status === "failed" || row.status === "skipped",
    );
    const example = delivered[0] ?? null;
    const portalUrl = `${env.FRONTEND_ORIGIN.replace(/\/$/, "")}${href}`;

    const results = await Promise.allSettled(
      emails.map((recipient) =>
        sendMail(
          buildFinishedAlertEmail({
            to: recipient.email,
            name: recipient.name,
            campaign,
            event,
            example,
            delivered,
            undelivered,
            portalUrl,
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
