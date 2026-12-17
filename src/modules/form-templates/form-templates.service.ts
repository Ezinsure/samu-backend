import type { Prisma } from "@prisma/client";
import { writeAuditLog } from "../../lib/audit.js";
import { prisma } from "../../lib/prisma.js";
import { errors } from "../../lib/errors.js";
import { isHoStaff, isIremboPartner } from "../../lib/roles.js";
import type { AuthUser } from "../../types/express.js";
import type {
  CreateFormTemplateInput,
  ListFormTemplatesQuery,
  SubmitFormResponseInput,
  UpdateFormTemplateDraftInput,
} from "./form-templates.schemas.js";

function canManageTemplates(actor: AuthUser) {
  return isHoStaff(actor.role) || isIremboPartner(actor.role);
}

function canReadTemplates(actor: AuthUser) {
  return (
    canManageTemplates(actor) ||
    actor.role === "TERRITORY_COORDINATOR" ||
    actor.role === "MD_VIEWER"
  );
}

function toPublicTemplate(
  row: {
    id: string;
    key: string;
    title: string;
    description: string | null;
    purpose: string;
    ownerRole: string;
    status: string;
    createdByUserId: string;
    createdAt: Date;
    updatedAt: Date;
    versions?: Array<{
      id: string;
      version: number;
      tabsJson: Prisma.JsonValue;
      publishedAt: Date | null;
      createdAt: Date;
    }>;
  },
) {
  const versions = row.versions ?? [];
  const latest = versions[0];
  const published = versions.find((v) => v.publishedAt != null);
  return {
    id: row.id,
    key: row.key,
    title: row.title,
    description: row.description ?? undefined,
    purpose: row.purpose,
    ownerRole: row.ownerRole,
    status: row.status,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    latestVersion: latest
      ? {
          id: latest.id,
          version: latest.version,
          tabs: latest.tabsJson,
          publishedAt: latest.publishedAt?.toISOString(),
          createdAt: latest.createdAt.toISOString(),
        }
      : undefined,
    publishedVersion: published
      ? {
          id: published.id,
          version: published.version,
          tabs: published.tabsJson,
          publishedAt: published.publishedAt!.toISOString(),
          createdAt: published.createdAt.toISOString(),
        }
      : undefined,
  };
}

export async function listTemplates(
  query: ListFormTemplatesQuery,
  actor: AuthUser,
) {
  if (!canReadTemplates(actor)) throw errors.forbidden();

  const rows = await prisma.formTemplate.findMany({
    where: {
      ...(query.purpose ? { purpose: query.purpose } : {}),
      ...(query.status ? { status: query.status } : {}),
    },
    include: {
      versions: { orderBy: { version: "desc" }, take: 5 },
    },
    orderBy: [{ purpose: "asc" }, { title: "asc" }],
  });

  return rows.map(toPublicTemplate);
}

export async function getTemplate(id: string, actor: AuthUser) {
  if (!canReadTemplates(actor)) throw errors.forbidden();
  const row = await prisma.formTemplate.findUnique({
    where: { id },
    include: { versions: { orderBy: { version: "desc" } } },
  });
  if (!row) throw errors.notFound("Form template not found");
  return toPublicTemplate(row);
}

export async function getPublishedByPurpose(
  purpose: "visit" | "evaluation" | "attendance_meta",
  actor: AuthUser,
) {
  if (!canReadTemplates(actor)) throw errors.forbidden();

  const row = await prisma.formTemplate.findFirst({
    where: { purpose, status: "published" },
    include: {
      versions: {
        where: { publishedAt: { not: null } },
        orderBy: { version: "desc" },
        take: 1,
      },
    },
    orderBy: { updatedAt: "desc" },
  });
  if (!row || !row.versions[0]) return null;
  return toPublicTemplate(row);
}

