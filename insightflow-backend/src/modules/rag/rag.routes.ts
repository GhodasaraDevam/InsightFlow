import { Router } from "express";
import { ragController } from "./rag.controller.js";
import { authenticate } from "../../middlewares/authenticate.middleware.js";

const router = Router();

/**
 * All answer generation operations require active authentication.
 */
router.use(authenticate);

/**
 * @route   POST /api/v1/answers
 * @desc    Generate a grounded, traceable answer with verified citations from retrieved documents
 * @access  Private
 */
router.post("/", ragController.generateAnswer);

export default router;
