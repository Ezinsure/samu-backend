import { randomBytes } from "node:crypto";
import { z } from "zod";
import { errors } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import type { AuthUser } from "../../types/express.js";

export const attendanceUploadSchema = z.object({
  title: z.string().trim().max(200).optional(),
  sessionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  emails: z.array(z.string().email()).min(1).max(500),
});

export const createSessionSchema = z.object({
  title: z.string().trim().min(2).max(200),
  sessionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

function newAttendanceToken() {
  return randomBytes(24).toString("base64url");
}

export async function createSession(
  input: z.infer<typeof createSessionSchema>,
  actor: AuthUser,
) {
  if (actor.role !== "ADMIN" && actor.role !== "TERRITORY_COORDINATOR") {
    throw errors.forbidden();
  }

  const session = await prisma.trainingSession.create({
    data: {
      title: input.title,
      sessionDate: new Date(`${input.sessionDate}T00:00:00.000Z`),
      uploadedByUserId: actor.id,
      attendanceToken: newAttendanceToken(),
      attendanceOpen: true,
    },
  });

  return toPublicSession(session);
}

export async function listSessions(actor: AuthUser) {
  if (
    actor.role !== "ADMIN" &&
    actor.role !== "TERRITORY_COORDINATOR" &&
    actor.role !== "OPERATIONS_MANAGER"
  ) {
    throw errors.forbidden();
  }

  const rows = await prisma.trainingSession.findMany({
    orderBy: { sessionDate: "desc" },
    take: 100,
    include: { _count: { select: { attendance: true } } },
  });

  return rows.map((row) => ({
    ...toPublicSession(row),
    attendanceCount: row._count.attendance,
  }));
}

export async function getSessionByToken(token: string, actor: AuthUser) {
  const session = await prisma.trainingSession.findUnique({
    where: { attendanceToken: token },
    include: { _count: { select: { attendance: true } } },
  });
  if (!session) throw errors.notFound("Attendance link not found");

  let alreadyCheckedIn = false;
  if (actor.role === "AGENT" && actor.agentId) {
    const existing = await prisma.trainingAttendance.findFirst({
      where: { sessionId: session.id, agentId: actor.agentId },
    });
    alreadyCheckedIn = Boolean(existing);
  }

  return {
    ...toPublicSession(session),
    attendanceCount: session._count.attendance,
    alreadyCheckedIn,
  };
}

export async function rotateAttendanceToken(sessionId: string, actor: AuthUser) {
  if (actor.role !== "ADMIN" && actor.role !== "TERRITORY_COORDINATOR") {
    throw errors.forbidden();
  }
  const session = await prisma.trainingSession.update({
    where: { id: sessionId },
    data: { attendanceToken: newAttendanceToken(), attendanceOpen: true },
  });
  return toPublicSession(session);
}

export async function setAttendanceOpen(
  sessionId: string,
  open: boolean,
  actor: AuthUser,
) {
  if (actor.role !== "ADMIN" && actor.role !== "TERRITORY_COORDINATOR") {
    throw errors.forbidden();
  }
  const session = await prisma.trainingSession.update({
    where: { id: sessionId },
    data: { attendanceOpen: open },
  });
  return toPublicSession(session);
}

/** Logged-in agent one-click check-in via attendance token. */
export async function checkInWithToken(token: string, actor: AuthUser) {
  if (actor.role !== "AGENT" || !actor.agentId) {
    throw errors.forbidden("Sign in as an agent to mark attendance");
  }

  const session = await prisma.trainingSession.findUnique({
    where: { attendanceToken: token },
  });
  if (!session) throw errors.notFound("Attendance link not found");
  if (!session.attendanceOpen) {
    throw errors.badRequest("This attendance link is closed");
  }

  const agent = await prisma.agent.findUnique({
    where: { id: actor.agentId },
    select: { id: true, email: true, name: true, code: true },
  });
  if (!agent) throw errors.badRequest("Agent profile not linked to this account");

  const email = (agent.email ?? actor.email ?? `${agent.code}@agents.local`)
    .trim()
    .toLowerCase();

  try {
    const row = await prisma.trainingAttendance.create({
      data: {
        sessionId: session.id,
        agentId: agent.id,
        email,
        attended: true,
        checkedInAt: new Date(),
      },
    });
    return {
      id: row.id,
      sessionId: session.id,
      sessionTitle: session.title,
      sessionDate: session.sessionDate.toISOString().slice(0, 10),
      agentName: agent.name,
      checkedInAt: row.checkedInAt?.toISOString(),
    };
  } catch {
    throw errors.conflict("You already checked in for this session");
  }
}

export async function listMyAttendance(actor: AuthUser) {
  if (actor.role !== "AGENT" || !actor.agentId) {
    throw errors.forbidden();
  }

  const rows = await prisma.trainingAttendance.findMany({
    where: { agentId: actor.agentId, attended: true },
    include: {
      session: { select: { id: true, title: true, sessionDate: true } },
    },
    orderBy: { session: { sessionDate: "desc" } },
    take: 100,
  });

  return rows.map((row) => ({
    id: row.id,
    sessionId: row.session.id,
    title: row.session.title,
    sessionDate: row.session.sessionDate.toISOString().slice(0, 10),
    checkedInAt: row.checkedInAt?.toISOString(),
    followUpNote: row.followUpNote ?? undefined,
  }));
}

export async function uploadAttendance(
  input: z.infer<typeof attendanceUploadSchema>,
  actor: AuthUser,
) {
  if (actor.role !== "ADMIN") throw errors.forbidden();

  const normalized = [
    ...new Set(input.emails.map((e) => e.trim().toLowerCase())),
  ];
  const agents = await prisma.agent.findMany({
    where: {
      email: { in: normalized, mode: "insensitive" },
    },
    select: { id: true, email: true, tcUserId: true, name: true, code: true },
  });
  const byEmail = new Map(
    agents
      .filter((a) => a.email)
      .map((a) => [a.email!.toLowerCase(), a]),
  );

  // One row per agent (unique session+agent); unmatched emails keep null agentId.
  const seenAgentIds = new Set<string>();
  const attendanceRows = normalized.flatMap((email) => {
    const match = byEmail.get(email);
    if (match) {
      if (seenAgentIds.has(match.id)) return [];
      seenAgentIds.add(match.id);
      return [
        {
          email,
          agentId: match.id,
          attended: true,
          checkedInAt: new Date(),
        },
      ];
    }
    return [
      {
        email,
        agentId: null as string | null,
        attended: true,
        checkedInAt: new Date(),
      },
    ];
  });

  const session = await prisma.trainingSession.create({
    data: {
      title: input.title ?? null,
      sessionDate: new Date(`${input.sessionDate}T00:00:00.000Z`),
      uploadedByUserId: actor.id,
      attendanceToken: newAttendanceToken(),
      attendanceOpen: false,
      attendance: {
        create: attendanceRows,
      },
    },
    include: { attendance: true },
  });

  return {
    id: session.id,
    title: session.title,
    sessionDate: input.sessionDate,
    attendanceToken: session.attendanceToken,
    totalEmails: normalized.length,
    matchedAgents: session.attendance.filter((a) => a.agentId).length,
    unmatchedEmails: session.attendance
      .filter((a) => !a.agentId)
      .map((a) => a.email),
  };
}

export async function attendanceGaps(actor: AuthUser, sessionId?: string) {
  const session = sessionId
    ? await prisma.trainingSession.findUnique({ where: { id: sessionId } })
    : await prisma.trainingSession.findFirst({ orderBy: { sessionDate: "desc" } });

  if (!session) return { session: null, attended: [], missing: [] };

  const attendance = await prisma.trainingAttendance.findMany({
    where: { sessionId: session.id, attended: true, agentId: { not: null } },
    select: { agentId: true, email: true, followUpNote: true },
  });
  const attendedIds = new Set(
    attendance.map((a) => a.agentId).filter(Boolean) as string[],
  );

  const networkWhere =
    actor.role === "TERRITORY_COORDINATOR"
      ? { tcUserId: actor.id }
      : {};

  const network = await prisma.agent.findMany({
    where: {
      ...networkWhere,
      status: { not: "Inactive" },
    },
    select: {
      id: true,
      code: true,
      name: true,
      email: true,
      status: true,
      tcUserId: true,
    },
    orderBy: { name: "asc" },
  });

  return {
    session: {
      id: session.id,
      title: session.title,
      sessionDate: session.sessionDate.toISOString().slice(0, 10),
      attendanceToken: session.attendanceToken,
      attendanceOpen: session.attendanceOpen,
    },
    attended: network.filter((a) => attendedIds.has(a.id)),
    missing: network.filter((a) => !attendedIds.has(a.id)),
  };
}

export async function setFollowUpNote(
  attendanceId: string,
  note: string,
  actor: AuthUser,
) {
  if (actor.role !== "ADMIN" && actor.role !== "TERRITORY_COORDINATOR") {
    throw errors.forbidden();
  }
  const row = await prisma.trainingAttendance.update({
    where: { id: attendanceId },
    data: { followUpNote: note },
  });
  return row;
}

function toPublicSession(session: {
  id: string;
  title: string | null;
  sessionDate: Date;
  attendanceToken: string | null;
  attendanceOpen: boolean;
  uploadedByUserId: string;
  createdAt: Date;
}) {
  return {
    id: session.id,
    title: session.title,
    sessionDate: session.sessionDate.toISOString().slice(0, 10),
    attendanceToken: session.attendanceToken,
    attendanceOpen: session.attendanceOpen,
    uploadedByUserId: session.uploadedByUserId,
    createdAt: session.createdAt.toISOString(),
  };
}
