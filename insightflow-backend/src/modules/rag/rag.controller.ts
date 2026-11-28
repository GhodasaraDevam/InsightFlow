import type { Request, Response, NextFunction } from "express";
import { groundedAnswerService, GroundedAnswerService } from "./grounded-answer.service.js";
import { generateAnswerSchema } from "./rag.validator.js";
import { AppError } from "../../utils/app-error.util.js";

export class RAGController {
  constructor(private readonly answerService: GroundedAnswerService = groundedAnswerService) {}

  public generateAnswer = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const input = generateAnswerSchema.parse(req.body);
      const answerResponse = await this.answerService.generateAnswer(userId, input);

      res.status(200).json({
        success: true,
        message: "Answer generated successfully",
        data: answerResponse,
      });
    } catch (error) {
      next(error);
    }
  };
}

export const ragController = new RAGController();
