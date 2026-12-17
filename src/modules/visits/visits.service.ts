import type {
  FraudFlag,
  Prisma,
  Visit,
  VisitPhoto,
  VisitValidation,
} from "@prisma/client";
import { env } from "../../config/env.js";
import { writeAuditLog } from "../../lib/audit.js";
import { visitConfirmationEmail } from "../../lib/email-templates.js";
import { errors } from "../../lib/errors.js";
import { distanceMeters, evaluateGpsValidation } from "../../lib/gps.js";
import { logger } from "../../lib/logger.js";
import { sendMail } from "../../lib/mailer.js";
import { hidesLocationEvidence } from "../../lib/privacy.js";
import { prisma } from "../../lib/prisma.js";
import { getGpsThresholdMeters } from "../../lib/settings.js";
import { getSignedPhotoUrl, uploadVisitPhoto } from "../../lib/storage.js";
import { isNationalReader } from "../../lib/tc-scope.js";
import {
  signVisitConfirmToken,
  verifyVisitConfirmToken,
} from "../../lib/tokens.js";
import type { AuthUser } from "../../types/express.js";
import {
  assertAnswersComplete,
  getPublishedVersionOrThrow,
  submitResponse,
} from "../form-templates/form-templates.service.js";
import type {
  VisitAgentConfirmInput,
  VisitCreateInput,
  VisitListQuery,
  VisitPatchInput,
} from "./visits.schemas.js";
import { VISIT_PURPOSES } from "./visits.schemas.js";

export type PublicVisitPhoto = {
  id: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  storageKey: string;
  url?: string;
};

export type PublicVisit = {
  id: string;
  agentId: string;
  tcUserId: string;
  startedAt: string;
  endedAt: string;
  durationMinutes: number;
  purpose: string;
  activities: string;
  outcome: string;
  location: { lat: number; lng: number; accuracyMeters?: number };
  distanceFromRegisteredMeters: number;
  validation: VisitValidation;
  confirmationStatus: Visit["confirmationStatus"];
  photoCount: number;
  challenges?: string;
  /** Agent confirm/dispute lines extracted from challenges. */
  agentNotes?: string[];
  supportNeeded?: string;
  flaggedReason?: string;
  checklist?: unknown;
  photos?: PublicVisitPhoto[];
  deviceInfo?: string;
  serviceLines?: string[];
  agentName?: string;
  agentCode?: string;
  agentDistrict?: string;
  tcName?: string;
};

function canCapture(role: AuthUser["role"]): boolean {
  return role === "ADMIN" || role === "TERRITORY_COORDINATOR";
}

function canPatch(role: AuthUser["role"]): boolean {
  return (
    role === "ADMIN" ||
    role === "OPERATIONS_MANAGER" ||
    role === "TERRITORY_COORDINATOR"
  );
}

function assertCanView(visitTcUserId: string, viewer: AuthUser): void {
  if (isNationalReader(viewer.role) || viewer.role === "ADMIN") return;
  if (viewer.role === "TERRITORY_COORDINATOR" && visitTcUserId === viewer.id) {
    return;
  }
  throw errors.forbidden();
}

function toPublicPhoto(
  photo: VisitPhoto,
  url?: string,
): PublicVisitPhoto {
  return {
    id: photo.id,
    name: photo.fileName,
    contentType: photo.contentType,
    sizeBytes: photo.sizeBytes,
    storageKey: photo.storageKey,
    url,
  };
}

