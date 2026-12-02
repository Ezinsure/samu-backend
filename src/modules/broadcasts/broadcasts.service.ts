import type { Prisma, UserRole } from "@prisma/client";
import { env } from "../../config/env.js";
import { coaCollectivePerformanceEmail } from "../../lib/email-templates.js";
import { errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { sendMail } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import { isHoStaff } from "../../lib/roles.js";
import type { AuthUser } from "../../types/express.js";
import { getAdminMonthReport } from "../coa-performance/coa-performance.service.js";
import type {
  CreateBroadcastInput,
  ListBroadcastsQuery,
  PreviewBroadcastInput,
} from "./broadcasts.schemas.js";

const BATCH_SIZE = 25;
const TEMPLATE_KEY = "coa_collective_performance";

function assertHo(actor: AuthUser) {
  if (!isHoStaff(actor.role)) throw errors.forbidden();
}

function defaultSubject(month: string) {
  return `Your SAMU performance for ${month}`;
}

function dashboardUrl() {
  return `${env.FRONTEND_ORIGIN.replace(/\/$/, "")}/performance`;
}

type ReportRow = Awaited<
  ReturnType<typeof getAdminMonthReport>
>["rows"][number];

function snapshotFromReportRow(row: ReportRow) {
  return {
    overallPercent: row.overallPercent,
    metricsMet: row.metricsMet,
    metricsTotal: row.metricsTotal,
    metrics: row.progress.map((p) => ({
      label: p.metric.label,
      actual: p.actual,
      target: p.target,
      percent: p.percent,
      met: p.met,
    })),
  };
}

function toPublicCampaign(row: {
  id: string;
  subject: string;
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
    templateKey: row.templateKey,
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

export async function previewBroadcast(
  input: PreviewBroadcastInput,
  actor: AuthUser,
) {
  assertHo(actor);
  const report = await getAdminMonthReport(actor, input.month);
  const row = input.coaUserId
    ? report.rows.find((r) => r.coa.id === input.coaUserId)
    : report.rows[0];
  if (!row) throw errors.badRequest("No active COA available to preview");

  const snapshot = snapshotFromReportRow(row);
  const subject = input.subject?.trim() || defaultSubject(input.month);
  const mail = coaCollectivePerformanceEmail({
    to: row.coa.email,
    name: row.coa.name,
    month: input.month,
    subject,
    overallPercent: snapshot.overallPercent,
    metricsMet: snapshot.metricsMet,
    metricsTotal: snapshot.metricsTotal,
    metrics: snapshot.metrics,
    dashboardUrl: dashboardUrl(),
  });

  return {
    coa: row.coa,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    snapshot,
  };
}

export async function createBroadcast(
  input: CreateBroadcastInput,
  actor: AuthUser,
) {
  assertHo(actor);
  const report = await getAdminMonthReport(actor, input.month);
  // v1 audience is active COAs from the admin month report (roles filter reserved).
  void (input.audienceFilter.roles as UserRole[] | undefined);
  let rows = report.rows;
  if (input.audienceFilter.district) {
    const district = input.audienceFilter.district.toLowerCase();
    rows = rows.filter(
      (r) => (r.coa.workingDistrict ?? "").toLowerCase() === district,
    );
  }
  if (rows.length === 0) {
    throw errors.badRequest("No recipients match this audience filter");
  }

  const subject = input.subject?.trim() || defaultSubject(input.month);

  const campaign = await prisma.$transaction(async (tx) => {
    const created = await tx.broadcastCampaign.create({
      data: {
        createdByUserId: actor.id,
        subject,
        templateKey: input.templateKey ?? TEMPLATE_KEY,
        audienceFilter: input.audienceFilter as Prisma.InputJsonValue,
        month: input.month,
        status: "queued",
        totalRecipients: rows.length,
      },
    });

    for (const row of rows) {
      const snapshot = snapshotFromReportRow(row);
      await tx.broadcastDelivery.create({
        data: {
          campaignId: created.id,
          toUserId: row.coa.id,
          toEmail: row.coa.email,
          channel: "email",
          subject,
          payload: {
            name: row.coa.name,
            month: input.month,
            ...snapshot,
            dashboardUrl: dashboardUrl(),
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
      deliveries: {
        select: {
          id: true,
          toEmail: true,
          status: true,
          attempts: true,
          errorMessage: true,
          sentAt: true,
          toUser: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: "asc" },
        take: 200,
      },
    },
  });
  if (!row) throw errors.notFound("Campaign not found");
  return {
    ...toPublicCampaign(row),
    deliveries: row.deliveries.map((d) => ({
      id: d.id,
      toEmail: d.toEmail,
      status: d.status,
      attempts: d.attempts,
      errorMessage: d.errorMessage ?? undefined,
      sentAt: d.sentAt?.toISOString(),
      toUser: d.toUser,
    })),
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

      const payload = delivery.payload as {
        name?: string;
        month?: string;
        overallPercent?: number;
        metricsMet?: number;
        metricsTotal?: number;
        metrics?: Array<{
          label: string;
          actual: number;
          target: number;
          percent: number;
          met: boolean;
        }>;
        dashboardUrl?: string;
      };

      try {
        const mail = coaCollectivePerformanceEmail({
          to: delivery.toEmail,
          name: payload.name ?? "COA",
          month: payload.month ?? campaign.month,
          subject: delivery.subject,
          overallPercent: payload.overallPercent ?? 0,
          metricsMet: payload.metricsMet ?? 0,
          metricsTotal: payload.metricsTotal ?? 0,
          metrics: payload.metrics ?? [],
          dashboardUrl: payload.dashboardUrl ?? dashboardUrl(),
        });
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