export async function createTemplate(
  input: CreateFormTemplateInput,
  actor: AuthUser,
) {
  if (!canManageTemplates(actor)) throw errors.forbidden();

  const existing = await prisma.formTemplate.findUnique({
    where: { key: input.key },
  });
  if (existing) throw errors.conflict(`Template key "${input.key}" exists`);

  const row = await prisma.formTemplate.create({
    data: {
      key: input.key,
      title: input.title,
      description: input.description?.trim() || null,
      purpose: input.purpose,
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
    include: { versions: { orderBy: { version: "desc" } } },
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "form_template.created",
    objectType: "FormTemplate",
    objectId: row.id,
    summary: `${actor.name} created ${row.purpose} template "${row.title}"`,
  });

  return toPublicTemplate(row);
}

export async function updateDraft(
  id: string,
  input: UpdateFormTemplateDraftInput,
  actor: AuthUser,
) {
  if (!canManageTemplates(actor)) throw errors.forbidden();

  const row = await prisma.formTemplate.findUnique({
    where: { id },
    include: { versions: { orderBy: { version: "desc" }, take: 1 } },
  });
  if (!row) throw errors.notFound("Form template not found");
  if (row.status === "archived") {
    throw errors.badRequest("Archived templates cannot be edited");
  }

  const latest = row.versions[0];
  if (!latest) throw errors.badRequest("Template has no versions");

  // If the latest version is already published, create a new draft version.
  const needsNewVersion = latest.publishedAt != null;
  const nextVersion = needsNewVersion ? latest.version + 1 : latest.version;
  const tabs =
    input.tabs ??
    (latest.tabsJson as unknown as CreateFormTemplateInput["tabs"]);

  const updated = await prisma.$transaction(async (tx) => {
    await tx.formTemplate.update({
      where: { id },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined
          ? { description: input.description }
          : {}),
        status: "draft",
      },
    });

    if (needsNewVersion) {
      await tx.formTemplateVersion.create({
        data: {
          templateId: id,
          version: nextVersion,
          tabsJson: tabs as unknown as Prisma.InputJsonValue,
        },
      });
    } else {
      await tx.formTemplateVersion.update({
        where: { id: latest.id },
        data: { tabsJson: tabs as unknown as Prisma.InputJsonValue },
      });
    }

    return tx.formTemplate.findUniqueOrThrow({
      where: { id },
      include: { versions: { orderBy: { version: "desc" } } },
    });
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "form_template.draft_updated",
    objectType: "FormTemplate",
    objectId: id,
    summary: `${actor.name} updated draft of "${updated.title}"`,
  });

  return toPublicTemplate(updated);
}

export async function publishTemplate(id: string, actor: AuthUser) {
  if (!canManageTemplates(actor)) throw errors.forbidden();

  const row = await prisma.formTemplate.findUnique({
    where: { id },
    include: { versions: { orderBy: { version: "desc" }, take: 1 } },
  });
  if (!row) throw errors.notFound("Form template not found");
  const latest = row.versions[0];
  if (!latest) throw errors.badRequest("Template has no versions");

  // Visit capture uses a single active published template; evaluations may have many.
  await prisma.$transaction(async (tx) => {
    if (row.purpose === "visit") {
      await tx.formTemplate.updateMany({
        where: {
          purpose: row.purpose,
          status: "published",
          id: { not: id },
        },
        data: { status: "archived" },
      });
    }

    if (!latest.publishedAt) {
      await tx.formTemplateVersion.update({
        where: { id: latest.id },
        data: { publishedAt: new Date() },
      });
    }

    await tx.formTemplate.update({
      where: { id },
      data: { status: "published" },
    });
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "form_template.published",
    objectType: "FormTemplate",
    objectId: id,
    summary: `${actor.name} published ${row.purpose} template "${row.title}"`,
  });

  return getTemplate(id, actor);
}

/** Deactivate a form so it is no longer the active published template. */
export async function archiveTemplate(id: string, actor: AuthUser) {
  if (!canManageTemplates(actor)) throw errors.forbidden();

  const row = await prisma.formTemplate.findUnique({ where: { id } });
  if (!row) throw errors.notFound("Form template not found");
  if (row.status === "archived") {
    return getTemplate(id, actor);
  }

  await prisma.formTemplate.update({
    where: { id },
    data: { status: "archived" },
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "form_template.archived",
    objectType: "FormTemplate",
    objectId: id,
    summary: `${actor.name} deactivated ${row.purpose} template "${row.title}"`,
  });

  return getTemplate(id, actor);
}

type TabQuestion = {
  id: string;
  type: string;
  label: string;
  required?: boolean;
  options?: string[];
  sortOrder?: number;
  correctOption?: string;
  correctOptions?: string[];
  points?: number;
};

/** Order-insensitive equality for multi-answer grading. */
function sameSet(a: string[], b: string[]) {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((v) => set.has(v)) && set.size === new Set(b).size;
}

/**
 * Grade auto-scorable answers. Each graded question is worth `points`
 * (default 1). Multi-answer questions need the exact set of correct answers
 * (no partial credit, so guessing "select all" cannot score).
 * Questions without an answer key (free text, or no key set) are not graded.
 */
export function gradeAnswers(
  tabsJson: Prisma.JsonValue,
  answers: Record<string, unknown>,
): { scoreCorrect: number; scoreTotal: number; percent: number } {
  const tabs = parseTabs(tabsJson);
  let scoreCorrect = 0;
  let scoreTotal = 0;

  for (const tab of tabs) {
    for (const q of tab.questions ?? []) {
      const points = q.points ?? 1;
      const value = answers[q.id];

      if (q.type === "yes_no") {
        const key = q.correctOption?.trim().toLowerCase();
        if (!key) continue;
        scoreTotal += points;
        if (value === (key === "yes")) scoreCorrect += points;
        continue;
      }

      if (q.type === "single_select" || q.type === "radio") {
        const key = q.correctOption?.trim();
        if (!key) continue;
        scoreTotal += points;
        if (typeof value === "string" && value === key) scoreCorrect += points;
        continue;
      }

      if (q.type === "multi_select" || q.type === "checkbox") {
        const keys = q.correctOptions?.length
          ? q.correctOptions
          : q.correctOption
            ? [q.correctOption]
            : [];
        if (keys.length === 0) continue;
        scoreTotal += points;
        if (Array.isArray(value) && sameSet(value.map(String), keys)) {
          scoreCorrect += points;
        }
      }
    }
  }

  const percent =
    scoreTotal === 0 ? 0 : Math.round((scoreCorrect / scoreTotal) * 1000) / 10;
  return { scoreCorrect, scoreTotal, percent };
}

