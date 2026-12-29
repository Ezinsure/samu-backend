import type { Prisma } from "@prisma/client";
import { env } from "../../config/env.js";
import { writeAuditLog } from "../../lib/audit.js";
import { errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import {
  brandedTextEmail,
  emailStyledFraction,
  emailStyledPercent,
} from "../../lib/email-templates.js";
import {
  HOLIDAY_HEADER_ALT,
  HOLIDAY_HEADER_CID,
  HOLIDAY_HEADER_CONTENT_TYPE,
  HOLIDAY_HEADER_FILE_NAME,
  holidayHeaderDataUrl,
  loadHolidayHeaderImage,
} from "../../lib/holiday-header.js";
import { sendMail, type MailAttachment } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import { isHoStaff, isIremboPartner } from "../../lib/roles.js";
import { normalizeBroadcastNotifyEmails } from "../../lib/settings.js";
import {
  getObjectBuffer,
  uploadBroadcastAttachment,
} from "../../lib/storage.js";
import type { AuthUser } from "../../types/express.js";
import { loadCoaMonthReport } from "../coa-performance/coa-performance.service.js";
import {
  notifyBroadcastCcSummary,
  notifyBroadcastLifecycle,
} from "./broadcast-alerts.js";
import {
  listAudiencePresetMeta,
  resolveAudienceUsers,
} from "./broadcast-audience.registry.js";
import {
  formatWeekLabel,
  type BroadcastPeriodType,
} from "./broadcast-period.js";
import type {
  AudienceFilterInput,
  CreateBroadcastInput,
  ListBroadcastsQuery,
  ListDeliveriesQuery,
  PreviewBroadcastInput,
  ResolveAudienceInput,
} from "./broadcasts.schemas.js";
import {
  AUDIENCE_PRESET_KEYS,
  IREMBO_AUDIENCE_PRESET_KEYS,
  IREMBO_TEMPLATE_KEYS,
} from "./broadcasts.schemas.js";

const BATCH_SIZE = 25;
const MAX_BROADCAST_ATTACHMENTS = 5;
const MAX_BROADCAST_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const ALLOWED_BROADCAST_ATTACHMENT_MIME = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const HEADER_IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);

type HeaderImageMode = "none" | "holiday" | "custom";

type ResolvedHeaderImage = {
  mode: HeaderImageMode;
  attachmentId?: string;
  htmlSrc: string;
  alt: string;
  mailAttachment?: MailAttachment;
};

