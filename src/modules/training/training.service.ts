import { randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { env } from "../../config/env.js";
import { csvEscape } from "../../lib/csv.js";
import { writeAuditLog } from "../../lib/audit.js";
import { brandedTextEmail } from "../../lib/email-templates.js";
import { errors } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { sendMail } from "../../lib/mailer.js";
import { prisma } from "../../lib/prisma.js";
import type { AuthUser } from "../../types/express.js";

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ATTENDANCES_PER_TC_PER_MONTH = 4;

export const attendanceUploadSchema = z.object({
  title: z.string().trim().max(200).optional(),
  sessionDate: z.string().regex(YMD),
  emails: z.array(z.string().email()).min(1).max(500),
});

export const createSessionSchema = z.object({
  title: z.string().trim().min(2).max(200),
  sessionDate: z.string().regex(YMD),
  /** Email the TC's (or all) agents with the attendance link. Default true. */
  emailAgents: z.boolean().default(true),
});

export const listSessionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

export const updateSessionSchema = z
  .object({
    title: z.string().trim().min(2).max(200).optional(),
    sessionDate: z.string().regex(YMD).optional(),
  })
  .refine((v) => v.title !== undefined || v.sessionDate !== undefined, {
    message: "Nothing to update",
  });

/** Roles that may view sessions and attendance (Irembo/Ops/MD are read-only). */
const READER_ROLES = new Set([
  "ADMIN",
  "OPERATIONS_MANAGER",
  "MD_VIEWER",
  "TERRITORY_COORDINATOR",
  "IREMBO_PARTNER",
]);

function assertCanRead(actor: AuthUser) {
  if (!READER_ROLES.has(actor.role)) throw errors.forbidden();
}

/** Admin manages every session; a TC manages the sessions they created. */
function canManageSession(
  actor: AuthUser,
  session: { uploadedByUserId: string },
): boolean {
  if (actor.role === "ADMIN") return true;
  return (
    actor.role === "TERRITORY_COORDINATOR" &&
    session.uploadedByUserId === actor.id
  );
}

/** Agents a viewer is accountable for: a TC sees only their own agents. */
function scopedAgentWhere(actor: AuthUser): Prisma.AgentWhereInput {
  return {
    status: { not: "Inactive" },
    ...(actor.role === "TERRITORY_COORDINATOR" ? { tcUserId: actor.id } : {}),
  };
}

function newAttendanceToken() {
  return randomBytes(24).toString("base64url");
}

function ymd(date: Date) {
  return date.toISOString().slice(0, 10);
}

async function loadSessionOrThrow(id: string) {
  const session = await prisma.trainingSession.findUnique({
    where: { id },
    include: { uploadedBy: { select: { name: true } } },
  });
  if (!session) throw errors.notFound("Training session not found");
  return session;
}

type SessionRow = {
  id: string;
  title: string | null;
  sessionDate: Date;
  attendanceToken: string | null;
  attendanceOpen: boolean;
  uploadedByUserId: string;
  createdAt: Date;
  uploadedBy?: { name: string };
};

/**
 * The check-in token is a credential: only people who can manage the session
 * receive it, so read-only roles can never hand out a working link.
 */
function toPublicSession(session: SessionRow, actor: AuthUser) {
  const canManage = canManageSession(actor, session);
  return {
    id: session.id,
    title: session.title,
    sessionDate: ymd(session.sessionDate),
    attendanceToken: canManage ? session.attendanceToken : null,
    attendanceOpen: session.attendanceOpen,
    uploadedByUserId: session.uploadedByUserId,
    createdByName: session.uploadedBy?.name,
    createdAt: session.createdAt.toISOString(),
    canManage,
  };
}

async function emailAgentsAboutSession(opts: {
  actor: AuthUser;
  session: {
    id: string;
    title: string | null;
    sessionDate: Date;
    attendanceToken: string | null;
  };
}) {
  if (!opts.session.attendanceToken) return 0;

  const agents = await prisma.agent.findMany({
    where: {
      status: "Certified",
      email: { not: null },
      ...(opts.actor.role === "TERRITORY_COORDINATOR"
        ? { tcUserId: opts.actor.id }
        : {}),
    },
    select: { email: true, name: true },
    take: 2000,
  });

  const unique = new Map<string, string>();
  for (const agent of agents) {
    const email = agent.email?.trim().toLowerCase();
    if (!email) continue;
    if (!unique.has(email)) unique.set(email, agent.name);
  }
  if (unique.size === 0) return 0;

  const attendUrl = `${env.FRONTEND_ORIGIN.replace(/\/$/, "")}/training/attend/${opts.session.attendanceToken}`;
  const dateLabel = ymd(opts.session.sessionDate);
  const title = opts.session.title?.trim() || "Training session";

  await Promise.allSettled(
    [...unique.entries()].map(async ([email, name]) => {
      await sendMail(
        brandedTextEmail({
          to: email,
          subject: `Training invitation: ${title} (${dateLabel})`,
          bodyText: [
            `Hi ${name},`,
            ``,
            `${opts.actor.name} scheduled a training session in SAMU.`,
            ``,
            `Title: ${title}`,
            `Date: ${dateLabel}`,
            ``,
            `Mark your attendance (sign in if asked):`,
            attendUrl,
          ].join("\n"),
          eyebrow: "Training",
          headerTitle: "You're invited",
        }),
      );
    }),
  );
  logger.info(
    { sessionId: opts.session.id, recipients: unique.size },
    "Queued training invite emails",
  );
  return unique.size;
}

/**
 * Count completed check-ins for this agent in sessions owned by the same TC
 * (session creator) within the given UTC calendar month (YYYY-MM).
 */
async function countMonthlyAttendancesForTc(
  agentId: string,
  tcUserId: string,
  monthKey: string,
) {
  const [yRaw, mRaw] = monthKey.split("-");
  const y = Number(yRaw);
  const m = Number(mRaw);
  if (!y || !m) return 0;
  const start = new Date(Date.UTC(y, m - 1, 1));
  const end = new Date(Date.UTC(y, m, 1));
  return prisma.trainingAttendance.count({
    where: {
      agentId,
      attended: true,
      session: {
        uploadedByUserId: tcUserId,
        sessionDate: { gte: start, lt: end },
      },
    },
  });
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

  await writeAuditLog({
    actorUserId: actor.id,
    action: "training.session_created",
    objectType: "TrainingSession",
    objectId: session.id,
    summary: `${input.title} (${input.sessionDate})`,
  });

  if (input.emailAgents !== false) {
    void emailAgentsAboutSession({ actor, session }).catch((err) => {
      logger.warn({ err, sessionId: session.id }, "Training invite emails failed");
    });
  }

  return toPublicSession(session, actor);
}

/**
 * Sessions with attendance stats. Rates are computed against the agents
 * the viewer is accountable for (a TC's own agents; everyone for others).
 */
export async function listSessions(
  actor: AuthUser,
  query: z.infer<typeof listSessionsQuerySchema> = { page: 1, pageSize: 50 },
) {
  assertCanRead(actor);

  const agentScope = scopedAgentWhere(actor);
  const [total, rows, expectedAgents, attendedByAgents] = await Promise.all([
    prisma.trainingSession.count(),
    prisma.trainingSession.findMany({
      orderBy: { sessionDate: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
      include: {
        uploadedBy: { select: { name: true } },
        _count: { select: { attendance: true } },
      },
    }),
    prisma.agent.count({ where: agentScope }),
    prisma.trainingAttendance.groupBy({
      by: ["sessionId"],
      where: { attended: true, agent: agentScope },
      _count: { _all: true },
    }),
  ]);

  const attendedMap = new Map(
    attendedByAgents.map((g) => [g.sessionId, g._count._all]),
  );

  return {
    data: rows.map((row) => {
      const attendedAgents = attendedMap.get(row.id) ?? 0;
      return {
        ...toPublicSession(row, actor),
        attendanceCount: row._count.attendance,
        attendedAgents,
        expectedAgents,
        attendanceRate:
          expectedAgents === 0
            ? null
            : Math.round((attendedAgents / expectedAgents) * 1000) / 10,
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

export async function getSessionByToken(token: string, actor: AuthUser) {
  const session = await prisma.trainingSession.findUnique({
    where: { attendanceToken: token },
    include: {
      uploadedBy: { select: { name: true } },
      _count: { select: { attendance: true } },
    },
  });
  if (!session) throw errors.notFound("Attendance link not found");

  let alreadyCheckedIn = false;
  let monthlyCapReached = false;
  let monthlyAttendanceCount: number | undefined;
  if (actor.role === "AGENT" && actor.agentId) {
    const existing = await prisma.trainingAttendance.findFirst({
      where: { sessionId: session.id, agentId: actor.agentId },
    });
    alreadyCheckedIn = Boolean(existing);
    const monthKey = ymd(session.sessionDate).slice(0, 7);
    monthlyAttendanceCount = await countMonthlyAttendancesForTc(
      actor.agentId,
      session.uploadedByUserId,
      monthKey,
    );
    monthlyCapReached =
      !alreadyCheckedIn &&
      monthlyAttendanceCount >= MAX_ATTENDANCES_PER_TC_PER_MONTH;
  }

  return {
    ...toPublicSession(session, actor),
    attendanceCount: session._count.attendance,
    alreadyCheckedIn,
    monthlyAttendanceCount,
    monthlyCap: MAX_ATTENDANCES_PER_TC_PER_MONTH,
    monthlyCapReached,
  };
}

/** Attended + missing agents for one session, scoped to the viewer. */
async function buildAttendanceReport(
  session: { id: string },
  actor: AuthUser,
) {
  const agentScope = scopedAgentWhere(actor);
  const [records, network] = await Promise.all([
    prisma.trainingAttendance.findMany({
      where: { sessionId: session.id, attended: true },
      include: {
        agent: {
          select: {
            id: true,
            code: true,
            name: true,
            phone: true,
            status: true,
            tcUserId: true,
            tcUser: { select: { name: true } },
          },
        },
      },
      orderBy: [{ checkedInAt: "asc" }, { email: "asc" }],
    }),
    prisma.agent.findMany({
      where: agentScope,
      select: {
        id: true,
        code: true,
        name: true,
        email: true,
        phone: true,
        status: true,
        tcUser: { select: { name: true } },
      },
      orderBy: { name: "asc" },
    }),
  ]);

  const isTc = actor.role === "TERRITORY_COORDINATOR";
  // TCs only see their own agents; unmatched emails belong to national views.
  const visible = records.filter((r) =>
    isTc ? r.agent?.tcUserId === actor.id : true,
  );

  const attendedIds = new Set(
    visible.map((r) => r.agentId).filter(Boolean) as string[],
  );

  const attended = visible
    .filter((r) => r.agent)
    .map((r) => ({
      attendanceId: r.id,
      agentId: r.agent!.id,
      code: r.agent!.code,
      name: r.agent!.name,
      email: r.email,
      status: r.agent!.status,
      tcName: r.agent!.tcUser?.name,
      checkedInAt: r.checkedInAt?.toISOString(),
      followUpNote: r.followUpNote ?? undefined,
    }));

  const unmatchedEmails = visible.filter((r) => !r.agent).map((r) => r.email);

  const missing = network
    .filter((a) => !attendedIds.has(a.id))
    .map((a) => ({
      agentId: a.id,
      code: a.code,
      name: a.name,
      email: a.email ?? undefined,
      phone: a.phone,
      status: a.status,
      tcName: a.tcUser?.name,
    }));

  const expected = network.length;
  return {
    attended,
    missing,
    unmatchedEmails,
    stats: {
      attendedAgents: attended.length,
      expectedAgents: expected,
      attendanceRate:
        expected === 0
          ? null
          : Math.round((attended.length / expected) * 1000) / 10,
    },
  };
}

/** One session with its full attendee and no-show lists. */
export async function getSessionDetail(id: string, actor: AuthUser) {
  assertCanRead(actor);
  const session = await loadSessionOrThrow(id);
  const report = await buildAttendanceReport(session, actor);
  return { session: toPublicSession(session, actor), ...report };
}

export async function updateSession(
  id: string,
  input: z.infer<typeof updateSessionSchema>,
  actor: AuthUser,
) {
  const session = await loadSessionOrThrow(id);
  if (!canManageSession(actor, session)) throw errors.forbidden();

  const updated = await prisma.trainingSession.update({
    where: { id },
    data: {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.sessionDate !== undefined
        ? { sessionDate: new Date(`${input.sessionDate}T00:00:00.000Z`) }
        : {}),
    },
    include: { uploadedBy: { select: { name: true } } },
  });

  await writeAuditLog({
    actorUserId: actor.id,
    action: "training.session_updated",
    objectType: "TrainingSession",
    objectId: id,
    summary: `${updated.title ?? "Untitled"} (${ymd(updated.sessionDate)})`,
  });

  return toPublicSession(updated, actor);
}

/**
 * Admin can delete any session. A TC can delete their own session only while
 * nobody has checked in, so attendance evidence is never lost by accident.
 */
export async function deleteSession(id: string, actor: AuthUser) {
  const session = await loadSessionOrThrow(id);
  if (!canManageSession(actor, session)) throw errors.forbidden();

  if (actor.role !== "ADMIN") {
    const count = await prisma.trainingAttendance.count({
      where: { sessionId: id },
    });
    if (count > 0) {
      throw errors.badRequest(
        "This session already has attendance. Close the check-in link instead of deleting it.",
      );
    }
  }

  await prisma.trainingSession.delete({ where: { id } });
  await writeAuditLog({
    actorUserId: actor.id,
    action: "training.session_deleted",
    objectType: "TrainingSession",
    objectId: id,
    summary: `${session.title ?? "Untitled"} (${ymd(session.sessionDate)})`,
  });
  return { id };
}

export async function rotateAttendanceToken(sessionId: string, actor: AuthUser) {
  const existing = await loadSessionOrThrow(sessionId);
  if (!canManageSession(actor, existing)) throw errors.forbidden();

  const session = await prisma.trainingSession.update({
    where: { id: sessionId },
    data: { attendanceToken: newAttendanceToken(), attendanceOpen: true },
    include: { uploadedBy: { select: { name: true } } },
  });
  await writeAuditLog({
    actorUserId: actor.id,
    action: "training.link_rotated",
    objectType: "TrainingSession",
    objectId: sessionId,
    summary: `New check-in link for ${session.title ?? "session"}`,
  });
  return toPublicSession(session, actor);
}

export async function setAttendanceOpen(
  sessionId: string,
  open: boolean,
  actor: AuthUser,
) {
  const existing = await loadSessionOrThrow(sessionId);
  if (!canManageSession(actor, existing)) throw errors.forbidden();

  const session = await prisma.trainingSession.update({
    where: { id: sessionId },
    data: { attendanceOpen: open },
    include: { uploadedBy: { select: { name: true } } },
  });
  await writeAuditLog({
    actorUserId: actor.id,
    action: open ? "training.link_opened" : "training.link_closed",
    objectType: "TrainingSession",
    objectId: sessionId,
    summary: `${session.title ?? "Session"} check-in ${open ? "opened" : "closed"}`,
  });
  return toPublicSession(session, actor);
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

  const monthKey = ymd(session.sessionDate).slice(0, 7);
  const monthlyCount = await countMonthlyAttendancesForTc(
    agent.id,
    session.uploadedByUserId,
    monthKey,
  );
  if (monthlyCount >= MAX_ATTENDANCES_PER_TC_PER_MONTH) {
    throw errors.badRequest(
      `You already attended ${MAX_ATTENDANCES_PER_TC_PER_MONTH} sessions from this trainer this month. Ask your TC or Admin if you need another exception.`,
    );
  }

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
      sessionDate: ymd(session.sessionDate),
      agentName: agent.name,
      checkedInAt: row.checkedInAt?.toISOString(),
    };
  } catch (error) {
    // Only the (session, agent) unique constraint means "already checked in".
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw errors.conflict("You already checked in for this session");
    }
    throw error;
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
    sessionDate: ymd(row.session.sessionDate),
    checkedInAt: row.checkedInAt?.toISOString(),
    followUpNote: row.followUpNote ?? undefined,
  }));
}

export type AttendanceStatus = "attended" | "missed" | "open" | "upcoming";

/** Pure status rule (dates are YYYY-MM-DD so string comparison is safe). */
export function classifyAttendance(input: {
  date: string;
  today: string;
  attendanceOpen: boolean;
  attended: boolean;
}): AttendanceStatus {
  if (input.attended) return "attended";
  if (input.date > input.today) return "upcoming";
  if (input.date === input.today && input.attendanceOpen) return "open";
  return "missed";
}

/**
 * One agent's attendance across training sessions.
 *
 * Which sessions "count" for the agent:
 *  - sessions held on/after the day the agent joined the network (an agent can't
 *    miss a session that happened before they existed), plus
 *  - any older session they are explicitly recorded at (e.g. Admin upload).
 *
 * Status per session:
 *  - attended: recorded present
 *  - upcoming: the session date is in the future
 *  - open:     today's session while check-in is still open (not yet a miss)
 *  - missed:   anything else
 * The rate is attended / (attended + missed); upcoming and open sessions are
 * excluded so an agent is never penalised for a session that hasn't closed.
 */
export async function attendanceSummaryForAgent(agent: {
  id: string;
  createdAt: Date;
}) {
  const joinedOn = new Date(`${ymd(agent.createdAt)}T00:00:00.000Z`);
  const sessions = await prisma.trainingSession.findMany({
    where: {
      OR: [
        { sessionDate: { gte: joinedOn } },
        { attendance: { some: { agentId: agent.id, attended: true } } },
      ],
    },
    orderBy: { sessionDate: "desc" },
    take: 200,
    select: {
      id: true,
      title: true,
      sessionDate: true,
      attendanceOpen: true,
      attendance: {
        where: { agentId: agent.id },
        take: 1,
        select: { id: true, attended: true, checkedInAt: true, followUpNote: true },
      },
    },
  });

  const today = ymd(new Date());
  let attended = 0;
  let missed = 0;
  const items = sessions.map((session) => {
    const mine = session.attendance[0];
    const date = ymd(session.sessionDate);
    const status = classifyAttendance({
      date,
      today,
      attendanceOpen: session.attendanceOpen,
      attended: Boolean(mine?.attended),
    });

    if (status === "attended") attended += 1;
    if (status === "missed") missed += 1;

    return {
      sessionId: session.id,
      title: session.title,
      sessionDate: date,
      status,
      checkedInAt: mine?.checkedInAt?.toISOString(),
      followUpNote: mine?.followUpNote ?? undefined,
    };
  });

  const counted = attended + missed;
  return {
    summary: {
      attended,
      missed,
      total: counted,
      /** 0-100, one decimal; null when no session has closed yet. */
      ratePercent:
        counted === 0 ? null : Math.round((attended / counted) * 1000) / 10,
    },
    sessions: items,
  };
}

/** Agent-portal view: the signed-in agent's own attendance record. */
export async function getMyAttendanceSummary(actor: AuthUser) {
  if (actor.role !== "AGENT" || !actor.agentId) throw errors.forbidden();
  const agent = await prisma.agent.findUnique({
    where: { id: actor.agentId },
    select: { id: true, createdAt: true },
  });
  if (!agent) throw errors.notFound("Agent record not found");
  return attendanceSummaryForAgent(agent);
}

/**
 * Attendance rates for many agents in two queries (sessions + their check-ins).
 * Same rules as {@link attendanceSummaryForAgent}; used by the partner report.
 */
export async function attendanceRatesForAgents(
  agents: Array<{ id: string; createdAt: Date }>,
): Promise<Map<string, { attended: number; missed: number; ratePercent: number | null }>> {
  const result = new Map<
    string,
    { attended: number; missed: number; ratePercent: number | null }
  >();
  for (const agent of agents) {
    result.set(agent.id, { attended: 0, missed: 0, ratePercent: null });
  }
  if (agents.length === 0) return result;

  const agentIds = agents.map((a) => a.id);
  const earliestJoin = agents.reduce(
    (min, a) => (a.createdAt < min ? a.createdAt : min),
    agents[0]!.createdAt,
  );
  const joinedFloor = new Date(`${ymd(earliestJoin)}T00:00:00.000Z`);

  const sessions = await prisma.trainingSession.findMany({
    where: {
      OR: [
        { sessionDate: { gte: joinedFloor } },
        { attendance: { some: { agentId: { in: agentIds }, attended: true } } },
      ],
    },
    orderBy: { sessionDate: "desc" },
    take: 500,
    select: {
      id: true,
      sessionDate: true,
      attendanceOpen: true,
    },
  });
  if (sessions.length === 0) return result;

  const sessionIds = sessions.map((s) => s.id);
  const checkIns = await prisma.trainingAttendance.findMany({
    where: {
      sessionId: { in: sessionIds },
      agentId: { in: agentIds },
      attended: true,
    },
    select: { sessionId: true, agentId: true },
  });
  const attendedSet = new Set(
    checkIns.map((row) => `${row.agentId}:${row.sessionId}`),
  );

  const today = ymd(new Date());
  const byAgentJoin = new Map(
    agents.map((a) => [a.id, ymd(a.createdAt)] as const),
  );

  for (const agent of agents) {
    let attended = 0;
    let missed = 0;
    const joinYmd = byAgentJoin.get(agent.id)!;
    for (const session of sessions) {
      const date = ymd(session.sessionDate);
      // Skip sessions before the agent joined (unless they somehow checked in —
      // covered by attendedSet below via classify).
      const wasThere = attendedSet.has(`${agent.id}:${session.id}`);
      if (!wasThere && date < joinYmd) continue;
      const status = classifyAttendance({
        date,
        today,
        attendanceOpen: session.attendanceOpen,
        attended: wasThere,
      });
      if (status === "attended") attended += 1;
      if (status === "missed") missed += 1;
    }
    const counted = attended + missed;
    result.set(agent.id, {
      attended,
      missed,
      ratePercent:
        counted === 0 ? null : Math.round((attended / counted) * 1000) / 10,
    });
  }
  return result;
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

  await writeAuditLog({
    actorUserId: actor.id,
    action: "training.attendance_uploaded",
    objectType: "TrainingSession",
    objectId: session.id,
    summary: `${input.title ?? "Untitled"} (${input.sessionDate}): ${normalized.length} emails`,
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

/** Attendance gaps for one session (latest session when no id is given). */
export async function attendanceGaps(actor: AuthUser, sessionId?: string) {
  assertCanRead(actor);
  const session = sessionId
    ? await prisma.trainingSession.findUnique({ where: { id: sessionId } })
    : await prisma.trainingSession.findFirst({ orderBy: { sessionDate: "desc" } });

  if (!session) return { session: null, attended: [], missing: [] };

  const report = await buildAttendanceReport(session, actor);
  return {
    session: {
      id: session.id,
      title: session.title,
      sessionDate: ymd(session.sessionDate),
      attendanceToken: canManageSession(actor, session)
        ? session.attendanceToken
        : null,
      attendanceOpen: session.attendanceOpen,
    },
    attended: report.attended.map((a) => ({
      id: a.agentId,
      code: a.code,
      name: a.name,
      email: a.email,
      status: a.status,
    })),
    missing: report.missing.map((a) => ({
      id: a.agentId,
      code: a.code,
      name: a.name,
      email: a.email,
      status: a.status,
    })),
  };
}

/** CSV of attended + missing agents for one session. */
export async function exportSessionCsv(id: string, actor: AuthUser) {
  assertCanRead(actor);
  const session = await loadSessionOrThrow(id);
  const report = await buildAttendanceReport(session, actor);

  const header = [
    "Agent code",
    "Agent name",
    "Email",
    "Status",
    "Territory coordinator",
    "Attendance",
    "Checked in at",
    "Follow-up note",
  ];
  const lines = [header.map(csvEscape).join(",")];
  for (const a of report.attended) {
    lines.push(
      [
        a.code,
        a.name,
        a.email,
        a.status,
        a.tcName ?? "",
        "Attended",
        a.checkedInAt ?? "",
        a.followUpNote ?? "",
      ]
        .map(csvEscape)
        .join(","),
    );
  }
  for (const a of report.missing) {
    lines.push(
      [a.code, a.name, a.email ?? "", a.status, a.tcName ?? "", "Missing", "", ""]
        .map(csvEscape)
        .join(","),
    );
  }
  for (const email of report.unmatchedEmails) {
    lines.push(
      ["", "", email, "", "", "Attended (email not matched to an agent)", "", ""]
        .map(csvEscape)
        .join(","),
    );
  }

  const slug = (session.title ?? "session")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return {
    filename: `training-${slug || "session"}-${ymd(session.sessionDate)}.csv`,
    // BOM so Excel opens UTF-8 names correctly.
    csv: `\uFEFF${lines.join("\r\n")}\r\n`,
  };
}

export async function setFollowUpNote(
  attendanceId: string,
  note: string,
  actor: AuthUser,
) {
  const record = await prisma.trainingAttendance.findUnique({
    where: { id: attendanceId },
    include: { agent: { select: { tcUserId: true } } },
  });
  if (!record) throw errors.notFound("Attendance record not found");

  const allowed =
    actor.role === "ADMIN" ||
    (actor.role === "TERRITORY_COORDINATOR" &&
      record.agent?.tcUserId === actor.id);
  if (!allowed) throw errors.forbidden();

  const row = await prisma.trainingAttendance.update({
    where: { id: attendanceId },
    data: { followUpNote: note },
  });
  return { id: row.id, followUpNote: row.followUpNote ?? undefined };
}
