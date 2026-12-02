import type { RequestHandler } from "express";
import { ACCESS_COOKIE } from "../lib/cookies.js";
import { errors } from "../lib/errors.js";
import { prisma } from "../lib/prisma.js";
import { verifyAccessToken } from "../lib/tokens.js";

/** Avoid writing lastActiveAt on every request. */
const LAST_ACTIVE_THROTTLE_MS = 5 * 60 * 1000;

/**
 * Requires a valid `samu_access` cookie JWT and loads the active user onto `req.user`.
 * Pending/disabled accounts are rejected even if the token is still signed.
 */
export const authenticate: RequestHandler = async (req, _res, next) => {
  try {
    const token = req.cookies?.[ACCESS_COOKIE] as string | undefined;
    if (!token) {
      next(errors.unauthorized());
      return;
    }

    let payload;
    try {
      payload = verifyAccessToken(token);
    } catch {
      next(errors.unauthorized("Invalid or expired session"));
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        status: true,
        phone: true,
        avatarInitials: true,
        agentId: true,
        lastLoginAt: true,
        lastActiveAt: true,
      },
    });

    if (!user || user.status !== "active") {
      next(errors.unauthorized("Invalid or expired session"));
      return;
    }

    req.user = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      status: user.status,
      phone: user.phone,
      avatarInitials: user.avatarInitials,
      agentId: user.agentId,
      lastLoginAt: user.lastLoginAt,
    };

    const stale =
      !user.lastActiveAt ||
      Date.now() - user.lastActiveAt.getTime() >= LAST_ACTIVE_THROTTLE_MS;
    if (stale) {
      // Fire-and-forget so activity tracking never blocks the request.
      void prisma.user
        .update({
          where: { id: user.id },
          data: { lastActiveAt: new Date() },
        })
        .catch(() => {
          /* ignore — activity stamp is best-effort */
        });
    }

    next();
  } catch (error) {
    next(error);
  }
};
