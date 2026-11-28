import { Router } from "express";
import { searchController } from "./search.controller.js";
import { authenticate } from "../../middlewares/authenticate.middleware.js";

const router = Router();

/**
 * All search operations require active authentication.
 */
router.use(authenticate);

/**
 * @route   POST /api/v1/search
 * @desc    Execute vector or hybrid retrieval across owned documents and retrieve ranked, traceable chunks
 * @access  Private
 */
router.post("/", (req, res, next) => searchController.search(req, res, next));

/**
 * @route   POST /api/v1/search/semantic
 * @desc    Execute semantic vector or hybrid retrieval across owned documents (backward-compatible)
 * @access  Private
 */
router.post("/semantic", (req, res, next) => searchController.semanticSearch(req, res, next));

export default router;