export const BROADCAST_PLACEHOLDERS = [
  { key: "user_name", label: "Recipient name", example: "Alice Uwase" },
  { key: "user_email", label: "Recipient email", example: "alice@example.com" },
  { key: "user_phone", label: "Recipient phone", example: "+250780000000" },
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
    key: "week",
    label: "Campaign week (YYYY-Www)",
    example: "2026-W49",
  },
  {
    key: "week_label",
    label: "Campaign week (long)",
    example: "Week 49 · 30 Nov – 6 Dec 2026",
  },
  {
    key: "period_label",
    label: "Selected period label (month or week)",
    example: "November 2026",
  },
  {
    key: "overall_percent",
    label: "Overall performance % (plain)",
    example: "72",
  },
  {
    key: "overall_percent_styled",
    label: "Overall % (green / amber / red in HTML)",
    example: "72%",
  },
  { key: "metrics_met", label: "Targets met count", example: "4" },
  { key: "metrics_total", label: "Targets total", example: "6" },
  {
    key: "targets_met_styled",
    label: "Targets met/total (colored in HTML)",
    example: "4/6",
  },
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
    suggestedAudience: "coa_positive_performance",
    subject: "Your {user_role} performance for {month_label}",
    body: [
      "Hello {user_name},",
      "",
      "Here is your {user_role} performance summary for {month_label}.",
      "",
      "**Overall attainment:** {overall_percent_styled}",
      "**Targets met:** {targets_met_styled}",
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
      "**Subject: FORMAL WARNING FOR NON-PERFORMANCE**",
      "",
      "Dear {user_name},",
      "",
      "This letter serves as a formal warning regarding your failure to perform your assigned duties as a Community Opportunity Associate during {month_label}, as indicated in the performance report below:",
      "",
      "{performance_summary}",
      "",
      "**Overall attainment:** {overall_percent_styled}",
      "**Targets met:** {targets_met_styled}",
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
    key: "weekly_performance_reminder",
    label: "Weekly performance reminder",
    description:
      "Mid-cycle nudge for active COAs. Pick a week as the period; attainment still uses that week’s calendar month.",
    category: "general",
    suggestedAudience: "coa_positive_performance",
    subject: "Weekly reminder — your {user_role} progress ({week_label})",
    body: [
      "Hello {user_name},",
      "",
      "This is your weekly reminder for {week_label}.",
      "",
      "Here is your {user_role} progress for {month_label} so far:",
      "",
      "**Overall attainment:** {overall_percent_styled}",
      "**Targets met:** {targets_met_styled}",
      "",
      "{performance_summary}",
      "",
      "Keep logging evidence this week. Open your dashboard: {dashboard_url}",
      "",
      "If you have questions, reply to your operations contact.",
    ].join("\n"),
  },
  {
    key: "holiday_agent",
    label: "Holiday note — Agent",
    description:
      "Personal year-end thank-you for one agent. Thanks them for effort without overstating results.",
    category: "general",
    suggestedAudience: "certified_agents",
    subject: "Thank you, {user_name}",
    body: [
      "Dear {user_name},",
      "",
      "As this year comes to a close, I wanted to thank you personally for the work you put in.",
      "",
      "Field work is rarely simple. You gave your time, your effort, and your attention to the responsibilities in front of you. Whatever the results looked like, that effort matters, and it is appreciated.",
      "",
      "I hope the festive season gives you room to rest and to be with the people close to you.",
      "",
      "The year ahead is a fresh start. Please take an honest look at how you worked this year, and choose one way to grow: in discipline, in follow-through, or in how you show up each day. You do not need a perfect year behind you to do better in the year coming. Small, steady improvement is enough.",
      "",
      "Thank you again, {user_name}. Wishing you a peaceful holiday and a New Year in which you become stronger than you were this year.",
      "",
      "Warm regards,",
      "Solektra",
    ].join("\n"),
  },
  {
    key: "holiday_coa",
    label: "Holiday note — COA",
    description:
      "Personal year-end thank-you for one COA. Honest about mixed results, with a call to raise their own standard.",
    category: "general",
    suggestedAudience: "active_coas",
    subject: "A personal thank-you, {user_name}",
    body: [
      "Dear {user_name},",
      "",
      "I wanted to write to you directly as this year ends.",
      "",
      "Thank you for the effort you gave to your work. The role asks for consistency, patience, and ownership, and you carried those responsibilities through the year. I will not pretend every month was easy or every target was met. What I can say with sincerity is that your work and your effort are seen.",
      "",
      "Please use this festive season to rest and reset.",
      "",
      "In the coming year, I encourage you to raise your own standard. Look honestly at what went well and what needs more care. Choose one area to improve, and work at it steadily. Progress begins with that personal decision, long before it appears in results.",
      "",
      "Thank you, {user_name}. Wishing you a peaceful holiday and a New Year in which you do better than you did this year.",
      "",
      "Warm regards,",
      "Solektra",
    ].join("\n"),
  },
  {
    key: "holiday_tc",
    label: "Holiday note — Territory Coordinator",
    description:
      "Personal year-end thank-you for one Territory Coordinator. Appreciates effort and asks them to grow first as a person.",
    category: "general",
    suggestedAudience: "active_tcs",
    subject: "Thank you for your work this year, {user_name}",
    body: [
      "Dear {user_name},",
      "",
      "As the year closes, I wanted to thank you personally.",
      "",
      "Coordinating a territory asks for patience, judgment, and steady follow-through. You gave time and effort to that responsibility. I will not overstate the year. Some things went well, and some things can be done better. What I want you to hear clearly is this: your effort is appreciated.",
      "",
      "I hope the festive season gives you real rest.",
      "",
      "For the year ahead, I encourage you to grow first as a person, then as a leader. Reflect honestly on how you worked this year, and choose one area to strengthen, whether that is consistency, communication, or how you support the people around you. A better year starts with that decision.",
      "",
      "Thank you, {user_name}. Wishing you a peaceful holiday and a New Year in which you lead and work better than you did this year.",
      "",
      "Warm regards,",
      "Solektra",
    ].join("\n"),
  },
  {
    key: "blank_custom",
    label: "Blank custom email",
    description:
      "Start from an empty draft. Insert placeholders as needed, then choose any audience.",
    category: "general",
    suggestedAudience: "active_admins",
    subject: "Hello {user_name}",
    body: ["Hello {user_name},", "", ""].join("\n"),
  },
];

