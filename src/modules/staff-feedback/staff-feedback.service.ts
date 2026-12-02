import type { Prisma } from "@prisma/client";
import { errors } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { isHoStaff } from "../../lib/roles.js";
import type { AuthUser } from "../../types/express.js";
import type {
  CreateStaffFeedbackInput,
  ListStaffFeedbackQuery,
  UpdateStaffFeedbackStatusInput,
} from "./staff-feedback.schemas.js";

function toPublic(row: {
  id: string;
  category: string;
  subject: string;
  body: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  authorUserId: string;
  author: { id: string; name: string; email: string; role: string };
}) {
  return {
    id: row.id,
    category: row.category,
    subject: row.subject,
    body: row.body,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    author: {
      id: row.author.id,
      name: row.author.name,
      email: row.author.email,
      role: row.author.role,
    },
  };
}

export async function createStaffFeedback(
  input: CreateStaffFeedbackInput,
  actor: AuthUser,
) {
  const row = await prisma.staffFeedback.create({
    data: {
      authorUserId: actor.id,
      category: input.category,
      subject: input.subject.trim(),
      body: input.body.trim(),
    },
    include: {
      author: {
        select: { id: true, name: true, email: true, role: true },
      },
    },
  });
  return toPublic(row);
}

export async function listStaffFeedback(
  query: ListStaffFeedbackQuery,
  actor: AuthUser,
) {
  const inbox = isHoStaff(actor.role) && !query.mine;
  const where: Prisma.StaffFeedbackWhereInput = {
    ...(inbox ? {} : { authorUserId: actor.id }),
    ...(query.status ? { status: query.status } : {}),
    ...(query.category ? { category: query.category } : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.staffFeedback.count({ where }),
    prisma.staffFeedback.findMany({
      where,
      include: {
        author: {
          select: { id: true, name: true, email: true, role: true },
        },
      },
      orderBy: [{ createdAt: "desc" }],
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
    },
  };
}

export async function updateStaffFeedbackStatus(
  id: string,
  input: UpdateStaffFeedbackStatusInput,
  actor: AuthUser,
) {
  if (!isHoStaff(actor.role)) {
    throw errors.forbidden("Only Admin or Operations Manager can update status");
  }
  const existing = await prisma.staffFeedback.findUnique({ where: { id } });
  if (!existing) throw errors.notFound("Feedback not found");

  const row = await prisma.staffFeedback.update({
    where: { id },
    data: { status: input.status },
    include: {
      author: {
        select: { id: true, name: true, email: true, role: true },
      },
    },
  });
  return toPublic(row);
}
