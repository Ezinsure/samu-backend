import type { Prisma } from "@prisma/client";
import { env } from "../../config/env.js";
import { brandedTextEmail, escapeHtml } from "../../lib/email-templates.js";
import { errors } from "../../lib/errors.js";
import { sendMail } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import { isHoStaff, isIremboPartner } from "../../lib/roles.js";
import type { AuthUser } from "../../types/express.js";
import {
  assertAnswersComplete,
  gradeAnswers,
  stripCorrectOptions,
} from "../form-templates/form-templates.service.js";
import type {
  CreateEvaluationInput,
  ListEvaluationsQuery,
  SubmitEvaluationInput,
  UpdateEvaluationInput,
} from "./evaluations.schemas.js";

function canManage(actor: AuthUser) {
  return isHoStaff(actor.role) || isIremboPartner(actor.role);
}

function canReadResults(actor: AuthUser) {
  return canManage(actor) || actor.role === "MD_VIEWER";
}

function slugKey(title: string) {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  return `eval-${base || "campaign"}-${Date.now().toString(36)}`;
}

type CampaignRow = {
  id: string;
  title: string;
  description: string | null;
  templateVersionId: string;
  status: string;
  externalLink: string | null;
  opensAt: Date | null;
  closesAt: Date | null;
  publishedAt: Date | null;
  createdByUserId: string;
  createdAt: Date;
  updatedAt: Date;
  _count?: { submissions: number };
  templateVersion?: {
    id: string;
    version: number;
    tabsJson: Prisma.JsonValue;
    publishedAt: Date | null;
    template?: { id: string; title: string; purpose: string };
  };
};

function toPublicCampaign(
  row: CampaignRow,
  extras?: {
    tabs?: unknown;
    mySubmission?: {
      id: string;
      scoreCorrect: number;
      scoreTotal: number;
      percent: number;
      submittedAt: string;
    } | null;
    stats?: {
      submissions: number;
      averagePercent: number | null;
    };
  },
) {
  return {
    id: row.id,
    title: row.title,
    description: row.description ?? undefined,
    templateVersionId: row.templateVersionId,
    status: row.status,
    externalLink: row.externalLink ?? undefined,
    opensAt: row.opensAt?.toISOString(),
    closesAt: row.closesAt?.toISOString(),
    publishedAt: row.publishedAt?.toISOString(),
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    submissionCount: row._count?.submissions ?? extras?.stats?.submissions,
    averagePercent: extras?.stats?.averagePercent ?? undefined,
    templateVersion: row.templateVersion
      ? {
          id: row.templateVersion.id,
          version: row.templateVersion.version,
          publishedAt: row.templateVersion.publishedAt?.toISOString(),
          templateTitle: row.templateVersion.template?.title,
        }
      : undefined,
    tabs: extras?.tabs,
    mySubmission: extras?.mySubmission ?? undefined,
  };
}

async function loadCampaignOrThrow(id: string) {
  const row = await prisma.evaluationCampaign.findUnique({
    where: { id },
    include: {
      _count: { select: { submissions: true } },
      templateVersion: {
        include: {
          template: { select: { id: true, title: true, purpose: true } },
        },
      },
    },
  });
  if (!row) throw errors.notFound("Evaluation campaign not found");
  return row;
}

export async function listCampaigns(
  query: ListEvaluationsQuery,
  actor: AuthUser,
) {
  if (!canReadResults(actor)) throw errors.forbidden();

  const rows = await prisma.evaluationCampaign.findMany({
    where: query.status ? { status: query.status } : undefined,
    include: {
      _count: { select: { submissions: true } },
      templateVersion: {
        include: {
          template: { select: { id: true, title: true, purpose: true } },
        },
      },
    },
    orderBy: [{ status: "asc" }, { updatedAt: "desc" }],
  });

  return rows.map((row) => toPublicCampaign(row));
}

export async function getCampaign(id: string, actor: AuthUser) {
  if (!canReadResults(actor)) throw errors.forbidden();
  const row = await loadCampaignOrThrow(id);

  const agg = await prisma.evaluationSubmission.aggregate({
    where: { campaignId: id },
    _avg: { percent: true },
    _count: true,
  });

  return toPublicCampaign(row, {
    tabs: row.templateVersion.tabsJson,
    stats: {
      submissions: agg._count,
      averagePercent:
        agg._avg.percent != null
          ? Math.round(agg._avg.percent * 10) / 10
          : null,
    },
  });
}

