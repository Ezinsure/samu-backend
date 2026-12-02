import type { Prisma, UserRole } from "@prisma/client";
import { env } from "../../config/env.js";
import { errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { sendMail, type MailMessage } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import { isHoStaff } from "../../lib/roles.js";
import type { AuthUser } from "../../types/express.js";
import { getAdminMonthReport } from "../coa-performance/coa-performance.service.js";
import type {
  AudienceFilterInput,
  CreateBroadcastInput,
  ListBroadcastsQuery,
  ListDeliveriesQuery,
  PreviewBroadcastInput,
  ResolveAudienceInput,
} from "./broadcasts.schemas.js";
import { AUDIENCE_PRESET_KEYS } from "./broadcasts.schemas.js";

const BATCH_SIZE = 25;

export const BROADCAST_PLACEHOLDERS = [
  { key: "user_name", label: "Recipient name", example: "Alice Uwase" },
  { key: "user_email", label: "Recipient email", example: "alice@example.com" },
  { key: "user_role", label: "Role label", example: "Community Opportunity Associate" },
  {
    key: "working_district",
    label: "Working district",
    example: "Gasabo",
  },
  {
    key: "current_date",
    label: "Today’s date",
    example: "1 December 2026",
  },
  { key: "month", label: "Campaign month (YYYY-MM)", example: "2026-11" },
  {
    key: "month_label",
    label: "Campaign month (long)",
    example: "November 2026",
  },
  {
    key: "next_month_label",
    label: "Following month (long)",
    example: "December 2026",
  },
  {
    key: "overall_percent",
    label: "Overall performance %",
    example: "72",
  },
  { key: "metrics_met", label: "Targets met count", example: "4" },
  { key: "metrics_total", label: "Targets total", example: "6" },
  {
    key: "performance_summary",
    label: "Metric lines (actual/target)",
    example: "BK accounts: 8/10 (80%)",
  },
  {
    key: "dashboard_url",
    label: "Performance dashboard link",
    example: "https://app.example.com/performance",
  },
] as const;

export type BroadcastTemplateDef = {
  key: string;
  label: string;
  description: string;
  category: "performance" | "warning" | "general";
  suggestedAudience: (typeof AUDIENCE_PRESET_KEYS)[number];
  subject: string;
  body: string;
};

/**
 * Extensible catalog of starter email templates.
 * Add new entries here — `/broadcasts/meta` and the Compose UI pick them up automatically.
 */
export const BROADCAST_TEMPLATES: BroadcastTemplateDef[] = [
  {
    key: "monthly_coa_performance",
    label: "Monthly COA performance",
    description:
      "Personalized monthly attainment email with overall %, targets met, and metric breakdown.",
    category: "performance",
    suggestedAudience: "active_coas",
    subject: "Your SAMU performance for {month_label}",
    body: [
      "Hello {user_name},",
      "",
      "Here is your SAMU performance summary for {month_label}.",
      "",
      "Overall attainment: {overall_percent}%",
      "Targets met: {metrics_met}/{metrics_total}",
      "",
      "{performance_summary}",
      "",
      "Open your dashboard: {dashboard_url}",
      "",
      "If you have questions, reply to your operations contact.",
    ].join("\n"),
  },
  {
    key: "non_performance_warning",
    label: "Formal non-performance warning",
    description:
      "Solektra-style formal warning letter for COAs who failed to perform in the selected month.",
    category: "warning",
    suggestedAudience: "coa_zero_performance",
    subject: "Formal warning for non-performance — {month_label}",
    body: [
      "SOLEKTRA RWANDA LTD",
      "6th Floor, KABC Building",
      "Kigali, Rwanda",
      "",
      "Date: {current_date}",
      "",
      "To: {user_name}",
      "District: {working_district}",
      "",
      "Subject: FORMAL WARNING FOR NON-PERFORMANCE",
      "",
      "Dear {user_name},",
      "",
      "This letter serves as a formal warning regarding your failure to perform your assigned duties as a Community Opportunity Associate during {month_label}, as indicated in the performance report below:",
      "",
      "{performance_summary}",
      "",
      "Overall attainment: {overall_percent}%",
      "Targets met: {metrics_met}/{metrics_total}",
      "",
      "You are required to resume your duties immediately and demonstrate commitment to your assigned responsibilities.",
      "",
      "Please note that your performance of {next_month_label} must meet the expected targets. Failure to improve may result in further disciplinary action.",
      "",
      "Sincerely,",
      "",
      "SOLEKTRA RWANDA LTD",
    ].join("\n"),
  },
  {
    key: "blank_custom",
    label: "Blank custom email",
    description:
      "Start from an empty draft. Insert placeholders as needed, then choose any audience.",
    category: "general",
    suggestedAudience: "selected_users",
    subject: "Hello {user_name}",
    body: ["Hello {user_name},", "", ""].join("\n"),
  },
];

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

function formatNextMonthLabel(month: string): string {
  const [yRaw, mRaw] = month.split("-");
  const y = Number(yRaw);
  const m = Number(mRaw);
  if (!y || !m) return month;
  return new Date(Date.UTC(y, m, 1)).toLocaleString("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatCurrentDate(): string {
  return new Date().toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function dateVars(month: string): Record<string, string> {
  return {
    current_date: formatCurrentDate(),
    month_label: formatMonthLabel(month),
    next_month_label: formatNextMonthLabel(month),
  };
}

export const AUDIENCE_PRESETS: Array<{
  key: (typeof AUDIENCE_PRESET_KEYS)[number];
  label: string;
  description: string;
  needsMonth: boolean;
  allowsUserPick: boolean;
}> = [
  {
    key: "active_coas",
    label: "All active COAs",
    description: "Every active Community Opportunity Associate.",
    needsMonth: false,
    allowsUserPick: false,
  },
  {
    key: "coa_zero_performance",
    label: "COAs at 0% overall",
    description: "Active COAs with 0% overall attainment for the selected month.",
    needsMonth: true,
    allowsUserPick: false,
  },
  {
    key: "coa_at_risk",
    label: "COAs at risk (<40%)",
    description: "Active COAs under 40% overall for the selected month.",
    needsMonth: true,
    allowsUserPick: false,
  },
  {
    key: "active_tcs",
    label: "All active TCs",
    description: "Every active Territory Coordinator.",
    needsMonth: false,
    allowsUserPick: false,
  },
  {
    key: "all_active_users",
    label: "All active staff",
    description: "Every active SAMU user account (all roles).",
    needsMonth: false,
    allowsUserPick: false,
  },
  {
    key: "selected_users",
    label: "Selected users",
    description: "Pick specific people from the directory.",
    needsMonth: false,
    allowsUserPick: true,
  },
];

const ROLE_LABELS: Record<string, string> = {
  ADMIN: "Administrator",
  OPERATIONS_MANAGER: "Operations Manager",
  MD_VIEWER: "MD Viewer",
  TERRITORY_COORDINATOR: "Territory Coordinator",
  COMMUNITY_OPPORTUNITY_ASSOCIATE: "Community Opportunity Associate",
  AGENT: "Agent",
};

function assertHo(actor: AuthUser) {
  if (!isHoStaff(actor.role)) throw errors.forbidden();
}

function dashboardUrl() {
  return `${env.FRONTEND_ORIGIN.replace(/\/$/, "")}/performance`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderTemplate(
  template: string,
  vars: Record<string, string>,
): string {
  return template.replace(/\{([a-z0-9_]+)\}/gi, (_match, key: string) => {
    const value = vars[key];
    return value != null ? value : `{${key}}`;
  });
}

function textToHtmlEmail(subject: string, bodyText: string, to: string): MailMessage {
  const paragraphs = bodyText
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean);
  const htmlBody = paragraphs
    .map((block) => {
      const withBreaks = escapeHtml(block).replace(/\n/g, "<br/>");
      return `<p style="margin:0 0 14px;line-height:1.55">${withBreaks}</p>`;
    })
    .join("");

  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#0f172a;background:#f8fafc;padding:24px">
  <div style="background:#0b1f33;color:#fff;border-radius:12px 12px 0 0;padding:20px 24px">
    <div style="font-size:13px;letter-spacing:0.08em;text-transform:uppercase;opacity:0.8">Solektra</div>
    <div style="font-size:22px;font-weight:700;margin-top:4px">SAMU</div>
  </div>
  <div style="background:#ffffff;border:1px solid #e2e8f0;border-top:0;border-radius:0 0 12px 12px;padding:24px">
    ${htmlBody}
    <p style="margin:24px 0 0;font-size:12px;color:#64748b">— Solektra / SAMU</p>
  </div>
</div>`;

  return { to, subject, text: bodyText, html };
}

type Recipient = {
  id: string;
  name: string;
  email: string;
  role: string;
  workingDistrict?: string;
  vars: Record<string, string>;
};

type ReportRow = Awaited<
  ReturnType<typeof getAdminMonthReport>
>["rows"][number];

function varsFromReportRow(row: ReportRow, month: string): Record<string, string> {
  const summary = row.progress
    .map(
      (p) =>
        `${p.metric.label}: ${p.actual}/${p.target} (${p.percent}%)${p.met ? " ✓" : ""}`,
    )
    .join("\n");
  return {
    user_name: row.coa.name,
    user_email: row.coa.email,
    user_role: ROLE_LABELS.COMMUNITY_OPPORTUNITY_ASSOCIATE,
    working_district: row.coa.workingDistrict ?? "—",
    month,
    ...dateVars(month),
    overall_percent: String(row.overallPercent),
    metrics_met: String(row.metricsMet),
    metrics_total: String(row.metricsTotal),
    performance_summary: summary || "No metrics configured.",
    dashboard_url: dashboardUrl(),
  };
}

function varsFromUser(
  user: {
    id: string;
    name: string;
    email: string;
    role: string;
    workingDistrict: string | null;
  },
  month: string,
  performance?: ReportRow,
): Record<string, string> {
  if (performance) return varsFromReportRow(performance, month);
  return {
    user_name: user.name,
    user_email: user.email,
    user_role: ROLE_LABELS[user.role] ?? user.role,
    working_district: user.workingDistrict ?? "—",
    month,
    ...dateVars(month),
    overall_percent: "—",
    metrics_met: "—",
    metrics_total: "—",
    performance_summary: "Performance metrics are only available for COAs.",
    dashboard_url: dashboardUrl(),
  };
}

async function resolveRecipients(
  actor: AuthUser,
  month: string,
  filter: AudienceFilterInput,
): Promise<Recipient[]> {
  const reportNeeded =
    filter.preset === "active_coas" ||
    filter.preset === "coa_zero_performance" ||
    filter.preset === "coa_at_risk" ||
    filter.preset === "selected_users";

  const report = reportNeeded
    ? await getAdminMonthReport(actor, month)
    : null;
  const reportById = new Map(
    (report?.rows ?? []).map((row) => [row.coa.id, row] as const),
  );

  if (
    filter.preset === "active_coas" ||
    filter.preset === "coa_zero_performance" ||
    filter.preset === "coa_at_risk"
  ) {
    let rows = report!.rows;
    if (filter.preset === "coa_zero_performance") {
      rows = rows.filter((r) => r.overallPercent === 0);
    } else if (filter.preset === "coa_at_risk") {
      rows = rows.filter((r) => r.overallPercent < 40);
    }
    return rows.map((row) => ({
      id: row.coa.id,
      name: row.coa.name,
      email: row.coa.email,
      role: "COMMUNITY_OPPORTUNITY_ASSOCIATE",
      workingDistrict: row.coa.workingDistrict,
      vars: varsFromReportRow(row, month),
    }));
  }

  let roleFilter: UserRole[] | undefined;
  if (filter.preset === "active_tcs") {
    roleFilter = ["TERRITORY_COORDINATOR"];
  } else if (filter.preset === "all_active_users") {
    roleFilter = undefined;
  } else if (filter.preset === "selected_users") {
    const users = await prisma.user.findMany({
      where: {
        id: { in: filter.userIds ?? [] },
        status: "active",
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        workingDistrict: true,
      },
      orderBy: { name: "asc" },
    });
    return users.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      workingDistrict: u.workingDistrict ?? undefined,
      vars: varsFromUser(u, month, reportById.get(u.id)),
    }));
  }

  const users = await prisma.user.findMany({
    where: {
      status: "active",
      ...(roleFilter ? { role: { in: roleFilter } } : {}),
    },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      workingDistrict: true,
    },
    orderBy: { name: "asc" },
  });

  return users.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    workingDistrict: u.workingDistrict ?? undefined,
    vars: varsFromUser(u, month, reportById.get(u.id)),
  }));
}

function toPublicCampaign(row: {
  id: string;
  subject: string;
  bodyTemplate: string;
  templateKey: string;
  audienceFilter: Prisma.JsonValue;
  month: string;
  status: string;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  createdBy: { id: string; name: string; email: string };
}) {
  return {
    id: row.id,
    subject: row.subject,
    bodyTemplate: row.bodyTemplate,
    templateKey: row.templateKey,
    templateLabel: templateLabelFor(row.templateKey),
    audienceFilter: row.audienceFilter,
    month: row.month,
    status: row.status,
    totalRecipients: row.totalRecipients,
    sentCount: row.sentCount,
    failedCount: row.failedCount,
    skippedCount: row.skippedCount,
    startedAt: row.startedAt?.toISOString(),
    completedAt: row.completedAt?.toISOString(),
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
  };
}

export function getBroadcastMeta() {
  const defaultTemplate =
    BROADCAST_TEMPLATES.find((t) => t.key === "monthly_coa_performance") ??
    BROADCAST_TEMPLATES[0]!;
  return {
    placeholders: BROADCAST_PLACEHOLDERS,
    audiencePresets: AUDIENCE_PRESETS,
    templates: BROADCAST_TEMPLATES,
    defaultTemplateKey: defaultTemplate.key,
    /** @deprecated prefer templates[] — kept for older clients */
    defaultSubject: defaultTemplate.subject,
    defaultBody: defaultTemplate.body,
  };
}

export function templateLabelFor(key: string): string {
  return (
    BROADCAST_TEMPLATES.find((t) => t.key === key)?.label ??
    (key === "custom_draft" ? "Custom draft" : key.replace(/_/g, " "))
  );
}

export async function resolveAudience(
  input: ResolveAudienceInput,
  actor: AuthUser,
) {
  assertHo(actor);
  const recipients = await resolveRecipients(
    actor,
    input.month,
    input.audienceFilter,
  );
  return {
    count: recipients.length,
    sample: recipients.slice(0, 8).map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      role: r.role,
      workingDistrict: r.workingDistrict,
    })),
  };
}

export async function previewBroadcast(
  input: PreviewBroadcastInput,
  actor: AuthUser,
) {
  assertHo(actor);
  const filter: AudienceFilterInput = input.audienceFilter ?? {
    preset: "active_coas",
  };
  const recipients = await resolveRecipients(actor, input.month, filter);
  if (recipients.length === 0) {
    throw errors.badRequest("No recipients match this audience");
  }

  const recipient =
    (input.previewUserId
      ? recipients.find((r) => r.id === input.previewUserId)
      : undefined) ?? recipients[0]!;

  const subject = renderTemplate(input.subject, recipient.vars);
  const body = renderTemplate(input.bodyTemplate, recipient.vars);
  const mail = textToHtmlEmail(subject, body, recipient.email);

  return {
    recipient: {
      id: recipient.id,
      name: recipient.name,
      email: recipient.email,
      role: recipient.role,
      workingDistrict: recipient.workingDistrict,
    },
    audienceCount: recipients.length,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    vars: recipient.vars,
  };
}

export async function createBroadcast(
  input: CreateBroadcastInput,
  actor: AuthUser,
) {
  assertHo(actor);
  const recipients = await resolveRecipients(
    actor,
    input.month,
    input.audienceFilter,
  );
  if (recipients.length === 0) {
    throw errors.badRequest("No recipients match this audience filter");
  }

  const campaign = await prisma.$transaction(async (tx) => {
    const created = await tx.broadcastCampaign.create({
      data: {
        createdByUserId: actor.id,
        subject: input.subject.trim(),
        bodyTemplate: input.bodyTemplate.trim(),
        templateKey: input.templateKey ?? "monthly_coa_performance",
        audienceFilter: input.audienceFilter as Prisma.InputJsonValue,
        month: input.month,
        status: "queued",
        totalRecipients: recipients.length,
      },
    });

    for (const recipient of recipients) {
      const subject = renderTemplate(input.subject, recipient.vars);
      const body = renderTemplate(input.bodyTemplate, recipient.vars);
      await tx.broadcastDelivery.create({
        data: {
          campaignId: created.id,
          toUserId: recipient.id,
          toEmail: recipient.email,
          channel: "email",
          subject,
          payload: {
            vars: recipient.vars,
            body,
            recipientName: recipient.name,
            recipientRole: recipient.role,
          } as Prisma.InputJsonValue,
          status: "pending",
        },
      });
    }

    return created;
  });

  if (input.sendNow !== false) {
    void processCampaign(campaign.id).catch((err) => {
      logger.error(
        { err, campaignId: campaign.id },
        "Broadcast processing failed",
      );
    });
  }

  const full = await prisma.broadcastCampaign.findUniqueOrThrow({
    where: { id: campaign.id },
    include: {
      createdBy: { select: { id: true, name: true, email: true } },
    },
  });
  return toPublicCampaign(full);
}

export async function listBroadcasts(
  query: ListBroadcastsQuery,
  actor: AuthUser,
) {
  assertHo(actor);
  const [total, rows] = await Promise.all([
    prisma.broadcastCampaign.count(),
    prisma.broadcastCampaign.findMany({
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);
  return {
    data: rows.map(toPublicCampaign),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}

export async function getBroadcast(id: string, actor: AuthUser) {
  assertHo(actor);
  const row = await prisma.broadcastCampaign.findUnique({
    where: { id },
    include: {
      createdBy: { select: { id: true, name: true, email: true } },
    },
  });
  if (!row) throw errors.notFound("Campaign not found");
  return toPublicCampaign(row);
}

export async function listDeliveries(
  campaignId: string,
  query: ListDeliveriesQuery,
  actor: AuthUser,
) {
  assertHo(actor);
  const campaign = await prisma.broadcastCampaign.findUnique({
    where: { id: campaignId },
    select: { id: true },
  });
  if (!campaign) throw errors.notFound("Campaign not found");

  const where = { campaignId };
  const [total, rows] = await Promise.all([
    prisma.broadcastDelivery.count({ where }),
    prisma.broadcastDelivery.findMany({
      where,
      select: {
        id: true,
        toEmail: true,
        subject: true,
        status: true,
        attempts: true,
        errorMessage: true,
        sentAt: true,
        payload: true,
        toUser: { select: { id: true, name: true, role: true } },
      },
      orderBy: { createdAt: "asc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);

  return {
    data: rows.map((d) => {
      const payload =
        d.payload && typeof d.payload === "object" && !Array.isArray(d.payload)
          ? (d.payload as Record<string, unknown>)
          : {};
      return {
        id: d.id,
        toEmail: d.toEmail,
        subject: d.subject,
        status: d.status,
        attempts: d.attempts,
        errorMessage: d.errorMessage ?? undefined,
        sentAt: d.sentAt?.toISOString(),
        toUser: d.toUser,
        body:
          typeof payload.body === "string" ? payload.body : undefined,
        recipientRole:
          typeof payload.recipientRole === "string"
            ? payload.recipientRole
            : d.toUser.role,
      };
    }),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}

export async function processCampaign(campaignId: string) {
  const campaign = await prisma.broadcastCampaign.findUnique({
    where: { id: campaignId },
  });
  if (!campaign) return;
  if (campaign.status === "completed" || campaign.status === "cancelled") {
    return;
  }

  await prisma.broadcastCampaign.update({
    where: { id: campaignId },
    data: {
      status: "processing",
      startedAt: campaign.startedAt ?? new Date(),
    },
  });

  let processed = 0;
  for (;;) {
    const batch = await prisma.broadcastDelivery.findMany({
      where: { campaignId, status: "pending" },
      take: BATCH_SIZE,
      orderBy: { createdAt: "asc" },
    });
    if (batch.length === 0) break;

    for (const delivery of batch) {
      await prisma.broadcastDelivery.update({
        where: { id: delivery.id },
        data: { status: "sending", attempts: { increment: 1 } },
      });

      const payload =
        delivery.payload &&
        typeof delivery.payload === "object" &&
        !Array.isArray(delivery.payload)
          ? (delivery.payload as Record<string, unknown>)
          : {};
      const body =
        typeof payload.body === "string"
          ? payload.body
          : renderTemplate(
              campaign.bodyTemplate,
              (payload.vars as Record<string, string> | undefined) ?? {},
            );

      try {
        const mail = textToHtmlEmail(
          delivery.subject,
          body,
          delivery.toEmail,
        );
        const result = await sendMail(mail);
        if (!result.delivered) {
          await prisma.broadcastDelivery.update({
            where: { id: delivery.id },
            data: {
              status: "skipped",
              errorMessage: "Email provider not configured",
              sentAt: new Date(),
            },
          });
          await prisma.broadcastCampaign.update({
            where: { id: campaignId },
            data: { skippedCount: { increment: 1 } },
          });
        } else {
          await prisma.broadcastDelivery.update({
            where: { id: delivery.id },
            data: { status: "sent", sentAt: new Date(), errorMessage: null },
          });
          await prisma.broadcastCampaign.update({
            where: { id: campaignId },
            data: { sentCount: { increment: 1 } },
          });
        }
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Failed to send email";
        await prisma.broadcastDelivery.update({
          where: { id: delivery.id },
          data: { status: "failed", errorMessage: message },
        });
        await prisma.broadcastCampaign.update({
          where: { id: campaignId },
          data: { failedCount: { increment: 1 } },
        });
        logger.warn(
          { err, deliveryId: delivery.id, campaignId },
          "Broadcast delivery failed",
        );
      }
      processed += 1;
    }
  }

  const remaining = await prisma.broadcastDelivery.count({
    where: { campaignId, status: "pending" },
  });
  await prisma.broadcastCampaign.update({
    where: { id: campaignId },
    data: {
      status: remaining === 0 ? "completed" : "processing",
      completedAt: remaining === 0 ? new Date() : null,
    },
  });

  logger.info({ campaignId, processed }, "Broadcast batch finished");
}

export async function listSelectableUsers(actor: AuthUser) {
  assertHo(actor);
  const rows = await prisma.user.findMany({
    where: { status: "active" },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      workingDistrict: true,
    },
    orderBy: [{ role: "asc" }, { name: "asc" }],
    take: 500,
  });
  return rows.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    roleLabel: ROLE_LABELS[u.role] ?? u.role,
    workingDistrict: u.workingDistrict ?? undefined,
  }));
}