function toPublicVisit(
  visit: Visit & {
    photos?: VisitPhoto[];
    agent?: { name: string; code: string; geoDistrict: string };
    tcUser?: { name: string };
  },
  photoUrls?: Map<string, string>,
  viewer?: AuthUser,
): PublicVisit {
  const photos = visit.photos?.map((p) =>
    toPublicPhoto(p, photoUrls?.get(p.id)),
  );
  const isIrembo = hidesLocationEvidence(viewer?.role);
  return {
    id: visit.id,
    agentId: visit.agentId,
    tcUserId: visit.tcUserId,
    startedAt: visit.startedAt.toISOString(),
    endedAt: visit.endedAt.toISOString(),
    durationMinutes: visit.durationMinutes,
    purpose: visit.purpose,
    activities: visit.activities,
    outcome: visit.outcome,
    location: isIrembo
      ? { lat: 0, lng: 0 }
      : {
          lat: visit.lat,
          lng: visit.lng,
          accuracyMeters: visit.accuracyMeters ?? undefined,
        },
    // Partners see operational visit content, not internal GPS/fraud signals.
    distanceFromRegisteredMeters: isIrembo
      ? 0
      : visit.distanceFromRegisteredMeters,
    validation: isIrembo ? "accepted" : visit.validation,
    confirmationStatus: visit.confirmationStatus,
    photoCount: photos?.length ?? 0,
    challenges: visit.challenges ?? undefined,
    agentNotes: splitVisitChallengeNotes(visit.challenges).agentNotes,
    supportNeeded: visit.supportNeeded ?? undefined,
    flaggedReason: isIrembo ? undefined : (visit.flaggedReason ?? undefined),
    checklist: visit.checklistJson ?? undefined,
    photos,
    deviceInfo: isIrembo ? undefined : (visit.deviceInfo ?? undefined),
    serviceLines: Array.isArray(visit.serviceLinesJson)
      ? (visit.serviceLinesJson as string[])
      : undefined,
    agentName: visit.agent?.name,
    agentCode: visit.agent?.code,
    agentDistrict: visit.agent?.geoDistrict,
    tcName: visit.tcUser?.name,
  };
}

function toPublicFraud(flag: FraudFlag) {
  return {
    id: flag.id,
    type: flag.type,
    severity: flag.severity,
    status: flag.status,
    detectedAt: flag.detectedAt.toISOString(),
    notes: flag.notes ?? undefined,
    resolution: flag.resolution ?? undefined,
  };
}

/**
 * Upload a single visit photo to MinIO; returns storage metadata for createVisit.
 */
export async function uploadPhoto(
  file: { buffer: Buffer; originalname: string; mimetype: string; size: number },
  viewer: AuthUser,
): Promise<{
  storageKey: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
}> {
  if (!canCapture(viewer.role)) {
    throw errors.forbidden("Not allowed to upload visit photos");
  }
  if (!file.mimetype.startsWith("image/")) {
    throw errors.badRequest("Only image uploads are allowed");
  }
  if (file.size > 10_000_000) {
    throw errors.badRequest("Photo must be ≤ 10 MB");
  }

  const uploaded = await uploadVisitPhoto({
    uploaderUserId: viewer.id,
    fileName: file.originalname || "photo.jpg",
    contentType: file.mimetype,
    body: file.buffer,
  });

  return {
    storageKey: uploaded.storageKey,
    fileName: file.originalname || "photo.jpg",
    contentType: uploaded.contentType,
    sizeBytes: uploaded.sizeBytes,
  };
}

