import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";
import { env } from "./config/env.js";
import authRoutes from "./modules/auth/auth.routes.js";
import userRoutes from "./modules/users/user.routes.js";
import documentRoutes from "./modules/documents/document.routes.js";
import searchRoutes from "./modules/search/search.routes.js";
import answerRoutes from "./modules/rag/rag.routes.js";
import conversationRoutes from "./modules/conversations/conversation.routes.js";
import { errorHandler } from "./middlewares/error-handler.middleware.js";

/**
 * Configures Express proxy trust using an explicit hop count.
 * A hop count of 0 disables proxy header trust (safe default for direct local/test traffic).
 * A positive integer (e.g. 1 behind Caddy) trusts exactly that many immediate reverse-proxy hops.
 */
export function configureTrustProxy(
  targetApp: Express,
  hops: number = env.TRUST_PROXY_HOPS
): void {
  targetApp.set("trust proxy", hops > 0 ? hops : false);
}

const app = express();

configureTrustProxy(app, env.TRUST_PROXY_HOPS);

app.use(helmet());

const allowedFrontendOrigin = new URL(env.FRONTEND_URL).origin;

app.use(
  cors({
    origin: [allowedFrontendOrigin, env.FRONTEND_URL],
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Requested-With",
      "X-InsightFlow-Client",
      "X-Request-Id",
      "Accept",
      "Cache-Control",
      "Last-Event-ID",
    ],
  })
);

app.use(cookieParser());
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// Health check (liveness probe): confirms the process is alive without external dependencies
app.get("/api/v1/health", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "InsightFlow backend is running",
    data: {
      application: "InsightFlow",
      status: "healthy",
    },
  });
});

// Readiness check: verifies database connection and bounded ping
app.get("/api/v1/ready", async (_req, res) => {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return res.status(503).json({
      success: false,
      message: "InsightFlow backend is not ready: database is not connected",
      data: {
        application: "InsightFlow",
        status: "not_ready",
        database: "disconnected",
      },
    });
  }

  try {
    const pingPromise = mongoose.connection.db.admin().ping();
    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error("Database ping timed out")), 2000);
    });

    try {
      await Promise.race([pingPromise, timeoutPromise]);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }

    return res.status(200).json({
      success: true,
      message: "InsightFlow backend is ready",
      data: {
        application: "InsightFlow",
        status: "ready",
        database: "connected",
      },
    });
  } catch {
    return res.status(503).json({
      success: false,
      message: "InsightFlow backend is not ready: database ping failed",
      data: {
        application: "InsightFlow",
        status: "not_ready",
        database: "unhealthy",
      },
    });
  }
});

// Authentication, User & Document routes
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/users", userRoutes);
app.use("/api/v1/documents", documentRoutes);
app.use("/api/v1/search", searchRoutes);
app.use("/api/v1/answers", answerRoutes);
app.use("/api/v1/conversations", conversationRoutes);

// 404 Not Found handler
app.use((_req, res) => {
  res.status(404).json({
    success: false,
    message: "Requested endpoint does not exist",
    errors: [],
  });
});

// Centralized error handler
app.use(errorHandler);

export default app;
