import type { Request, Response, NextFunction } from "express";
import { retrievalService } from "./retrieval.service.js";
import { semanticSearchSchema } from "./search.validator.js";
import { AppError } from "../../utils/app-error.util.js";

export class SearchController {
  public async search(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const input = semanticSearchSchema.parse(req.body);
      const searchResponse = await retrievalService.search(userId, input);
      const diagnostics = retrievalService.getLastDiagnostics();
      const rerankApplied = diagnostics?.rerankApplied ?? false;

      let message = "Semantic search completed successfully";
      if (input.mode === "hybrid" && rerankApplied) {
        message = "Hybrid search with cross-encoder reranking completed successfully";
      } else if (input.mode === "hybrid") {
        message = "Hybrid search completed successfully";
      } else if (rerankApplied) {
        message = "Semantic search with cross-encoder reranking completed successfully";
      }

      res.status(200).json({
        success: true,
        message,
        data: searchResponse,
      });
    } catch (error) {
      next(error);
    }
  }

  public async semanticSearch(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    return this.search(req, res, next);
  }
}

export const searchController = new SearchController();