export async function getFilterOptions(viewer: AuthUser) {
  const agentWhere: Prisma.AgentWhereInput = {};
  if (viewer.role === "TERRITORY_COORDINATOR") {
    agentWhere.tcUserId = viewer.id;
  } else if (!isNationalReader(viewer.role) && viewer.role !== "ADMIN") {
    return {
      agents: [],
      coordinators: [],
      purposes: [...VISIT_PURPOSES],
      validations: ["accepted", "flagged", "rejected"],
      confirmations: [
        "pending",
        "confirmed",
        "disputed",
        "expired",
        "delivery_failed",
      ],
      gpsThresholdMeters: await getGpsThresholdMeters(),
    };
  }

  const [agents, coordinators] = await Promise.all([
    prisma.agent.findMany({
      where: { ...agentWhere, status: "Certified" },
      select: { id: true, name: true, code: true },
      orderBy: { name: "asc" },
      take: 200,
    }),
    prisma.user.findMany({
      where: { role: "TERRITORY_COORDINATOR", status: "active" },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);

  return {
    agents,
    coordinators,
    purposes: [...VISIT_PURPOSES],
    // GPS validation outcomes and the threshold are internal evidence.
    validations: hidesLocationEvidence(viewer.role)
      ? ([] as const)
      : (["accepted", "flagged", "rejected"] as const),
    confirmations: [
      "pending",
      "confirmed",
      "disputed",
      "expired",
      "delivery_failed",
    ] as const,
    gpsThresholdMeters: hidesLocationEvidence(viewer.role)
      ? 0
      : await getGpsThresholdMeters(),
  };
}

export async function listVisits(
  query: VisitListQuery,
  viewer: AuthUser,
): Promise<{
  data: PublicVisit[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
}> {
  const where: Prisma.VisitWhereInput = {};

  if (viewer.role === "TERRITORY_COORDINATOR") {
    where.tcUserId = viewer.id;
  } else if (!isNationalReader(viewer.role) && viewer.role !== "ADMIN") {
    return {
      data: [],
      meta: { page: query.page, pageSize: query.pageSize, total: 0, totalPages: 0 },
    };
  }

  if (query.tcUserId) where.tcUserId = query.tcUserId;
  if (query.agentId) where.agentId = query.agentId;
  // Irembo partners must not filter or inspect internal GPS validation.
  if (query.validation && !hidesLocationEvidence(viewer.role)) {
    where.validation = query.validation;
  }
  if (query.confirmation) where.confirmationStatus = query.confirmation;
  if (query.purpose) where.purpose = query.purpose;
  if (query.search) {
    where.OR = [
      { purpose: { contains: query.search, mode: "insensitive" } },
      { activities: { contains: query.search, mode: "insensitive" } },
      { outcome: { contains: query.search, mode: "insensitive" } },
      { agent: { name: { contains: query.search, mode: "insensitive" } } },
      { agent: { code: { contains: query.search, mode: "insensitive" } } },
      { agent: { geoDistrict: { contains: query.search, mode: "insensitive" } } },
    ];
  }

  const total = await prisma.visit.count({ where });
  const rows = await prisma.visit.findMany({
    where,
    include: {
      photos: true,
      agent: { select: { name: true, code: true, geoDistrict: true } },
      tcUser: { select: { name: true } },
    },
    orderBy: { startedAt: "desc" },
    skip: (query.page - 1) * query.pageSize,
    take: query.pageSize,
  });

  return {
    data: rows.map((row) => toPublicVisit(row, undefined, viewer)),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    },
  };
}

export async function getVisitDetail(id: string, viewer: AuthUser) {
  const visit = await prisma.visit.findUnique({
    where: { id },
    include: {
      photos: { orderBy: { createdAt: "asc" } },
      agent: true,
      tcUser: { select: { name: true } },
      fraudFlags: { orderBy: { detectedAt: "desc" } },
    },
  });
  if (!visit) throw errors.notFound("Visit not found");
  assertCanView(visit.tcUserId, viewer);

  const photoUrls = new Map<string, string>();
  await Promise.all(
    visit.photos.map(async (photo) => {
      try {
        const url = await getSignedPhotoUrl(photo.storageKey);
        photoUrls.set(photo.id, url);
      } catch {
        // Seed photos may not exist in MinIO — omit url.
      }
    }),
  );

  const publicVisit = toPublicVisit(
    {
      ...visit,
      agent: {
        name: visit.agent.name,
        code: visit.agent.code,
        geoDistrict: visit.agent.geoDistrict,
      },
    },
    photoUrls,
    viewer,
  );

  const isIrembo = hidesLocationEvidence(viewer.role);

  return {
    ...publicVisit,
    agent: {
      id: visit.agent.id,
      code: visit.agent.code,
      name: visit.agent.name,
      phone: visit.agent.phone,
      email: visit.agent.email ?? undefined,
      status: visit.agent.status,
      geo: {
        province: visit.agent.geoProvince,
        district: visit.agent.geoDistrict,
        sector: visit.agent.geoSector,
        cell: visit.agent.geoCell,
      },
      registeredLocation: isIrembo
        ? { lat: 0, lng: 0 }
        : {
            lat: visit.agent.lat,
            lng: visit.agent.lng,
            accuracyMeters: visit.agent.accuracyMeters ?? undefined,
          },
      tcUserId: visit.agent.tcUserId,
      services: visit.agent.servicesJson,
      lastVisitAt: visit.agent.lastVisitAt?.toISOString(),
      compliance: visit.agent.compliance,
    },
    fraudFlags: isIrembo ? [] : visit.fraudFlags.map(toPublicFraud),
    gpsThresholdMeters: isIrembo ? 0 : await getGpsThresholdMeters(),
  };
}

/**
 * Create a field visit. Server recomputes GPS distance vs agent registered location.
 * Flagged visits open a FraudFlag (GPS mismatch). Supports Idempotency-Key.
 */
export async function createVisit(
  input: VisitCreateInput,
  viewer: AuthUser,
  idempotencyKey?: string,
): Promise<PublicVisit> {
  if (!canCapture(viewer.role)) {
    throw errors.forbidden("Not allowed to capture visits");
  }

  if (idempotencyKey) {
    const existing = await prisma.visit.findUnique({
      where: { idempotencyKey },
      include: {
        photos: true,
        agent: { select: { name: true, code: true, geoDistrict: true } },
        tcUser: { select: { name: true } },
      },
    });
    if (existing) return toPublicVisit(existing);
  }

  const agent = await prisma.agent.findUnique({ where: { id: input.agentId } });
  if (!agent) throw errors.badRequest("Selected agent was not found");

  if (
    viewer.role === "TERRITORY_COORDINATOR" &&
    agent.tcUserId !== viewer.id
  ) {
    throw errors.forbidden("You can only visit agents assigned to you");
  }

  const formChecklist =
    input.checklist &&
    typeof input.checklist === "object" &&
    "kind" in input.checklist &&
    input.checklist.kind === "form"
      ? input.checklist
      : null;
  if (formChecklist) {
    const version = await getPublishedVersionOrThrow(
      formChecklist.templateVersionId,
    );
    if (version.template.purpose !== "visit") {
      throw errors.badRequest("Template is not a visit form");
    }
    assertAnswersComplete(version.tabsJson, formChecklist.answers);
  }

  const started = new Date(input.startedAt);
  const ended = new Date(input.endedAt);
  if (
    !Number.isFinite(started.getTime()) ||
    !Number.isFinite(ended.getTime()) ||
    ended < started
  ) {
    throw errors.badRequest("Visit timestamps are invalid");
  }

  const durationMinutes = Math.max(
    1,
    Math.round((ended.getTime() - started.getTime()) / 60_000),
  );

  const distance = Math.round(
    distanceMeters(
      { lat: input.location.lat, lng: input.location.lng },
      { lat: agent.lat, lng: agent.lng },
    ),
  );
  const threshold = await getGpsThresholdMeters();
  const gps = evaluateGpsValidation(distance, threshold);

  const tcUserId =
    viewer.role === "TERRITORY_COORDINATOR"
      ? viewer.id
      : (agent.tcUserId ?? viewer.id);
  const id = `visit-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const fraudId =
    gps.validation === "flagged"
      ? `fraud-${Date.now()}-${Math.floor(Math.random() * 1000)}`
      : null;

  // Sequential `$transaction([...])` — not the interactive callback form.
  // Neon’s PgBouncer pooler drops interactive transactions (Prisma P2028).
  const [visit] = await prisma.$transaction([
    prisma.visit.create({
      data: {
        id,
        agentId: agent.id,
        tcUserId,
        purpose: input.purpose,
        startedAt: started,
        endedAt: ended,
        durationMinutes,
        activities: input.activities,
        outcome: input.outcome,
        lat: input.location.lat,
        lng: input.location.lng,
        accuracyMeters: input.location.accuracyMeters ?? null,
        distanceFromRegisteredMeters: distance,
        validation: gps.validation,
        confirmationStatus: "pending",
        challenges: input.challenges ?? null,
        supportNeeded: input.supportNeeded ?? null,
        flaggedReason: gps.flaggedReason ?? null,
        checklistJson: input.checklist,
        serviceLinesJson: input.serviceLines?.length
          ? input.serviceLines
          : undefined,
        deviceInfo: input.deviceInfo ?? null,
        idempotencyKey: idempotencyKey ?? null,
        photos: {
          create: input.photos.map((photo) => ({
            storageKey: photo.storageKey,
            fileName: photo.fileName,
            contentType: photo.contentType,
            sizeBytes: photo.sizeBytes,
          })),
        },
      },
      include: {
        photos: true,
        agent: { select: { name: true, code: true, geoDistrict: true } },
        tcUser: { select: { name: true } },
      },
    }),
    prisma.agent.update({
      where: { id: agent.id },
      data: {
        lastVisitAt: ended,
        compliance: "green",
        // Branding checklist is visit-scoped; do not overwrite agent readiness services.
      },
    }),
    ...(fraudId
      ? [
          prisma.fraudFlag.create({
            data: {
              id: fraudId,
              visitId: id,
              type: "GPS mismatch",
              severity: "high",
              status: "open",
              detectedAt: ended,
              notes:
                gps.flaggedReason ??
                `Visit captured ${distance}m from registered location.`,
              reviewHistoryJson: [],
            },
          }),
        ]
      : []),
  ]);

  logger.info(
    {
      visitId: visit.id,
      agentId: agent.id,
      validation: visit.validation,
      distance,
    },
    "Visit created",
  );

  if (formChecklist) {
    await submitResponse(
      {
        templateVersionId: formChecklist.templateVersionId,
        subjectType: "visit",
        subjectId: visit.id,
        answers: formChecklist.answers,
      },
      viewer,
    );
  }

  await writeAuditLog({
    actorUserId: viewer.id,
    action: "visit.create",
    objectType: "visit",
    objectId: visit.id,
    summary: `Visit ${visit.id} created for agent ${agent.id} (${visit.validation}, ${distance}m / ${threshold}m).`,
  });

  await queueVisitConfirmationEmail({
    visitId: visit.id,
    agentId: agent.id,
    agentName: agent.name,
    agentEmail: agent.email,
    purpose: visit.purpose,
    startedAt: visit.startedAt,
    tcName: visit.tcUser?.name ?? "Your territory coordinator",
  });

  // Reload so delivery_failed (no email / send error) is reflected in the response.
  const fresh = await prisma.visit.findUniqueOrThrow({
    where: { id: visit.id },
    include: {
      photos: true,
      agent: { select: { name: true, code: true, geoDistrict: true } },
      tcUser: { select: { name: true } },
    },
  });
  return toPublicVisit(fresh);
}

function visitConfirmPageUrl(token: string) {
  return `${env.FRONTEND_ORIGIN.replace(/\/$/, "")}/visit-confirm/${encodeURIComponent(token)}`;
}

/**
 * Email the agent (portal user email preferred) with a signed confirm/dispute link.
 * Marks delivery_failed when no usable email exists or the provider throws.
 * When the provider is simply not configured, status stays pending (dev-friendly).
 */
async function queueVisitConfirmationEmail(input: {
  visitId: string;
  agentId: string;
  agentName: string;
  agentEmail: string | null;
  purpose: string;
  startedAt: Date;
  tcName: string;
}): Promise<{ outcome: "sent" | "logged" | "no_email" | "failed" }> {
  const portalUser = await prisma.user.findFirst({
    where: { agentId: input.agentId, status: "active" },
    select: { email: true, name: true },
  });
  const to = (portalUser?.email ?? input.agentEmail)?.trim();
  if (!to) {
    await prisma.visit.update({
      where: { id: input.visitId },
      data: { confirmationStatus: "delivery_failed" },
    });
    logger.warn(
      { visitId: input.visitId, agentId: input.agentId },
      "Visit confirmation email skipped — agent has no email",
    );
    return { outcome: "no_email" };
  }

  const token = signVisitConfirmToken({
    visitId: input.visitId,
    agentId: input.agentId,
  });
  const confirmUrl = visitConfirmPageUrl(token);
  const portalUrl = `${env.FRONTEND_ORIGIN.replace(/\/$/, "")}/agent/visits`;
  const visitedAt = input.startedAt.toLocaleString("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  });

  try {
    const mail = visitConfirmationEmail({
      to,
      agentName: portalUser?.name ?? input.agentName,
      tcName: input.tcName,
      purpose: input.purpose,
      visitedAt,
      confirmUrl,
      portalUrl,
    });
    const result = await sendMail(mail);
    if (!result.delivered) {
      logger.info(
        { visitId: input.visitId, to },
        "Visit confirmation email logged (provider not configured)",
      );
      return { outcome: "logged" };
    }
    // A successful (re)send clears a previous delivery_failed mark.
    await prisma.visit.update({
      where: { id: input.visitId },
      data: { confirmationStatus: "pending" },
    });
    return { outcome: "sent" };
  } catch (err) {
    await prisma.visit.update({
      where: { id: input.visitId },
      data: { confirmationStatus: "delivery_failed" },
    });
    logger.warn(
      { err, visitId: input.visitId, to },
      "Visit confirmation email failed",
    );
    return { outcome: "failed" };
  }
}

/** Visits for the signed-in agent's network record (portal confirm/dispute). */
export async function listMyVisits(viewer: AuthUser): Promise<PublicVisit[]> {
  if (viewer.role !== "AGENT" || !viewer.agentId) {
    throw errors.forbidden();
  }
  const rows = await prisma.visit.findMany({
    where: { agentId: viewer.agentId },
    include: {
      photos: true,
      agent: { select: { name: true, code: true, geoDistrict: true } },
      tcUser: { select: { name: true } },
    },
    orderBy: { startedAt: "desc" },
    take: 50,
  });
  return rows.map((row) => toPublicVisit(row, undefined, viewer));
}

/** Pending and delivery_failed both still need an agent answer. */
export function canAgentRespondToVisitStatus(
  status: Visit["confirmationStatus"],
): boolean {
  return status === "pending" || status === "delivery_failed";
}

function assertAwaitingConfirmation(status: Visit["confirmationStatus"]) {
  if (!canAgentRespondToVisitStatus(status)) {
    throw errors.badRequest("This visit is no longer awaiting confirmation");
  }
}

/** Pure helper — unit-tested. Appends agent confirm/dispute notes without wiping TC notes. */
export function disputeNotePatch(
  existingChallenges: string | null,
  note: string | undefined,
  decision: "confirmed" | "disputed",
): { challenges?: string } {
  if (!note?.trim()) return {};
  const trimmed = note.trim();
  const prefix =
    decision === "disputed" ? "Agent dispute:" : "Agent comment:";
  if (!existingChallenges?.trim()) {
    return { challenges: `${prefix} ${trimmed}` };
  }
  if (existingChallenges.includes(`${prefix} ${trimmed}`)) return {};
  return {
    challenges: `${existingChallenges.trim()}\n${prefix} ${trimmed}`,
  };
}

/** Split TC challenges vs agent confirm/dispute text for staff UIs. */
export function splitVisitChallengeNotes(challenges: string | null | undefined): {
  agentNotes: string[];
  staffChallenges: string;
} {
  if (!challenges?.trim()) return { agentNotes: [], staffChallenges: "" };
  const agentNotes: string[] = [];
  const staffLines: string[] = [];
  for (const line of challenges.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (
      trimmed.startsWith("Agent dispute:") ||
      trimmed.startsWith("Agent comment:")
    ) {
      agentNotes.push(trimmed);
    } else {
      staffLines.push(trimmed);
    }
  }
  return {
    agentNotes,
    staffChallenges: staffLines.join("\n"),
  };
}

async function applyVisitDecision(
  visit: Visit,
  input: VisitAgentConfirmInput,
  audit: { actorUserId: string | null; via: "portal" | "signed_link" },
) {
  assertAwaitingConfirmation(visit.confirmationStatus);
  const updated = await prisma.visit.update({
    where: { id: visit.id },
    data: {
      confirmationStatus: input.decision,
      ...disputeNotePatch(visit.challenges, input.note, input.decision),
    },
    include: {
      photos: true,
      agent: { select: { name: true, code: true, geoDistrict: true } },
      tcUser: { select: { name: true } },
    },
  });

  await writeAuditLog({
    actorUserId: audit.actorUserId,
    action: "visit.agent_confirm",
    objectType: "visit",
    objectId: visit.id,
    summary: `Visit ${visit.id} marked ${input.decision} via ${audit.via}.`,
  });

  return updated;
}

/** Agent confirms or disputes a pending visit on their own record (portal). */
export async function agentRespondToVisit(
  id: string,
  input: VisitAgentConfirmInput,
  viewer: AuthUser,
): Promise<PublicVisit> {
  if (viewer.role !== "AGENT" || !viewer.agentId) {
    throw errors.forbidden();
  }

  const existing = await prisma.visit.findUnique({ where: { id } });
  if (!existing) throw errors.notFound("Visit not found");
  if (existing.agentId !== viewer.agentId) throw errors.forbidden();

  const updated = await applyVisitDecision(existing, input, {
    actorUserId: viewer.id,
    via: "portal",
  });
  return toPublicVisit(updated, undefined, viewer);
}

export type PublicVisitConfirmPreview = {
  visitId: string;
  purpose: string;
  visitedAt: string;
  durationMinutes: number;
  activities: string;
  tcName: string;
  agentName: string;
  confirmationStatus: Visit["confirmationStatus"];
  canRespond: boolean;
};

/** Public preview for a signed email link (no GPS / validation). */
export async function previewVisitConfirmLink(
  token: string,
): Promise<PublicVisitConfirmPreview> {
  let payload;
  try {
    payload = verifyVisitConfirmToken(token);
  } catch {
    throw errors.badRequest("This confirmation link is invalid or has expired");
  }

  const visit = await prisma.visit.findUnique({
    where: { id: payload.visitId },
    include: {
      agent: { select: { id: true, name: true } },
      tcUser: { select: { name: true } },
    },
  });
  if (!visit || visit.agentId !== payload.agentId) {
    throw errors.notFound("Visit not found");
  }

  const canRespond =
    visit.confirmationStatus === "pending" ||
    visit.confirmationStatus === "delivery_failed";

  return {
    visitId: visit.id,
    purpose: visit.purpose,
    visitedAt: visit.startedAt.toISOString(),
    durationMinutes: visit.durationMinutes,
    activities: visit.activities,
    tcName: visit.tcUser?.name ?? "Territory coordinator",
    agentName: visit.agent.name,
    confirmationStatus: visit.confirmationStatus,
    canRespond,
  };
}

/** Public confirm/dispute via signed email link (no login). */
export async function respondViaVisitConfirmLink(
  token: string,
  input: VisitAgentConfirmInput,
): Promise<PublicVisitConfirmPreview> {
  let payload;
  try {
    payload = verifyVisitConfirmToken(token);
  } catch {
    throw errors.badRequest("This confirmation link is invalid or has expired");
  }

  const existing = await prisma.visit.findUnique({
    where: { id: payload.visitId },
  });
  if (!existing || existing.agentId !== payload.agentId) {
    throw errors.notFound("Visit not found");
  }

  await applyVisitDecision(existing, input, {
    actorUserId: null,
    via: "signed_link",
  });
  return previewVisitConfirmLink(token);
}

/**
 * Resend the signed confirmation email (Admin / Ops / owning TC).
 * Useful after delivery_failed or when the agent lost the original message.
 */
export async function resendVisitConfirmation(
  id: string,
  viewer: AuthUser,
): Promise<{ outcome: "sent" | "logged" | "no_email" | "failed"; visit: PublicVisit }> {
  if (!canPatch(viewer.role)) throw errors.forbidden();

  const visit = await prisma.visit.findUnique({
    where: { id },
    include: {
      photos: true,
      agent: {
        select: {
          id: true,
          name: true,
          email: true,
          code: true,
          geoDistrict: true,
        },
      },
      tcUser: { select: { name: true } },
    },
  });
  if (!visit) throw errors.notFound("Visit not found");

  if (
    viewer.role === "TERRITORY_COORDINATOR" &&
    visit.tcUserId !== viewer.id
  ) {
    throw errors.forbidden();
  }

  assertAwaitingConfirmation(visit.confirmationStatus);

  const outcome = await queueVisitConfirmationEmail({
    visitId: visit.id,
    agentId: visit.agent.id,
    agentName: visit.agent.name,
    agentEmail: visit.agent.email,
    purpose: visit.purpose,
    startedAt: visit.startedAt,
    tcName: visit.tcUser?.name ?? "Your territory coordinator",
  });

  await writeAuditLog({
    actorUserId: viewer.id,
    action: "visit.resend_confirm",
    objectType: "visit",
    objectId: id,
    summary: `${viewer.name} resent visit confirmation (${outcome.outcome}).`,
  });

  const refreshed = await prisma.visit.findUniqueOrThrow({
    where: { id },
    include: {
      photos: true,
      agent: { select: { name: true, code: true, geoDistrict: true } },
      tcUser: { select: { name: true } },
    },
  });

  return { outcome: outcome.outcome, visit: toPublicVisit(refreshed, undefined, viewer) };
}

/**
 * Limited patch: confirmation / validation adjustments (Admin/Ops/owning TC).
 */
export async function patchVisit(
  id: string,
  input: VisitPatchInput,
  viewer: AuthUser,
): Promise<PublicVisit> {
  if (!canPatch(viewer.role)) {
    throw errors.forbidden();
  }

  const existing = await prisma.visit.findUnique({ where: { id } });
  if (!existing) throw errors.notFound("Visit not found");

  if (
    viewer.role === "TERRITORY_COORDINATOR" &&
    existing.tcUserId !== viewer.id
  ) {
    throw errors.forbidden();
  }

  if (viewer.role === "TERRITORY_COORDINATOR") {
    // TCs may only update confirmation-adjacent narrative fields, not validation.
    if (input.validation !== undefined) {
      throw errors.forbidden("TCs cannot change visit validation");
    }
  }

  const updated = await prisma.visit.update({
    where: { id },
    data: {
      confirmationStatus: input.confirmationStatus,
      validation: input.validation,
      flaggedReason: input.flaggedReason,
      challenges: input.challenges,
      supportNeeded: input.supportNeeded,
    },
    include: {
      photos: true,
      agent: { select: { name: true, code: true, geoDistrict: true } },
      tcUser: { select: { name: true } },
    },
  });

  return toPublicVisit(updated);
}

/** Recent visits for an agent (used by agent detail). */
export async function listRecentForAgent(
  agentId: string,
  take = 10,
): Promise<PublicVisit[]> {
  const rows = await prisma.visit.findMany({
    where: { agentId },
    include: {
      photos: true,
      agent: { select: { name: true, code: true, geoDistrict: true } },
      tcUser: { select: { name: true } },
    },
    orderBy: { startedAt: "desc" },
    take,
  });
  return rows.map((row) => toPublicVisit(row));
}