const IREMBO_AUDIENCE_PRESET_SET = new Set<string>(IREMBO_AUDIENCE_PRESET_KEYS);
const IREMBO_TEMPLATE_SET = new Set<string>(IREMBO_TEMPLATE_KEYS);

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

function dateVars(
  month: string,
  opts?: { week?: string; periodType?: BroadcastPeriodType },
): Record<string, string> {
  const monthLabel = formatMonthLabel(month);
  const weekLabel = opts?.week ? formatWeekLabel(opts.week) : "";
  return {
    current_date: formatCurrentDate(),
    month,
    month_label: monthLabel,
    next_month_label: formatNextMonthLabel(month),
    week: opts?.week ?? "",
    week_label: weekLabel,
    period_label:
      opts?.periodType === "week" && weekLabel ? weekLabel : monthLabel,
  };
}

type PeriodContext = {
  month: string;
  periodType: BroadcastPeriodType;
  week?: string;
};

/** Meta from the audience registry (scalable filter source of truth). */
export const AUDIENCE_PRESETS = listAudiencePresetMeta();

const ROLE_LABELS: Record<string, string> = {
  ADMIN: "Administrator",
  OPERATIONS_MANAGER: "Operations Manager",
  MD_VIEWER: "MD Viewer",
  IREMBO_PARTNER: "Irembo Partner",
  TERRITORY_COORDINATOR: "Territory Coordinator",
  COMMUNITY_OPPORTUNITY_ASSOCIATE: "Community Opportunity Associate",
  AGENT: "Agent",
};

function assertBroadcastAccess(actor: AuthUser) {
  if (!isHoStaff(actor.role) && !isIremboPartner(actor.role)) {
    throw errors.forbidden();
  }
}

function assertIremboBroadcastGuardrails(
  actor: AuthUser,
  opts: { audiencePreset?: string; templateKey?: string },
) {
  if (!isIremboPartner(actor.role)) return;
  if (
    opts.audiencePreset &&
    !IREMBO_AUDIENCE_PRESET_SET.has(opts.audiencePreset)
  ) {
    throw errors.forbidden(
      "Irembo partners may only message active Admins or certified agents",
    );
  }
  if (opts.templateKey && !IREMBO_TEMPLATE_SET.has(opts.templateKey)) {
    throw errors.forbidden(
      "Irembo partners may only use the blank custom email template",
    );
  }
}

/** Irembo partners only see campaigns they created; HO staff see all. */
function campaignScopeWhere(
  actor: AuthUser,
): Prisma.BroadcastCampaignWhereInput {
  if (isIremboPartner(actor.role)) {
    return { createdByUserId: actor.id };
  }
  return {};
}

async function requireVisibleCampaign(id: string, actor: AuthUser) {
  const row = await prisma.broadcastCampaign.findFirst({
    where: { id, ...campaignScopeWhere(actor) },
    select: {
      id: true,
      subject: true,
      bodyTemplate: true,
      ccEmailsJson: true,
      ccSampleSentAt: true,
    },
  });
  if (!row) throw errors.notFound("Campaign not found");
  return row;
}

function dashboardUrl() {
  return `${env.FRONTEND_ORIGIN.replace(/\/$/, "")}/performance`;
}

