import { Router } from "express";
import { authController } from "./auth.controller.js";
import { userController } from "../users/user.controller.js";
import { authenticate } from "../../middlewares/authenticate.middleware.js";
import { validateCsrfProtection } from "../../middlewares/csrf.middleware.js";
import {
  authRateLimiter,
  refreshRateLimiter,
} from "../../middlewares/rate-limit.middleware.js";

const router = Router();

router.post(
  "/register",
  authRateLimiter,
  (req, res, next) => authController.register(req, res, next)
);

router.post(
  "/login",
  authRateLimiter,
  (req, res, next) => authController.login(req, res, next)
);

router.post(
  "/refresh",
  refreshRateLimiter,
  validateCsrfProtection,
  (req, res, next) => authController.refresh(req, res, next)
);

router.post(
  "/logout",
  authenticate,
  validateCsrfProtection,
  (req, res, next) => authController.logout(req, res, next)
);

router.post(
  "/logout-all",
  authenticate,
  validateCsrfProtection,
  (req, res, next) => authController.logoutAll(req, res, next)
);

/**
 * @route   GET /api/v1/auth/me
 * @desc    Get current authenticated user profile (alias for /api/v1/users/me)
 * @access  Private
 */
router.get(
  "/me",
  authenticate,
  (req, res, next) => userController.getProfile(req, res, next)
);

export default router;
