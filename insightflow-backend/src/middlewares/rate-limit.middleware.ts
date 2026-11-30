import { rateLimit } from "express-rate-limit";
import type { Request, Response } from "express";
import { env } from "../config/env.js";

export interface RateLimiterConfig {
  windowMs?: number;
  limit: number;
  message: string;
  detailMessage: string;
  field?: string;
  skip?: () => boolean;
}

export const createRateLimiter = (options: RateLimiterConfig) => {
  return rateLimit({
    windowMs: options.windowMs ?? 15 * 60 * 1000,
    limit: options.limit,
    standardHeaders: true,
    legacyHeaders: false,
    skip: options.skip ?? (() => env.NODE_ENV === "test" || process.env.NODE_ENV === "test"),
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        success: false,
        message: options.message,
        errors: [
          {
            field: options.field ?? "rateLimit",
            message: options.detailMessage,
          },
        ],
      });
    },
  });
};

/**
 * Strict rate limiter for sensitive authentication endpoints (login, register).
 * Limits to 10 requests per 15 minutes per IP in production/development.
 * Skipped in test environment to allow automated test suites to run.
 */
export const authRateLimiter = createRateLimiter({
  limit: 10,
  message: "Too many requests. Please wait a few minutes before trying again.",
  detailMessage: "Rate limit exceeded. Try again in 15 minutes.",
});

/**
 * Moderate rate limiter for token refresh attempts.
 * Limits to 30 requests per 15 minutes per IP in production/development.
 * Skipped in test environment to allow automated test suites to run.
 */
export const refreshRateLimiter = createRateLimiter({
  limit: 30,
  message: "Too many refresh attempts. Please slow down.",
  detailMessage: "Refresh rate limit exceeded.",
});

/**
 * Rate limiter for document uploads to prevent abuse and denial of service.
 * Allows up to 20 uploads per 15 minutes per IP.
 * Skipped in test environment.
 */
export const uploadRateLimiter = createRateLimiter({
  limit: 20,
  message: "Upload rate limit exceeded. Please wait a few minutes before uploading again.",
  detailMessage: "Too many file upload requests.",
});