function phoneLabel(phone?: string | null): string {
  const value = phone?.trim();
  return value ? value : "—";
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

type Recipient = {
  id: string;
  name: string;
  email: string;
  role: string;
  workingDistrict?: string;
  vars: Record<string, string>;
};

type ReportRow = Awaited<
  ReturnType<typeof loadCoaMonthReport>
>["rows"][number];

function varsFromReportRow(
  row: ReportRow,
  period: PeriodContext,
): Record<string, string> {
  const summary = row.progress
    .map(
      (p) =>
        `${p.metric.label}: ${p.actual}/${p.target} (${p.percent}%)${p.met ? " ✓" : ""}`,
    )
    .join("\n");
  return {
    user_name: row.coa.name,
    user_email: row.coa.email,
    user_phone: phoneLabel(row.coa.phone),
    user_role: ROLE_LABELS.COMMUNITY_OPPORTUNITY_ASSOCIATE,
    working_district: row.coa.workingDistrict ?? "—",
    ...dateVars(period.month, period),
    overall_percent: String(row.overallPercent),
    overall_percent_styled: emailStyledPercent(row.overallPercent),
    metrics_met: String(row.metricsMet),
    metrics_total: String(row.metricsTotal),
    targets_met_styled: emailStyledFraction(
      row.metricsMet,
      row.metricsTotal,
    ),
    performance_summary: summary || "No metrics configured.",
    dashboard_url: dashboardUrl(),
  };
}

function varsFromUser(
  user: {
    id: string;
    name: string;
    email: string;
    phone?: string | null;
    role: string;
    workingDistrict: string | null;
  },
  period: PeriodContext,
  performance?: ReportRow,
): Record<string, string> {
  if (performance) {
    return {
      ...varsFromReportRow(performance, period),
      user_phone: phoneLabel(user.phone ?? performance.coa.phone),
    };
  }
  return {
    user_name: user.name,
    user_email: user.email,
    user_phone: phoneLabel(user.phone),
    user_role: ROLE_LABELS[user.role] ?? user.role,
    working_district: user.workingDistrict ?? "—",
    ...dateVars(period.month, period),
    overall_percent: "—",
    overall_percent_styled: "—",
    metrics_met: "—",
    metrics_total: "—",
    targets_met_styled: "—",
    performance_summary: "Performance metrics are only available for COAs.",
    dashboard_url: dashboardUrl(),
  };
}

async function resolveRecipients(
  actor: AuthUser,
  period: PeriodContext,
  filter: AudienceFilterInput,
): Promise<Recipient[]> {
  const users = await resolveAudienceUsers(actor, period.month, filter);
  return users.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    workingDistrict: u.workingDistrict,
    vars: varsFromUser(
      {
        id: u.id,
        name: u.name,
        email: u.email,
        phone: u.phone ?? null,
        role: u.role,
        workingDistrict: u.workingDistrict ?? null,
      },
      period,
      u.performance,
    ),
  }));
}

function periodFromInput(input: {
  month: string;
  periodType?: BroadcastPeriodType;
  week?: string;
}): PeriodContext {
  return {
    month: input.month,
    periodType: input.periodType ?? "month",
    week: input.week,
  };
}

function toPublicAttachment(row: {
  id: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  createdAt: Date;
}) {
  return {
    id: row.id,
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
  };
}

function normalizeHeaderImageMode(value: string | null | undefined): HeaderImageMode {
  if (value === "holiday" || value === "custom") return value;
  return "none";
}

function toPublicCampaign(row: {
  id: string;
  subject: string;
  bodyTemplate: string;
  templateKey: string;
  audienceFilter: Prisma.JsonValue;
  month: string;
  periodType?: string;
  week?: string | null;
  headerImageMode?: string | null;
  headerImageAttachmentId?: string | null;
  ccEmailsJson?: Prisma.JsonValue;
  status: string;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  createdBy: { id: string; name: string; email: string };
  attachments?: Array<{
    id: string;
    fileName: string;
    contentType: string;
    sizeBytes: number;
    createdAt: Date;
  }>;
}) {
  const headerImageMode = normalizeHeaderImageMode(row.headerImageMode);
  const headerAttachment =
    headerImageMode === "custom" && row.headerImageAttachmentId
      ? (row.attachments ?? []).find((a) => a.id === row.headerImageAttachmentId)
      : undefined;
  return {
    id: row.id,
    subject: row.subject,
    bodyTemplate: row.bodyTemplate,
    templateKey: row.templateKey,
    templateLabel: templateLabelFor(row.templateKey),
    audienceFilter: row.audienceFilter,
    month: row.month,
    periodType: (row.periodType as BroadcastPeriodType) || "month",
    week: row.week ?? undefined,
    headerImageMode,
    headerImage: headerAttachment
      ? toPublicAttachment(headerAttachment)
      : undefined,
    ccEmails: normalizeBroadcastNotifyEmails(row.ccEmailsJson),
    status: row.status,
    totalRecipients: row.totalRecipients,
    sentCount: row.sentCount,
    failedCount: row.failedCount,
    skippedCount: row.skippedCount,
    startedAt: row.startedAt?.toISOString(),
    completedAt: row.completedAt?.toISOString(),
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    attachments: (row.attachments ?? [])
      .filter((a) => a.id !== row.headerImageAttachmentId)
      .map(toPublicAttachment),
  };
}

