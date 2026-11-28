import mongoose from "mongoose";
import { extractAndValidateDatabaseName } from "./test-env-guard.js";
import { env } from "../src/config/env.js";
import { User } from "../src/modules/users/user.model.js";
import { Session } from "../src/modules/sessions/session.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { ProcessingJob } from "../src/modules/processing-jobs/processing-job.model.js";
import { DocumentExtraction } from "../src/modules/document-processing/document-extraction.model.js";
import { DocumentChunk } from "../src/modules/document-chunks/document-chunk.model.js";
import { ChunkGeneration } from "../src/modules/document-chunks/chunk-generation.model.js";
import { DocumentEmbedding } from "../src/modules/embeddings/document-embedding.model.js";
import { EmbeddingGeneration } from "../src/modules/embeddings/embedding-generation.model.js";
import { EmbeddingOutbox } from "../src/modules/embeddings/embedding-outbox.model.js";
import { Conversation } from "../src/modules/conversations/conversation.model.js";
import { Message } from "../src/modules/messages/message.model.js";

export const connectTestDb = async (): Promise<void> => {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("Safety check failed: connectTestDb must only be called when NODE_ENV=test");
  }

  const testUri = process.env.TEST_MONGODB_URI;
  if (!testUri || testUri.trim().length === 0) {
    throw new Error(
      "Safety check failed: connectTestDb requires TEST_MONGODB_URI to be explicitly configured. " +
      "Refusing to fall back to default or development database. " +
      "Provide an isolated test database URI ending with '_test' or '-test'."
    );
  }

  extractAndValidateDatabaseName(testUri);

  // Consistency invariant: Ensure process.env.MONGODB_URI and env.MONGODB_URI
  // are strictly synchronized with the validated testUri before connecting
  process.env.MONGODB_URI = testUri.trim();
  if (env && env.MONGODB_URI !== testUri.trim()) {
    (env as any).MONGODB_URI = testUri.trim();
  }

  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(testUri, { serverSelectionTimeoutMS: 10000 });
  }
};

export const disconnectTestDb = async (): Promise<void> => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
};

export interface CleanupTestDataOptions {
  userIds?: Array<mongoose.Types.ObjectId | string>;
  emailPattern?: RegExp | string;
}

export const cleanupTestData = async (
  target: RegExp | string | CleanupTestDataOptions
): Promise<void> => {
  const isMocked = Object.prototype.hasOwnProperty.call(User, "find");

  // Guard 1: Strictly require readyState === 1 (Connected).
  // Immediately no-op during disconnected (0), connecting (2), or disconnecting (3) states
  // to prevent Mongoose operation buffering timeouts, unless running in an in-memory unit test with mocked models.
  if (mongoose.connection.readyState !== 1 && !isMocked) {
    return;
  }

  // Guard 2: Enforce fail-closed test-database isolation before real database deletion.
  if (mongoose.connection.readyState === 1) {
    const activeDbName = mongoose.connection.name;
    if (!activeDbName || (!activeDbName.endsWith("_test") && !activeDbName.endsWith("-test"))) {
      throw new Error(
        `Safety check failed: Refusing cleanup on database '${activeDbName ?? "unknown"}'. ` +
        `Cleanup operations are strictly restricted to databases ending with '_test' or '-test'.`
      );
    }
  }

  let userIds: mongoose.Types.ObjectId[] = [];

  if (
    typeof target === "object" &&
    !(target instanceof RegExp) &&
    "userIds" in target &&
    Array.isArray(target.userIds)
  ) {
    userIds = target.userIds.map((id) => (typeof id === "string" ? new mongoose.Types.ObjectId(id) : id));
  } else {
    const emailPattern =
      typeof target === "object" &&
      !(target instanceof RegExp) &&
      "emailPattern" in target &&
      target.emailPattern
        ? target.emailPattern
        : (target as RegExp | string);

    const users = await User.find({ email: emailPattern });
    userIds = users.map((u) => u._id);
  }

  if (userIds.length > 0) {
    const models = [
      DocumentEmbedding,
      EmbeddingGeneration,
      EmbeddingOutbox,
      DocumentChunk,
      ChunkGeneration,
      Message,
      Conversation,
      DocumentExtraction,
      ProcessingJob,
      DocumentModel,
      Session,
    ];

    for (const model of models) {
      if (
        mongoose.connection.readyState === 1 ||
        Object.prototype.hasOwnProperty.call(model, "deleteMany")
      ) {
        await (model as any).deleteMany({ userId: { $in: userIds } });
      }
    }

    if (
      mongoose.connection.readyState === 1 ||
      Object.prototype.hasOwnProperty.call(User, "deleteMany")
    ) {
      await User.deleteMany({ _id: { $in: userIds } });
    }
  }
};