export async function createCampaign(
  input: CreateEvaluationInput,
  actor: AuthUser,
) {
  if (!canManage(actor)) throw errors.forbidden();

  let templateVersionId = input.templateVersionId;

  if (!templateVersionId && input.tabs) {
    const template = await prisma.formTemplate.create({
      data: {
        key: slugKey(input.title),
        title: input.title,
        description: input.description?.trim() || null,
        purpose: "evaluation",
        ownerRole: isIremboPartner(actor.role) ? "IREMBO_PARTNER" : actor.role,
        status: "draft",
        createdByUserId: actor.id,
        versions: {
          create: {
            version: 1,
            tabsJson: input.tabs as unknown as Prisma.InputJsonValue,
          },
        },
      },
      include: { versions: true },
    });
    templateVersionId = template.versions[0]!.id;
  } else if (templateVersionId) {
    const version = await prisma.formTemplateVersion.findUnique({
      where: { id: templateVersionId },
      include: { template: true },
    });
    if (!version || version.template.purpose !== "evaluation") {
      throw errors.badRequest("templateVersionId must be an evaluation template");
    }
  }

  const row = await prisma.evaluationCampaign.create({
    data: {
      title: input.title.trim(),
      description: input.description?.trim() || null,
      templateVersionId: templateVersionId!,
      externalLink: input.externalLink?.trim() || null,
      opensAt: input.opensAt ? new Date(input.opensAt) : null,
      closesAt: input.closesAt ? new Date(input.closesAt) : null,
      createdByUserId: actor.id,
    },
    include: {
      _count: { select: { submissions: true } },
      templateVersion: {
        include: {
          template: { select: { id: true, title: true, purpose: true } },
        },
      },
    },
  });

  return toPublicCampaign(row, { tabs: row.templateVersion.tabsJson });
}

export async function updateCampaign(
  id: string,
  input: UpdateEvaluationInput,
  actor: AuthUser,
) {
  if (!canManage(actor)) throw errors.forbidden();
  const row = await loadCampaignOrThrow(id);
  if (row.status !== "draft") {
    throw errors.badRequest("Only draft evaluations can be edited");
  }

  if (input.tabs) {
    const version = row.templateVersion;
    if (version.publishedAt) {
      throw errors.badRequest(
        "Template version is published; create a new evaluation to change questions",
      );
    }
    await prisma.formTemplateVersion.update({
      where: { id: version.id },
      data: { tabsJson: input.tabs as unknown as Prisma.InputJsonValue },
    });
    await prisma.formTemplate.update({
      where: { id: version.template!.id },
      data: {
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.description !== undefined
          ? { description: input.description }
          : {}),
      },
    });
  }

  const updated = await prisma.evaluationCampaign.update({
    where: { id },
    data: {
      ...(input.title !== undefined ? { title: input.title.trim() } : {}),
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
      ...(input.externalLink !== undefined
        ? { externalLink: input.externalLink }
        : {}),
      ...(input.opensAt !== undefined
        ? { opensAt: input.opensAt ? new Date(input.opensAt) : null }
        : {}),
      ...(input.closesAt !== undefined
        ? { closesAt: input.closesAt ? new Date(input.closesAt) : null }
        : {}),
    },
    include: {
      _count: { select: { submissions: true } },
      templateVersion: {
        include: {
          template: { select: { id: true, title: true, purpose: true } },
        },
      },
    },
  });

  return toPublicCampaign(updated, { tabs: updated.templateVersion.tabsJson });
}

async function notifyAdminsPublished(campaign: {
  id: string;
  title: string;
  description: string | null;
}) {
  const admins = await prisma.user.findMany({
    where: { role: "ADMIN", status: "active" },
    select: { email: true, name: true },
  });
  if (admins.length === 0) return;

  const portalUrl = `${env.FRONTEND_ORIGIN.replace(/\/$/, "")}/irembo/evaluations/${campaign.id}`;
  const body = [
    `An evaluation campaign was published in SAMU.`,
    ``,
    `Title: ${campaign.title}`,
    campaign.description ? `Description: ${campaign.description}` : null,
    ``,
    `Please notify agents (e.g. WhatsApp groups) to complete it in their SAMU accounts.`,
    `Irembo results: ${portalUrl}`,
    `Agent link: ${env.FRONTEND_ORIGIN.replace(/\/$/, "")}/agent/evaluations/${campaign.id}`,
  ]
    .filter(Boolean)
    .join("\n");

  await Promise.allSettled(
    admins.map((admin) =>
      sendMail(
        brandedTextEmail({
          to: admin.email,
          subject: `Evaluation published: ${campaign.title}`,
          bodyText: `Hi ${admin.name},\n\n${body}`,
          eyebrow: "Evaluations",
          headerTitle: "Evaluation published",
        }),
      ),
    ),
  );
}