async function resolveHeaderImage(opts: {
  mode: HeaderImageMode;
  headerImageId?: string;
  actor: AuthUser;
  /** Preview embeds a data URL; send uses an inline CID attachment. */
  forPreview: boolean;
  /** When sending, the custom header is already linked to the campaign. */
  campaignId?: string;
}): Promise<ResolvedHeaderImage | null> {
  if (opts.mode === "none") return null;

  if (opts.mode === "holiday") {
    const buffer = loadHolidayHeaderImage();
    return {
      mode: "holiday",
      htmlSrc: opts.forPreview
        ? holidayHeaderDataUrl()
        : `cid:${HOLIDAY_HEADER_CID}`,
      alt: HOLIDAY_HEADER_ALT,
      mailAttachment: opts.forPreview
        ? undefined
        : {
            filename: HOLIDAY_HEADER_FILE_NAME,
            content: buffer,
            contentType: HOLIDAY_HEADER_CONTENT_TYPE,
            contentId: HOLIDAY_HEADER_CID,
          },
    };
  }

  if (!opts.headerImageId) {
    throw errors.badRequest("Upload a header image before using a custom banner");
  }

  const attachment = await prisma.broadcastAttachment.findFirst({
    where: {
      id: opts.headerImageId,
      uploadedByUserId: opts.actor.id,
      ...(opts.campaignId
        ? { campaignId: opts.campaignId }
        : { campaignId: null }),
    },
  });
  if (!attachment) {
    throw errors.badRequest("Header image is missing or already linked");
  }
  if (!HEADER_IMAGE_MIME.has(attachment.contentType)) {
    throw errors.badRequest("Header image must be a JPEG, PNG, or WebP file");
  }

  const buffer = await getObjectBuffer(attachment.storageKey);
  return {
    mode: "custom",
    attachmentId: attachment.id,
    htmlSrc: opts.forPreview
      ? `data:${attachment.contentType};base64,${buffer.toString("base64")}`
      : `cid:${HOLIDAY_HEADER_CID}`,
    alt: attachment.fileName,
    mailAttachment: opts.forPreview
      ? undefined
      : {
          filename: attachment.fileName,
          content: buffer,
          contentType: attachment.contentType,
          contentId: HOLIDAY_HEADER_CID,
        },
  };
}

export async function uploadAttachment(
  file: {
    originalname: string;
    mimetype: string;
    size: number;
    buffer: Buffer;
  },
  actor: AuthUser,
) {
  assertBroadcastAccess(actor);
  if (!ALLOWED_BROADCAST_ATTACHMENT_MIME.has(file.mimetype)) {
    throw errors.badRequest(
      "Only PDF or image files (JPEG, PNG, WebP) are allowed",
    );
  }
  if (file.size <= 0 || file.size > MAX_BROADCAST_ATTACHMENT_BYTES) {
    throw errors.badRequest("Each attachment must be between 1 byte and 10 MB");
  }

  const uploaded = await uploadBroadcastAttachment({
    uploaderUserId: actor.id,
    fileName: file.originalname || "attachment",
    contentType: file.mimetype,
    body: file.buffer,
  });

  const row = await prisma.broadcastAttachment.create({
    data: {
      uploadedByUserId: actor.id,
      storageKey: uploaded.storageKey,
      fileName: file.originalname || "attachment",
      contentType: uploaded.contentType,
      sizeBytes: uploaded.sizeBytes,
    },
  });

  return toPublicAttachment(row);
}

