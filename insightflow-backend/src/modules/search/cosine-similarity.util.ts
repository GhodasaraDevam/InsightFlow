import { SearchError } from "./search.types.js";

/**
 * Validates a query vector for local vector similarity search.
 * Rejects empty, non-array, dimension-mismatched, non-finite, or zero-magnitude vectors.
 */
export function validateQueryVector(
  vector: unknown,
  expectedDimensions?: number
): asserts vector is number[] {
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new SearchError("Query vector must be a non-empty array of numbers", 400);
  }

  if (expectedDimensions !== undefined && vector.length !== expectedDimensions) {
    throw new SearchError(
      `Query vector dimension (${vector.length}) does not match expected dimensions (${expectedDimensions})`,
      400
    );
  }

  let normSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const val = vector[i];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new SearchError(
        `Query vector contains non-finite number at index ${i}: ${val}`,
        400
      );
    }
    normSq += val * val;
  }

  if (normSq <= 0) {
    throw new SearchError("Query vector cannot have zero magnitude", 400);
  }
}

/**
 * Validates a stored vector before computing similarity.
 * Returns true if valid, false if corrupted/invalid without crashing the caller.
 */
export function isValidStoredVector(
  vector: unknown,
  expectedDimensions?: number
): vector is number[] {
  if (!Array.isArray(vector) || vector.length === 0) {
    return false;
  }

  if (expectedDimensions !== undefined && vector.length !== expectedDimensions) {
    return false;
  }

  let normSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const val = vector[i];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      return false;
    }
    normSq += val * val;
  }

  return normSq > 0;
}

/**
 * Computes exact cosine similarity between two numeric vectors:
 * similarity = dot(A, B) / (norm(A) * norm(B))
 *
 * Handles floating-point precision bounds [-1.0, 1.0].
 */
export function computeCosineSimilarity(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new SearchError("Vectors must be arrays", 400);
  }
  if (a.length === 0 || b.length === 0) {
    throw new SearchError("Vectors cannot be empty", 400);
  }
  if (a.length !== b.length) {
    throw new SearchError(
      `Vector dimension mismatch: vector A has ${a.length} dimensions, vector B has ${b.length} dimensions`,
      400
    );
  }

  let dotProduct = 0;
  let normASq = 0;
  let normBSq = 0;

  for (let i = 0; i < a.length; i++) {
    const valA = a[i];
    const valB = b[i];

    if (!Number.isFinite(valA) || !Number.isFinite(valB)) {
      throw new SearchError(
        `Vector contains non-finite value at index ${i}: A=${valA}, B=${valB}`,
        400
      );
    }

    dotProduct += valA * valB;
    normASq += valA * valA;
    normBSq += valB * valB;
  }

  if (normASq <= 0 || normBSq <= 0) {
    throw new SearchError("Cosine similarity cannot be computed for a zero-magnitude vector", 400);
  }

  const normA = Math.sqrt(normASq);
  const normB = Math.sqrt(normBSq);
  const rawSimilarity = dotProduct / (normA * normB);

  // Precision clamp to [-1.0, 1.0] to safeguard against float precision artifacts
  if (rawSimilarity > 1.0 || Math.abs(1.0 - rawSimilarity) < 1e-12) return 1.0;
  if (rawSimilarity < -1.0 || Math.abs(-1.0 - rawSimilarity) < 1e-12) return -1.0;

  return rawSimilarity;
}