export async function publishCampaign(id: string, actor: AuthUser) {
  if (!canManage(actor)) throw errors.forbidden();
  const row = await loadCampaignOrThrow(id);
  if (row.status === "closed") {
    throw errors.badRequest("Closed evaluations cannot be re-opened this way");
  }
  if (row.status === "open") return getCampaign(id, actor);

  const version = row.templateVersion;
  const tabs = version.tabsJson;
  if (!Array.isArray(tabs) || tabs.length === 0) {
    throw errors.badRequest("Evaluation has no questions");
  }

  await prisma.$transaction(async (tx) => {
    if (!version.publishedAt) {
      await tx.formTemplateVersion.update({
        where: { id: version.id },
        data: { publishedAt: new Date() },
      });
    }
    await tx.formTemplate.update({
      where: { id: version.template!.id },
      data: { status: "published" },
    });
    await tx.evaluationCampaign.update({
      where: { id },
      data: {
        status: "open",
        publishedAt: new Date(),
        opensAt: row.opensAt ?? new Date(),
      },
    });
  });

  void notifyAdminsPublished({
    id: row.id,
    title: row.title,
    description: row.description,
  });

  return getCampaign(id, actor);
}

export async function closeCampaign(id: string, actor: AuthUser) {
  if (!canManage(actor)) throw errors.forbidden();
  const row = await loadCampaignOrThrow(id);
  if (row.status === "draft") {
    throw errors.badRequest("Publish the evaluation before closing it");
  }
  if (row.status === "closed") return getCampaign(id, actor);

  await prisma.evaluationCampaign.update({
    where: { id },
    data: { status: "closed", closesAt: row.closesAt ?? new Date() },
  });

  return getCampaign(id, actor);
}

export async function getResults(id: string, actor: AuthUser) {
  if (!canReadResults(actor)) throw errors.forbidden();
  const row = await loadCampaignOrThrow(id);

  const submissions = await prisma.evaluationSubmission.findMany({
    where: { campaignId: id },
    include: {
      agentUser: {
        select: {
          id: true,
          name: true,
          email: true,
          agentId: true,
          agent: { select: { id: true, code: true, name: true } },
        },
      },
      formResponse: { select: { id: true, answersJson: true, submittedAt: true } },
    },
    orderBy: [{ percent: "desc" }, { submittedAt: "asc" }],
  });

  const tabs = stripCorrectOptions(row.templateVersion.tabsJson);
  const freeTextQuestionIds = new Set<string>();
  for (const tab of tabs) {
    for (const q of tab.questions ?? []) {
      if (q.type === "short_text" || q.type === "long_text") {
        freeTextQuestionIds.add(q.id);
      }
    }
  }

  const participants = submissions.map((s) => {
    const answers = (s.formResponse.answersJson ?? {}) as Record<
      string,
      unknown
    >;
    const freeText: Record<string, unknown> = {};
    for (const qid of freeTextQuestionIds) {
      if (answers[qid] != null && answers[qid] !== "") {
        freeText[qid] = answers[qid];
      }
    }
    return {
      id: s.id,
      agentUserId: s.agentUserId,
      agentId: s.agentId ?? s.agentUser.agentId ?? undefined,
      agentCode: s.agentUser.agent?.code,
      agentName: s.agentUser.agent?.name ?? s.agentUser.name,
      email: s.agentUser.email,
      scoreCorrect: s.scoreCorrect,
      scoreTotal: s.scoreTotal,
      percent: s.percent,
      submittedAt: s.submittedAt.toISOString(),
      freeText,
      answers,
    };
  });

  const avg =
    participants.length === 0
      ? null
      : Math.round(
          (participants.reduce((sum, p) => sum + p.percent, 0) /
            participants.length) *
            10,
        ) / 10;

  return {
    campaign: toPublicCampaign(row, {
      tabs: row.templateVersion.tabsJson,
      stats: {
        submissions: participants.length,
        averagePercent: avg,
      },
    }),
    questions: tabs.flatMap((t) =>
      (t.questions ?? []).map((q) => ({
        id: q.id,
        tabId: t.id,
        tabTitle: t.title,
        type: q.type,
        label: q.label,
        correctOption: (row.templateVersion.tabsJson as Array<{
          questions?: Array<{ id: string; correctOption?: string }>;
        }>)
          .flatMap((tab) => tab.questions ?? [])
          .find((qq) => qq.id === q.id)?.correctOption,
      })),
    ),
    participants,
  };
}

