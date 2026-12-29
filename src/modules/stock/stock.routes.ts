import { Router } from "express";
import rateLimit from "express-rate-limit";
import { authenticate } from "../../middleware/authenticate.js";
import { requireRoles, requireWrite } from "../../middleware/rbac.js";
import { errors } from "../../lib/errors.js";
import {
  agingQuerySchema,
  cancelReturnSchema,
  commentReturnSchema,
  confirmFaultySchema,
  confirmReturnSchema,
  createAssignmentSchema,
  createQuantityReturnSchema,
  createReturnSchema,
  addAttributeOptionSchema,
  createStockTypeSchema,
  customerReturnSchema,
  replaceUnitSchema,
  declineTransferSchema,
  disposeFaultySchema,
  exportQuerySchema,
  salesReportQuerySchema,
  holderUnitsQuerySchema,
  intakeUnitsSchema,
  listAvailableUnitsQuerySchema,
  listFaultyQuerySchema,
  listIntakeBatchesQuerySchema,
  listTransfersQuerySchema,
  listUnitsQuerySchema,
  previewAssignmentSchema,
  previewIntakeSchema,
  respondQuantityAssignmentSchema,
  respondTransferSchema,
  updateReturnSchema,
  updateStockTypeSchema,
  updateStockUnitSchema,
} from "./stock.schemas.js";
import * as service from "./stock.service.js";
import * as salesStock from "./stock-sales.service.js";
import { canReplaceDevices } from "./stock-replacements.routes.js";
import { replaceUnit } from "./stock-replacements.service.js";
import * as returns from "./stock-returns.service.js";
import * as reports from "./stock-reports.service.js";
import * as transfers from "./stock-transfers.service.js";
import * as intakeBatches from "./stock-intake-batches.service.js";
import * as faulty from "./stock-faulty.service.js";
import {
  getAvailableQuantity,
  listBalancesForOverview,
} from "./stock-balance.service.js";
import { prisma } from "../../lib/prisma.js";

export const stockRouter = Router();

stockRouter.use(
  authenticate,
  requireRoles(
    "ADMIN",
    "OPERATIONS_MANAGER",
    "TERRITORY_COORDINATOR",
    "COMMUNITY_OPPORTUNITY_ASSOCIATE",
  ),
);

const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      code: "RATE_LIMITED",
      message: "Too many inventory writes. Try again later.",
      details: [],
    },
  },
});

function meta(req: { ip?: string; get: (h: string) => string | undefined }) {
  return { ip: req.ip, userAgent: req.get("user-agent") ?? undefined };
}

const adminOnly = requireRoles("ADMIN", "OPERATIONS_MANAGER");

stockRouter.get("/overview", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data =
      req.user.role === "ADMIN" || req.user.role === "OPERATIONS_MANAGER"
        ? await service.getOverview(req.user)
        : await service.getMyStockOverview(req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/mine/overview", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await service.getMyStockOverview(req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/holders/breakdown", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await transfers.getHolderBreakdown(req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/reports", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const days = Number(req.query.agingDays ?? 30);
    const data = await reports.getReportsWorkspace(
      req.user,
      Number.isFinite(days) ? days : 30,
    );
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/reports/catalog", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await reports.getCatalogReport(req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/reports/aging", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = agingQuerySchema.parse(req.query);
    const data = await reports.getAgingReport(req.user, query);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/reports/low-stock", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await reports.getLowStockReport(req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/reports/discrepancies", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await reports.getDiscrepancies(req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/reports/export.csv", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = exportQuerySchema.parse(req.query);
    const file = await reports.exportStockCsv(req.user, query);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${file.filename}"`,
    );
    res.send(file.csv);
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/reports/sales", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = salesReportQuerySchema.parse(req.query);
    const data = await reports.getSalesReport(req.user, query);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/reports/sales/export.csv", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = salesReportQuerySchema.parse(req.query);
    const { page: _page, pageSize: _pageSize, ...filters } = query;
    const file = await reports.exportSalesReportCsv(req.user, filters);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${file.filename}"`,
    );
    res.send(file.csv);
  } catch (error) {
    next(error);
  }
});

