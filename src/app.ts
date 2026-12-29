import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import pinoHttp from "pino-http";
import { env } from "./config/env.js";
import { logger } from "./lib/logger.js";
import { errorHandler } from "./middleware/error-handler.js";
import { notFoundHandler } from "./middleware/not-found.js";
import { activitiesRouter } from "./modules/activities/activities.routes.js";
import { adminRouter } from "./modules/admin/admin.routes.js";
import { agentsRouter } from "./modules/agents/agents.routes.js";
import { authRouter } from "./modules/auth/auth.routes.js";
import { coapRouter } from "./modules/coap/coap.routes.js";
import { healthRouter } from "./modules/health/health.routes.js";
import { insightsRouter } from "./modules/insights/insights.routes.js";
import { leadsRouter } from "./modules/leads/leads.routes.js";
import { feedbackRouter } from "./modules/feedback/feedback.routes.js";
import { fraudRouter } from "./modules/fraud/fraud.routes.js";
import { mapsRouter } from "./modules/maps/maps.routes.js";
import { messagingRouter } from "./modules/messaging/messaging.routes.js";
import { onboardingRouter } from "./modules/onboarding/onboarding.routes.js";
import { reportsRouter } from "./modules/reports/reports.routes.js";
import { salesRouter } from "./modules/sales/sales.routes.js";
import { scorecardsRouter } from "./modules/scorecards/scorecards.routes.js";
import { territoriesRouter } from "./modules/territories/territories.routes.js";
import { usersRouter } from "./modules/users/users.routes.js";
import { visitsRouter } from "./modules/visits/visits.routes.js";
import { publicNetworkRouter } from "./modules/public-network/public-network.routes.js";
import { inviteLinksRouter } from "./modules/invite-links/invite-links.routes.js";
import { supportRouter } from "./modules/support/support.routes.js";
import { trainingRouter } from "./modules/training/training.routes.js";
import { visitCoverageRouter } from "./modules/visit-coverage/visit-coverage.routes.js";
import { coaMetricsRouter } from "./modules/coa-metrics/coa-metrics.routes.js";
import { coaPerformanceRouter } from "./modules/coa-performance/coa-performance.routes.js";
import { stockReplacementsRouter } from "./modules/stock/stock-replacements.routes.js";
import { stockRouter } from "./modules/stock/stock.routes.js";
import { partnersRouter } from "./modules/partners/partners.routes.js";
import { staffFeedbackRouter } from "./modules/staff-feedback/staff-feedback.routes.js";
import { broadcastsRouter } from "./modules/broadcasts/broadcasts.routes.js";
import { formTemplatesRouter } from "./modules/form-templates/form-templates.routes.js";
import { evaluationsRouter } from "./modules/evaluations/evaluations.routes.js";
import { locationMovesRouter } from "./modules/location-moves/location-moves.routes.js";
import { notificationsRouter } from "./modules/notifications/notifications.routes.js";
import { visitConfirmPublicRouter } from "./modules/visits/visits-confirm.public.routes.js";

/**
 * Builds the Express application (no listen).
 * Separating app construction from listen enables testing with supertest later.
 */
export function createApp() {
  const app = express();

  app.disable("x-powered-by");
  app.use(helmet());
  app.use(
    cors({
      origin: env.FRONTEND_ORIGIN,
      credentials: true,
    }),
  );
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());
  app.use(
    pinoHttp({
      logger,
      autoLogging: env.NODE_ENV !== "test",
    }),
  );

  // Unversioned ops probe
  app.use("/health", healthRouter);

  // Versioned API surface — feature routers mount here from Phase B1 onward.
  const api = express.Router();
  api.get("/", (_req, res) => {
    res.json({
      data: {
        name: "SAMU API",
        version: "v1",
        docs: "See DOCs/SAMU-API-Conventions.md",
      },
    });
  });
  api.use("/auth", authRouter);
  api.use("/users", usersRouter);
  api.use("/territories", territoriesRouter);
  api.use("/agents", agentsRouter);
  api.use("/leads", leadsRouter);
  api.use("/field-activities", activitiesRouter);
  api.use("/onboarding", onboardingRouter);
  api.use("/sales", salesRouter);
  api.use("/feedback", feedbackRouter);
  api.use("/insights", insightsRouter);
  api.use("/coap", coapRouter);
  api.use("/visits", visitsRouter);
  api.use("/fraud", fraudRouter);
  api.use("/monthly-reports", reportsRouter);
  api.use("/scorecards", scorecardsRouter);
  api.use("/maps", mapsRouter);
  api.use("/admin", adminRouter);
  api.use("/messaging", messagingRouter);
  api.use("/public", publicNetworkRouter);
  api.use("/public/visit-confirm", visitConfirmPublicRouter);
  api.use("/invite-links", inviteLinksRouter);
  api.use("/support", supportRouter);
  api.use("/training", trainingRouter);
  api.use("/coa-metrics", coaMetricsRouter);
  api.use("/coa-performance", coaPerformanceRouter);
  api.use("/stock/replacements", stockReplacementsRouter);
  api.use("/stock", stockRouter);
  api.use("/partners", partnersRouter);
  api.use("/staff-feedback", staffFeedbackRouter);
  api.use("/broadcasts", broadcastsRouter);
  api.use("/form-templates", formTemplatesRouter);
  api.use("/evaluations", evaluationsRouter);
  api.use("/location-moves", locationMovesRouter);
  api.use("/notifications", notificationsRouter);
  api.use("/visit-coverage", visitCoverageRouter);
  app.use("/api/v1", api);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
