import type { Request, Response, NextFunction } from "express";
import { documentService } from "./document.service.js";
import { listDocumentsQuerySchema } from "./document.validator.js";
import { AppError } from "../../utils/app-error.util.js";

export class DocumentController {
  public async upload(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const document = await documentService.uploadDocument(userId, req.file);

      res.status(201).json({
        success: true,
        message: "Document uploaded successfully",
        data: {
          document,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  public async list(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const query = listDocumentsQuerySchema.parse(req.query);
      const result = await documentService.listDocuments(userId, query);

      res.status(200).json({
        success: true,
        message: "Documents retrieved successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  public async getById(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const documentId = req.params.id as string;
      const document = await documentService.getDocumentById(userId, documentId);

      res.status(200).json({
        success: true,
        message: "Document retrieved successfully",
        data: {
          document,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  public async download(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const documentId = req.params.id as string;
      const downloadResult = await documentService.getDownload(
        userId,
        documentId
      );

      if (downloadResult.type === "url") {
        res.status(200).json({
          success: true,
          message: "Temporary download URL generated successfully",
          data: {
            downloadUrl: downloadResult.downloadUrl,
            expiresAt: downloadResult.expiresAt,
            expiresInSeconds: downloadResult.expiresInSeconds,
          },
        });
        return;
      }

      // Local storage stream download
      res.setHeader("Content-Type", downloadResult.mimeType);
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${encodeURIComponent(downloadResult.originalName)}"; filename*=UTF-8''${encodeURIComponent(downloadResult.originalName)}`
      );
      if (downloadResult.fileSize) {
        res.setHeader("Content-Length", downloadResult.fileSize);
      }

      downloadResult.stream.on("error", (streamErr) => {
        if (!res.headersSent) {
          next(streamErr);
        } else {
          res.destroy(streamErr);
        }
      });

      res.on("close", () => {
        if (!downloadResult.stream.destroyed) {
          downloadResult.stream.destroy();
        }
      });

      downloadResult.stream.pipe(res);
    } catch (error) {
      next(error);
    }
  }

  public async delete(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const documentId = req.params.id as string;
      const result = await documentService.deleteDocument(userId, documentId);

      res.status(200).json({
        success: true,
        message: "Document deleted successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }
}

export const documentController = new DocumentController();