stockRouter.post(
  "/reports/digest",
  adminOnly,
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await reports.sendStockDigest(req.user, meta(req));
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.get("/holders", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await transfers.listAssignableHolders(req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

/** Current holdings for one TC/COA, including quantity pools such as SIMs. */
stockRouter.get("/holders/:userId/overview", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const userId = String(req.params.userId ?? "");
    const data = await transfers.getHolderOverview(req.user, userId);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/holders/:userId/units", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const userId = String(req.params.userId ?? "");
    const query = holderUnitsQuerySchema.parse(req.query);
    const data = await transfers.listHolderUnits(req.user, userId, query);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/types", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const includeDisabled = req.query.includeDisabled === "true";
    const data = await service.listTypes(req.user, { includeDisabled });
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.post(
  "/types",
  adminOnly,
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = createStockTypeSchema.parse(req.body);
      const data = await service.createType(body, req.user, meta(req));
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.patch(
  "/types/:key",
  adminOnly,
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = updateStockTypeSchema.parse(req.body);
      const data = await service.updateType(
        String(req.params.key),
        body,
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/types/:key/attribute-options",
  adminOnly,
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = addAttributeOptionSchema.parse(req.body);
      const data = await service.addAttributeOption(
        String(req.params.key),
        body,
        req.user,
        meta(req),
      );
      res.status(data.created ? 201 : 200).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.get("/units", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = listUnitsQuerySchema.parse(req.query);
    const data = await service.listUnits(query, req.user);
    res.json({
      data: data.data,
      meta: {
        page: data.page,
        pageSize: data.pageSize,
        total: data.total,
        totalPages: data.totalPages,
      },
    });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/available", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = listAvailableUnitsQuerySchema.parse(req.query);
    const data = await salesStock.listAvailableUnits(req.user, query);
    res.json({
      data: data.data,
      meta: {
        page: data.page,
        pageSize: data.pageSize,
        total: data.total,
        totalPages: data.totalPages,
      },
    });
  } catch (error) {
    next(error);
  }
});

stockRouter.post(
  "/units/:id/customer-return",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = customerReturnSchema.parse(req.body);
      const data = await salesStock.customerReturnUnit(
        { unitId: String(req.params.id), ...body },
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

/** Superseded by POST /stock/replacements; removed with the current form. */
stockRouter.post(
  "/units/replace",
  canReplaceDevices,
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = replaceUnitSchema.parse(req.body);
      const data = await replaceUnit(body, req.user, meta(req));
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.get("/units/:id", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await service.getUnit(String(req.params.id), req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.patch(
  "/units/:id",
  adminOnly,
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = updateStockUnitSchema.parse(req.body);
      const data = await service.updateStockUnit(
        String(req.params.id),
        body,
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/intake/preview",
  adminOnly,
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = previewIntakeSchema.parse(req.body);
      const data = await service.previewIntake(body, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/intake",
  adminOnly,
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = intakeUnitsSchema.parse(req.body);
      const data = await service.intakeUnits(body, req.user, meta(req));
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.get("/intake-batches", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = listIntakeBatchesQuerySchema.parse(req.query);
    const data = await intakeBatches.listIntakeBatches(query, req.user);
    res.json({
      data: data.data,
      meta: {
        page: data.page,
        pageSize: data.pageSize,
        total: data.total,
        totalPages: data.totalPages,
      },
    });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/intake-batches/:id", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await intakeBatches.getIntakeBatch(
      String(req.params.id),
      req.user,
    );
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/faulty", adminOnly, async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = listFaultyQuerySchema.parse(req.query);
    const data = await faulty.listFaultyQueue(query, req.user);
    res.json({
      data: data.data,
      meta: {
        page: data.page,
        pageSize: data.pageSize,
        total: data.total,
        totalPages: data.totalPages,
      },
    });
  } catch (error) {
    next(error);
  }
});

stockRouter.post(
  "/faulty/confirm",
  adminOnly,
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = confirmFaultySchema.parse(req.body);
      const data = await faulty.confirmFaulty(body, req.user, meta(req));
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/faulty/dispose",
  adminOnly,
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = disposeFaultySchema.parse(req.body);
      const data = await faulty.disposeFaulty(body, req.user, meta(req));
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/assignments/preview",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = previewAssignmentSchema.parse(req.body);
      const data = await transfers.previewAssignment(body, req.user);
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/assignments",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = createAssignmentSchema.parse(req.body);
      const data = await transfers.createAssignment(body, req.user, meta(req));
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/returns",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = createReturnSchema.parse(req.body);
      const data = await returns.createReturn(body, req.user, meta(req));
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.patch(
  "/transfers/:id/return",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = updateReturnSchema.parse(req.body);
      const data = await returns.updateReturn(
        String(req.params.id),
        body,
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/:id/submit",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await returns.submitReturn(
        String(req.params.id),
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/:id/confirm",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = confirmReturnSchema.parse(req.body ?? {});
      const data = await returns.confirmReturn(
        String(req.params.id),
        body,
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/:id/comment",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = commentReturnSchema.parse(req.body);
      const data = await returns.commentReturn(
        String(req.params.id),
        body,
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/:id/cancel",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = cancelReturnSchema.parse(req.body ?? {});
      const data = await returns.cancelReturn(
        String(req.params.id),
        body,
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.get("/transfers", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const query = listTransfersQuerySchema.parse(req.query);
    const data = await transfers.listTransfers(query, req.user);
    res.json({
      data: data.data,
      meta: {
        page: data.page,
        pageSize: data.pageSize,
        total: data.total,
        totalPages: data.totalPages,
      },
    });
  } catch (error) {
    next(error);
  }
});

stockRouter.get("/transfers/:id", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const data = await transfers.getTransfer(String(req.params.id), req.user);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

stockRouter.post(
  "/transfers/:id/accept",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const data = await transfers.acceptAllTransfer(
        String(req.params.id),
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/:id/decline",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = declineTransferSchema.parse(req.body ?? {});
      const data = await transfers.declineTransfer(
        String(req.params.id),
        body,
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/:id/cancel-assignment",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const note =
        typeof req.body?.note === "string" ? req.body.note : undefined;
      const data = await transfers.cancelAssignment(
        String(req.params.id),
        req.user,
        meta(req),
        note,
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/:id/respond",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = respondTransferSchema.parse(req.body);
      const data = await transfers.respondToTransfer(
        String(req.params.id),
        body,
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/:id/respond-quantity",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = respondQuantityAssignmentSchema.parse(req.body);
      const data = await transfers.respondQuantityAssignment(
        String(req.params.id),
        body,
        req.user,
        meta(req),
      );
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.post(
  "/transfers/quantity-returns",
  requireWrite,
  writeLimiter,
  async (req, res, next) => {
    try {
      if (!req.user) throw errors.unauthorized();
      const body = createQuantityReturnSchema.parse(req.body);
      const data = await returns.createQuantityReturn(
        body,
        req.user,
        meta(req),
      );
      res.status(201).json({ data });
    } catch (error) {
      next(error);
    }
  },
);

stockRouter.get("/balances", async (req, res, next) => {
  try {
    if (!req.user) throw errors.unauthorized();
    const typeKey =
      typeof req.query.typeKey === "string" ? req.query.typeKey.trim() : "";
    const mine = req.query.mine === "true";
    const types = await prisma.stockItemType.findMany({
      where: {
        enabled: true,
        trackingMode: "quantity",
        ...(typeKey ? { key: typeKey } : {}),
      },
      orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
    });

    const rows = [];
    for (const type of types) {
      const isStockAdmin =
        req.user.role === "ADMIN" || req.user.role === "OPERATIONS_MANAGER";
      if (mine || !isStockAdmin) {
        const available = await getAvailableQuantity(
          prisma,
          type.id,
          req.user.id,
        );
        rows.push({
          type: {
            id: type.id,
            key: type.key,
            label: type.label,
            trackingMode: type.trackingMode,
          },
          holderUserId: req.user.id,
          quantity: available,
          scope: "mine" as const,
        });
      } else {
        const warehouse = await getAvailableQuantity(prisma, type.id, null);
        rows.push({
          type: {
            id: type.id,
            key: type.key,
            label: type.label,
            trackingMode: type.trackingMode,
          },
          holderUserId: null,
          quantity: warehouse,
          scope: "warehouse" as const,
        });
      }
    }

    // Admin/Ops overview of all holder balances when not mine-scoped.
    if (
      (req.user.role === "ADMIN" ||
        req.user.role === "OPERATIONS_MANAGER") &&
      !mine &&
      !typeKey
    ) {
      const all = await listBalancesForOverview();
      res.json({
        data: {
          summary: rows,
          balances: all.map((b) => ({
            id: b.id,
            type: b.type,
            holder: b.holder,
            quantity: b.quantity,
            reservedQuantity: b.reservedQuantity,
            available:
              b.holderUserId == null
                ? Math.max(0, b.quantity - b.reservedQuantity)
                : b.quantity,
          })),
        },
      });
      return;
    }

    res.json({ data: rows });
  } catch (error) {
    next(error);
  }
});