export function getBroadcastMeta(actor?: AuthUser) {
  const irembo = actor ? isIremboPartner(actor.role) : false;
  const templates = irembo
    ? BROADCAST_TEMPLATES.filter((t) => IREMBO_TEMPLATE_SET.has(t.key))
    : BROADCAST_TEMPLATES;
  const audiencePresets = irembo
    ? listAudiencePresetMeta().filter((p) =>
        IREMBO_AUDIENCE_PRESET_SET.has(p.key),
      )
    : listAudiencePresetMeta();
  const defaultTemplate =
    (irembo
      ? templates.find((t) => t.key === "blank_custom")
      : templates.find((t) => t.key === "monthly_coa_performance")) ??
    templates[0]!;
  return {
    placeholders: BROADCAST_PLACEHOLDERS,
    audiencePresets,
    templates,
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
  assertBroadcastAccess(actor);
  assertIremboBroadcastGuardrails(actor, {
    audiencePreset: input.audienceFilter.preset,
  });
  const recipients = await resolveRecipients(
    actor,
    periodFromInput(input),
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
  assertBroadcastAccess(actor);
  const filter: AudienceFilterInput = input.audienceFilter ?? {
    preset: isIremboPartner(actor.role) ? "active_admins" : "active_coas",
  };
  assertIremboBroadcastGuardrails(actor, {
    audiencePreset: filter.preset,
  });
  const recipients = await resolveRecipients(
    actor,
    periodFromInput(input),
    filter,
  );
  if (recipients.length === 0) {
    throw errors.badRequest("No recipients match this audience");
  }

  const recipient =
    (input.previewUserId
      ? recipients.find((r) => r.id === input.previewUserId)
      : undefined) ?? recipients[0]!;

  const subject = renderTemplate(input.subject, recipient.vars);
  const body = renderTemplate(input.bodyTemplate, recipient.vars);
  const header = await resolveHeaderImage({
    mode: input.headerImageMode ?? "none",
    headerImageId: input.headerImageId,
    actor,
    forPreview: true,
  });
  const mail = brandedTextEmail({
    to: recipient.email,
    subject,
    bodyText: body,
    eyebrow: "Official correspondence",
    headerImage: header
      ? { src: header.htmlSrc, alt: header.alt }
      : undefined,
  });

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
  assertBroadcastAccess(actor);
  const templateKey = input.templateKey ?? "monthly_coa_performance";
  assertIremboBroadcastGuardrails(actor, {
    audiencePreset: input.audienceFilter.preset,
    templateKey,
  });
  const period = periodFromInput(input);
  const recipients = await resolveRecipients(
    actor,
    period,
    input.audienceFilter,
  );
  if (recipients.length === 0) {
    throw errors.badRequest("No recipients match this audience filter");
  }

  const attachmentIds = [...new Set(input.attachmentIds ?? [])];
  if (attachmentIds.length > MAX_BROADCAST_ATTACHMENTS) {
    throw errors.badRequest(
      `At most ${MAX_BROADCAST_ATTACHMENTS} attachments are allowed`,
    );
  }

  const headerMode = input.headerImageMode ?? "none";
  const header = await resolveHeaderImage({
    mode: headerMode,
    headerImageId: input.headerImageId,
    actor,
    forPreview: true,
  });
  if (header?.attachmentId && attachmentIds.includes(header.attachmentId)) {
    throw errors.badRequest(
      "The header image cannot also be used as a regular attachment",
    );
  }
  const linkIds = [
    ...attachmentIds,
    ...(header?.attachmentId ? [header.attachmentId] : []),
  ];
  const ccEmails = normalizeBroadcastNotifyEmails(input.ccEmails ?? []);

  const campaign = await prisma.$transaction(async (tx) => {
    if (linkIds.length > 0) {
      const attachments = await tx.broadcastAttachment.findMany({
        where: {
          id: { in: linkIds },
          uploadedByUserId: actor.id,
          campaignId: null,
        },
      });
      if (attachments.length !== linkIds.length) {
        throw errors.badRequest(
          "One or more attachments are missing or already linked",
        );
      }
    }

    const created = await tx.broadcastCampaign.create({
      data: {
        createdByUserId: actor.id,
        subject: input.subject.trim(),
        bodyTemplate: input.bodyTemplate.trim(),
        templateKey,
        audienceFilter: input.audienceFilter as Prisma.InputJsonValue,
        month: period.month,
        periodType: period.periodType,
        week: period.week ?? null,
        headerImageMode: headerMode === "none" ? null : headerMode,
        headerImageAttachmentId: header?.attachmentId ?? null,
        ccEmailsJson: ccEmails,
        status: "queued",
        totalRecipients: recipients.length,
      },
    });

    if (linkIds.length > 0) {
      await tx.broadcastAttachment.updateMany({
        where: {
          id: { in: linkIds },
          uploadedByUserId: actor.id,
          campaignId: null,
        },
        data: { campaignId: created.id },
      });
    }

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
      attachments: {
        select: {
          id: true,
          fileName: true,
          contentType: true,
          sizeBytes: true,
          createdAt: true,
        },
      },
    },
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "broadcast.created",
    objectType: "BroadcastCampaign",
    objectId: campaign.id,
    summary: `${actor.name} queued broadcast "${full.subject}" to ${full.totalRecipients} recipients`,
  });

  void notifyBroadcastLifecycle(campaign.id, "queued");

  return toPublicCampaign(full);
}

export async function listBroadcasts(
  query: ListBroadcastsQuery,
  actor: AuthUser,
) {
  assertBroadcastAccess(actor);
  const where = campaignScopeWhere(actor);
  const [total, rows] = await Promise.all([
    prisma.broadcastCampaign.count({ where }),
    prisma.broadcastCampaign.findMany({
      where,
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        attachments: {
          select: {
            id: true,
            fileName: true,
            contentType: true,
            sizeBytes: true,
            createdAt: true,
          },
        },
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
  assertBroadcastAccess(actor);
  const row = await prisma.broadcastCampaign.findFirst({
    where: { id, ...campaignScopeWhere(actor) },
    include: {
      createdBy: { select: { id: true, name: true, email: true } },
      attachments: {
        select: {
          id: true,
          fileName: true,
          contentType: true,
          sizeBytes: true,
          createdAt: true,
        },
      },
    },
  });
  if (!row) throw errors.notFound("Campaign not found");
  return toPublicCampaign(row);
}

function mapDeliveryRow(d: {
  id: string;
  toEmail: string;
  subject: string;
  status: string;
  attempts: number;
  errorMessage: string | null;
  sentAt: Date | null;
  payload: unknown;
  toUser: { id: string; name: string; role: string };
}) {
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
    body: typeof payload.body === "string" ? payload.body : undefined,
    recipientRole:
      typeof payload.recipientRole === "string"
        ? payload.recipientRole
        : d.toUser.role,
  };
}

export async function listDeliveries(
  campaignId: string,
  query: ListDeliveriesQuery,
  actor: AuthUser,
) {
  assertBroadcastAccess(actor);
  await requireVisibleCampaign(campaignId, actor);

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
    data: rows.map(mapDeliveryRow),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}

/** CSV of every delivery for a campaign (name, email, subject, full content, status, date). */
export async function exportDeliveriesCsv(
  campaignId: string,
  actor: AuthUser,
): Promise<{ filename: string; csv: string }> {
  assertBroadcastAccess(actor);
  const campaign = await requireVisibleCampaign(campaignId, actor);

  const rows = await prisma.broadcastDelivery.findMany({
    where: { campaignId },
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
    take: 20_000,
  });

  const ccEmails = normalizeBroadcastNotifyEmails(campaign.ccEmailsJson);
  const usesSampleCc = Boolean(campaign.ccSampleSentAt);
  const header = [
    "name",
    "email",
    "cc",
    "subject",
    "content",
    "status",
    "sentAt",
    "errorMessage",
  ].join(",");

  const escape = (value: string | number | undefined | null) => {
    const raw = value == null ? "" : String(value);
    if (/[",\n\r]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`;
    return raw;
  };

  const lines = rows.map((row) => {
    const mapped = mapDeliveryRow(row);
    const payload =
      row.payload &&
      typeof row.payload === "object" &&
      !Array.isArray(row.payload)
        ? (row.payload as Record<string, unknown>)
        : {};
    const vars =
      payload.vars &&
      typeof payload.vars === "object" &&
      !Array.isArray(payload.vars)
        ? (payload.vars as Record<string, string>)
        : {};
    // Prefer stored personalized body; otherwise re-render the full campaign template.
    const fullBody =
      (typeof mapped.body === "string" && mapped.body.trim()
        ? mapped.body
        : null) ??
      (Object.keys(vars).length
        ? renderTemplate(campaign.bodyTemplate, vars)
        : campaign.bodyTemplate);

    const storedCc = Array.isArray(payload.ccApplied)
      ? payload.ccApplied.filter((email): email is string => typeof email === "string")
      : null;
    const ccForRecipient =
      storedCc ??
      // Campaigns sent before sample tracking still recorded CC on every delivered email.
      (!usesSampleCc && ccEmails.length > 0 && mapped.status === "sent"
        ? ccEmails.filter(
            (email) => email !== mapped.toEmail.trim().toLowerCase(),
          )
        : []);
    return [
      escape(mapped.toUser.name),
      escape(mapped.toEmail),
      escape(ccForRecipient.join("; ")),
      escape(mapped.subject),
      escape(fullBody),
      escape(mapped.status),
      escape(mapped.sentAt),
      escape(mapped.errorMessage),
    ].join(",");
  });

  const safeName = campaign.subject
    .replace(/[^a-zA-Z0-9-_]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return {
    filename: `broadcast-${safeName || campaign.id}-deliveries.csv`,
    // BOM helps Excel keep UTF-8 and multiline quoted cells intact.
    csv: `\uFEFF${header}\n${lines.join("\n")}\n`,
  };
}

export async function processCampaign(campaignId: string) {
  const campaign = await prisma.broadcastCampaign.findUnique({
    where: { id: campaignId },
    include: {
      attachments: {
        select: {
          id: true,
          storageKey: true,
          fileName: true,
          contentType: true,
        },
      },
    },
  });
  if (!campaign) return;
  if (campaign.status === "cancelled") {
    return;
  }
  if (campaign.status === "completed") {
    if (!campaign.ccSummarySentAt) {
      void notifyBroadcastCcSummary(campaignId);
    }
    return;
  }

  await prisma.broadcastCampaign.update({
    where: { id: campaignId },
    data: {
      status: "processing",
      startedAt: campaign.startedAt ?? new Date(),
    },
  });

  const headerMode = normalizeHeaderImageMode(campaign.headerImageMode);
  const headerAttachment =
    headerMode === "custom" && campaign.headerImageAttachmentId
      ? campaign.attachments.find(
          (att) => att.id === campaign.headerImageAttachmentId,
        )
      : undefined;
  const fileAttachments = campaign.attachments.filter(
    (att) => att.id !== campaign.headerImageAttachmentId,
  );

  let mailAttachments: MailAttachment[] = [];
  let headerImage: { src: string; alt: string } | undefined;
  try {
    if (headerMode === "holiday") {
      mailAttachments.push({
        filename: HOLIDAY_HEADER_FILE_NAME,
        content: loadHolidayHeaderImage(),
        contentType: HOLIDAY_HEADER_CONTENT_TYPE,
        contentId: HOLIDAY_HEADER_CID,
      });
      headerImage = {
        src: `cid:${HOLIDAY_HEADER_CID}`,
        alt: HOLIDAY_HEADER_ALT,
      };
    } else if (headerMode === "custom") {
      if (!headerAttachment) {
        throw new Error("Custom header image is missing");
      }
      mailAttachments.push({
        filename: headerAttachment.fileName,
        content: await getObjectBuffer(headerAttachment.storageKey),
        contentType: headerAttachment.contentType,
        contentId: HOLIDAY_HEADER_CID,
      });
      headerImage = {
        src: `cid:${HOLIDAY_HEADER_CID}`,
        alt: headerAttachment.fileName,
      };
    }

    if (fileAttachments.length > 0) {
      const files = await Promise.all(
        fileAttachments.map(async (att) => ({
          filename: att.fileName,
          contentType: att.contentType,
          content: await getObjectBuffer(att.storageKey),
        })),
      );
      mailAttachments.push(...files);
    }
  } catch (err) {
    logger.error(
      { err, campaignId },
      "Failed to load broadcast header image or attachments from storage",
    );
    await prisma.broadcastCampaign.update({
      where: { id: campaignId },
      data: {
        status: "failed",
        completedAt: new Date(),
      },
    });
    void notifyBroadcastLifecycle(campaignId, "failed");
    void notifyBroadcastCcSummary(campaignId);
    return;
  }

  const ccEmails = normalizeBroadcastNotifyEmails(campaign.ccEmailsJson);
  let ccSampleSent = Boolean(campaign.ccSampleSentAt);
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
        const mail = brandedTextEmail({
          to: delivery.toEmail,
          subject: delivery.subject,
          bodyText: body,
          eyebrow: "Official correspondence",
          headerImage,
        });
        const recipientEmail = delivery.toEmail.trim().toLowerCase();
        const cc =
          !ccSampleSent && ccEmails.length > 0
            ? ccEmails.filter((email) => email !== recipientEmail)
            : [];
        const result = await sendMail({
          ...mail,
          ...(cc.length > 0 ? { cc } : {}),
          ...(mailAttachments.length > 0
            ? { attachments: mailAttachments }
            : {}),
        });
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
            data: {
              status: "sent",
              sentAt: new Date(),
              errorMessage: null,
              payload: {
                ...payload,
                ccApplied: cc,
              } as Prisma.InputJsonValue,
            },
          });
          await prisma.broadcastCampaign.update({
            where: { id: campaignId },
            data: {
              sentCount: { increment: 1 },
              ...(cc.length > 0 && !ccSampleSent
                ? { ccSampleSentAt: new Date() }
                : {}),
            },
          });
          if (cc.length > 0) ccSampleSent = true;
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

  if (remaining === 0) {
    void notifyBroadcastLifecycle(campaignId, "completed");
    void notifyBroadcastCcSummary(campaignId);
  }

  logger.info({ campaignId, processed }, "Broadcast batch finished");
}

export async function listSelectableUsers(actor: AuthUser) {
  assertBroadcastAccess(actor);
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
