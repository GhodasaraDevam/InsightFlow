import { Router } from "express";
import { conversationController } from "./conversation.controller.js";
import { authenticate } from "../../middlewares/authenticate.middleware.js";

const router = Router();

// All conversation and message endpoints require authentication
router.use(authenticate);

router.post("/", conversationController.create);
router.get("/", conversationController.list);
router.get("/:conversationId", conversationController.getById);
router.patch("/:conversationId", conversationController.update);
router.delete("/:conversationId", conversationController.delete);

router.get("/:conversationId/messages", conversationController.listMessages);
router.post("/:conversationId/messages", conversationController.postMessage);
router.post("/:conversationId/messages/stream", conversationController.postMessageStream);

export default router;
