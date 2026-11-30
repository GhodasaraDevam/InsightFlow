import type { Request, Response, NextFunction } from "express";
import multer from "multer";
import { ZodError } from "zod";
import { AppError } from "../utils/app-error.util.js";
import { env } from "../config/env.js";

export const errorHandler = (
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void => {
  // Operational AppError
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      success: false,
      message: err.message,
      errors: err.errors || [],
    });
    return;
  }

  // Multer upload errors
  if (err instanceof multer.MulterError) {
    let message = "File upload failed";
    if (err.code === "LIMIT_FILE_SIZE") {
      const maxMb = Math.round(env.MAX_UPLOAD_SIZE_BYTES / (1024 * 1024));
      const limitLabel = maxMb >= 1 ? `${maxMb}MB` : `${env.MAX_UPLOAD_SIZE_BYTES} bytes`;
      message = `File exceeds maximum permitted size of ${limitLabel}`;
    } else if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") {
      message = `Invalid upload request: ${err.message}`;
    }
    res.status(400).json({
      success: false,
      message,
      errors: [{ field: err.field || "file", message: err.message }],
    });
    return;
  }

  // Zod schema validation errors
  if (err instanceof ZodError) {
    const formattedErrors = err.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    }));

    res.status(400).json({
      success: false,
      message: "Validation failed",
      errors: formattedErrors,
    });
    return;
  }

  // JSON parse error in body parser
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({
      success: false,
      message: "Malformed JSON payload in request body",
      errors: [{ message: err.message }],
    });
    return;
  }

  // Mongoose duplicate key error (code 11000)
  if (typeof err === "object" && err !== null && "code" in err && (err as { code: number }).code === 11000) {
    const keyPattern = (err as { keyPattern?: Record<string, number> }).keyPattern;
    const field = keyPattern ? Object.keys(keyPattern)[0] : "field";
    res.status(409).json({
      success: false,
      message: `${field === "email" ? "Email" : field} is already in use`,
      errors: [{ field, message: `${field} already exists` }],
    });
    return;
  }

  // Internal unhandled errors
  console.error("Unhandled error:", err);

  const message = env.NODE_ENV === "production" ? "Internal server error" : (err as Error)?.message || "Internal server error";

  res.status(500).json({
    success: false,
    message,
    errors: [],
  });
};