export async function overview(actor: AuthUser) {
  if (!canReadResults(actor)) throw errors.forbidden();

  const [openCount, closedCount, submissionAgg, recent] = await Promise.all([
    prisma.evaluationCampaign.count({ where: { status: "open" } }),
    prisma.evaluationCampaign.count({ where: { status: "closed" } }),
    prisma.evaluationSubmission.aggregate({ _avg: { percent: true }, _count: true }),
    prisma.evaluationCampaign.findMany({
      where: { status: { in: ["open", "closed"] } },
      include: { _count: { select: { submissions: true } } },
      orderBy: { publishedAt: "desc" },
      take: 8,
    }),
  ]);

  return {
    openCampaigns: openCount,
    closedCampaigns: closedCount,
    totalSubmissions: submissionAgg._count,
    averagePercent:
      submissionAgg._avg.percent != null
        ? Math.round(submissionAgg._avg.percent * 10) / 10
        : null,
    recent: recent.map((r) => toPublicCampaign(r)),
  };
}

export async function listForAgent(actor: AuthUser) {
  if (actor.role !== "AGENT") throw errors.forbidden();

  const rows = await prisma.evaluationCampaign.findMany({
    where: { status: { in: ["open", "closed"] } },
    include: {
      submissions: {
        where: { agentUserId: actor.id },
        take: 1,
      },
    },
    orderBy: [{ status: "asc" }, { publishedAt: "desc" }],
  });

  return rows.map((row) => {
    const mine = row.submissions[0];
    return {
      id: row.id,
      title: row.title,
      description: row.description ?? undefined,
      status: row.status,
      externalLink: row.externalLink ?? undefined,
      publishedAt: row.publishedAt?.toISOString(),
      closesAt: row.closesAt?.toISOString(),
      mySubmission: mine
        ? {
            id: mine.id,
            scoreCorrect: mine.scoreCorrect,
            scoreTotal: mine.scoreTotal,
            percent: mine.percent,
            submittedAt: mine.submittedAt.toISOString(),
          }
        : null,
      canSubmit: row.status === "open" && !mine,
    };
  });
}

export async function getForAgent(id: string, actor: AuthUser) {
  if (actor.role !== "AGENT") throw errors.forbidden();
  const row = await loadCampaignOrThrow(id);
  if (row.status === "draft") throw errors.notFound("Evaluation campaign not found");

  const mine = await prisma.evaluationSubmission.findUnique({
    where: {
      campaignId_agentUserId: { campaignId: id, agentUserId: actor.id },
    },
  });

  return toPublicCampaign(row, {
    tabs: stripCorrectOptions(row.templateVersion.tabsJson),
    mySubmission: mine
      ? {
          id: mine.id,
          scoreCorrect: mine.scoreCorrect,
          scoreTotal: mine.scoreTotal,
          percent: mine.percent,
          submittedAt: mine.submittedAt.toISOString(),
        }
      : null,
  });
}

export async function submitForAgent(
  id: string,
  input: SubmitEvaluationInput,
  actor: AuthUser,
) {
  if (actor.role !== "AGENT") throw errors.forbidden();
  const row = await loadCampaignOrThrow(id);
  if (row.status !== "open") {
    throw errors.badRequest("This evaluation is not open for submissions");
  }
  if (row.closesAt && row.closesAt.getTime() < Date.now()) {
    throw errors.badRequest("This evaluation has closed");
  }
  if (!row.templateVersion.publishedAt) {
    throw errors.badRequest("Evaluation form is not published");
  }

  const existing = await prisma.evaluationSubmission.findUnique({
    where: {
      campaignId_agentUserId: { campaignId: id, agentUserId: actor.id },
    },
  });
  if (existing) throw errors.conflict("You already submitted this evaluation");

  assertAnswersComplete(row.templateVersion.tabsJson, input.answers);
  const score = gradeAnswers(row.templateVersion.tabsJson, input.answers);

  const created = await prisma.$transaction(async (tx) => {
    const response = await tx.formResponse.create({
      data: {
        templateVersionId: row.templateVersionId,
        subjectType: "evaluation_campaign",
        subjectId: id,
        submittedByUserId: actor.id,
        answersJson: input.answers as Prisma.InputJsonValue,
      },
    });

    return tx.evaluationSubmission.create({
      data: {
        campaignId: id,
        agentUserId: actor.id,
        agentId: actor.agentId ?? null,
        formResponseId: response.id,
        scoreCorrect: score.scoreCorrect,
        scoreTotal: score.scoreTotal,
        percent: score.percent,
      },
    });
  });

  return {
    id: created.id,
    campaignId: id,
    scoreCorrect: created.scoreCorrect,
    scoreTotal: created.scoreTotal,
    percent: created.percent,
    submittedAt: created.submittedAt.toISOString(),
    message:
      created.scoreTotal === 0
        ? "Submitted. No auto-graded questions on this evaluation."
        : `You scored ${created.scoreCorrect}/${created.scoreTotal} (${created.percent}%).`,
  };
}

/** Lightweight HTML escape helper export for future email bodies. */
export function campaignEmailSnippet(title: string) {
  return escapeHtml(title);
}
