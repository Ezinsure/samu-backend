import type { Prisma } from "@prisma/client";
import { errors } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import type { AuthUser } from "../../types/express.js";
import type { ListNotificationsQuery } from "./notifications.schemas.js";

export type CreateNotificationInput = {
  userId: string;
  type: string;
  title: string;
  body?: string | null;
  href?: string | null;
  meta?: Prisma.InputJsonValue;
};

function toPublic(row: {
  id: string;
  type: string;
  title: string;
  body: string | null;
  href: string | null;
  meta: Prisma.JsonValue;
  readAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body ?? undefined,
    href: row.href ?? undefined,
    meta: row.meta ?? undefined,
    readAt: row.readAt?.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

export async function createNotification(input: CreateNotificationInput) {
  const row = await prisma.notification.create({
    data: {
      userId: input.userId,
      type: input.type,
      title: input.title,
      body: input.body ?? null,
      href: input.href ?? null,
      meta: input.meta ?? undefined,
    },
  });
  return toPublic(row);
}

/** Bulk insert (e.g. evaluation published → all agents). */
export async function createNotifications(
  inputs: CreateNotificationInput[],
): Promise<number> {
  if (inputs.length === 0) return 0;
  const result = await prisma.notification.createMany({
    data: inputs.map((input) => ({
      userId: input.userId,
      type: input.type,
      title: input.title,
      body: input.body ?? null,
      href: input.href ?? null,
      meta: input.meta ?? undefined,
    })),
  });
  return result.count;
}

export async function listNotifications(
  query: ListNotificationsQuery,
  actor: AuthUser,
) {
  const where: Prisma.NotificationWhereInput = {
    userId: actor.id,
    ...(query.unreadOnly ? { readAt: null } : {}),
  };
  const [total, unreadCount, rows] = await Promise.all([
    prisma.notification.count({ where }),
    prisma.notification.count({
      where: { userId: actor.id, readAt: null },
    }),
    prisma.notification.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);

  return {
    data: rows.map(toPublic),
    meta: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
      unreadCount,
    },
  };
}

export async function getUnreadCount(actor: AuthUser) {
  const unreadCount = await prisma.notification.count({
    where: { userId: actor.id, readAt: null },
  });
  return { unreadCount };
}

export async function markRead(id: string, actor: AuthUser) {
  const row = await prisma.notification.findFirst({
    where: { id, userId: actor.id },
  });
  if (!row) throw errors.notFound("Notification not found");
  if (row.readAt) return toPublic(row);
  const updated = await prisma.notification.update({
    where: { id },
    data: { readAt: new Date() },
  });
  return toPublic(updated);
}

export async function markAllRead(actor: AuthUser) {
  const result = await prisma.notification.updateMany({
    where: { userId: actor.id, readAt: null },
    data: { readAt: new Date() },
  });
  return { updated: result.count };
}