/** Strip answer keys before exposing a form to agents. */
export function stripCorrectOptions(tabsJson: Prisma.JsonValue): TabDef[] {
  return parseTabs(tabsJson).map((tab) => ({
    ...tab,
    questions: (tab.questions ?? []).map((q) => {
      const { correctOption: _a, correctOptions: _b, ...rest } = q;
      return rest;
    }),
  }));
}
type TabDef = {
  id: string;
  title: string;
  sortOrder?: number;
  questions?: TabQuestion[];
};

function parseTabs(tabsJson: Prisma.JsonValue): TabDef[] {
  if (!Array.isArray(tabsJson)) return [];
  return tabsJson as TabDef[];
}

/** Ensure required questions have a non-empty answer. */
export function assertAnswersComplete(
  tabsJson: Prisma.JsonValue,
  answers: Record<string, unknown>,
) {
  const tabs = parseTabs(tabsJson);
  for (const tab of tabs) {
    for (const q of tab.questions ?? []) {
      if (!q.required) continue;
      const value = answers[q.id];
      const empty =
        value === undefined ||
        value === null ||
        value === "" ||
        (Array.isArray(value) && value.length === 0);
      if (empty) {
        throw errors.badRequest(
          `Answer required: ${q.label || q.id} (${tab.title})`,
        );
      }
    }
  }
}

/**
 * Reject answers that cannot belong to the question (e.g. an option that
 * does not exist, or oversized text). Complements `assertAnswersComplete`;
 * used for evaluations where the answer key makes tampering worthwhile.
 */
export function assertAnswersValid(
  tabsJson: Prisma.JsonValue,
  answers: Record<string, unknown>,
) {
  for (const tab of parseTabs(tabsJson)) {
    for (const q of tab.questions ?? []) {
      const value = answers[q.id];
      if (value === undefined || value === null || value === "") continue;
      const fail = () =>
        errors.badRequest(`Invalid answer: ${q.label || q.id} (${tab.title})`);
      const options = q.options ?? [];

      switch (q.type) {
        case "single_select":
        case "radio":
          if (typeof value !== "string" || !options.includes(value)) throw fail();
          break;
        case "multi_select":
        case "checkbox":
          if (
            !Array.isArray(value) ||
            value.some((v) => typeof v !== "string" || !options.includes(v)) ||
            new Set(value).size !== value.length
          ) {
            throw fail();
          }
          break;
        case "yes_no":
          if (typeof value !== "boolean") throw fail();
          break;
        case "short_text":
          if (typeof value !== "string" || value.length > 500) throw fail();
          break;
        case "long_text":
          if (typeof value !== "string" || value.length > 5000) throw fail();
          break;
      }
    }
  }
}

export async function submitResponse(
  input: SubmitFormResponseInput,
  actor: AuthUser,
) {
  if (
    !canManageTemplates(actor) &&
    actor.role !== "TERRITORY_COORDINATOR" &&
    actor.role !== "COMMUNITY_OPPORTUNITY_ASSOCIATE"
  ) {
    throw errors.forbidden();
  }

  const version = await prisma.formTemplateVersion.findUnique({
    where: { id: input.templateVersionId },
    include: { template: { select: { status: true, purpose: true } } },
  });
  if (!version || !version.publishedAt) {
    throw errors.badRequest("Responses require a published template version");
  }

  assertAnswersComplete(version.tabsJson, input.answers);

  const created = await prisma.formResponse.create({
    data: {
      templateVersionId: version.id,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      submittedByUserId: actor.id,
      answersJson: input.answers as Prisma.InputJsonValue,
    },
  });

  return {
    id: created.id,
    templateVersionId: created.templateVersionId,
    subjectType: created.subjectType,
    subjectId: created.subjectId,
    submittedAt: created.submittedAt.toISOString(),
  };
}

/** Load a published version by id (for visit capture validation). */
export async function getPublishedVersionOrThrow(versionId: string) {
  const version = await prisma.formTemplateVersion.findUnique({
    where: { id: versionId },
    include: { template: { select: { purpose: true, status: true, title: true } } },
  });
  if (!version || !version.publishedAt) {
    throw errors.badRequest("Published form template version not found");
  }
  return version;
}
