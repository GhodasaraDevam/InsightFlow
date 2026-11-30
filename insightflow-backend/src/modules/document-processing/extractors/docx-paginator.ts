import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { env } from "../../../config/env.js";
import { extractPdfPageCount } from "./pdf-extractor.js";

export type DocxPaginationResult =
  | { pageCount: number; pageCountAvailable: true }
  | { pageCount: null; pageCountAvailable: false; reason?: string };

export type DocxToPdfConverter = (
  inputPath: string,
  outputDir: string,
  profileDir: string,
  signal?: AbortSignal
) => Promise<void>;

export interface DocxPaginatorOptions {
  enabled?: boolean;
  libreOfficePath?: string;
  timeoutMs?: number;
  concurrency?: number;
  convertToPdf?: DocxToPdfConverter;
}

const CANDIDATE_LIBREOFFICE_PATHS: readonly string[] =
  process.platform === "darwin"
    ? [
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        "/opt/homebrew/bin/soffice",
        "/usr/local/bin/soffice",
      ]
    : process.platform === "win32"
      ? [
          "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
          "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
        ]
      : [
          "/usr/bin/soffice",
          "/usr/bin/libreoffice",
          "/usr/local/bin/soffice",
          "/usr/local/bin/libreoffice",
        ];

/**
 * Simple FIFO semaphore to bound concurrent LibreOffice conversions
 * and prevent excessive CPU or memory usage.
 */
class ConcurrencySemaphore {
  private activeCount = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
  }

  public async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error("DOCX pagination aborted while waiting for conversion slot");
    }

    if (this.activeCount < this.limit) {
      this.activeCount++;
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(grant);
        if (idx !== -1) {
          this.waiters.splice(idx, 1);
        }
        reject(new Error("DOCX pagination aborted while waiting for conversion slot"));
      };

      const grant = () => {
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        resolve();
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.waiters.push(grant);
    });
  }

  public release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.activeCount = Math.max(0, this.activeCount - 1);
    }
  }
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveLibreOfficeBinary(configuredPath?: string): Promise<string> {
  if (configuredPath && configuredPath.trim().length > 0) {
    return configuredPath.trim();
  }

  for (const candidate of CANDIDATE_LIBREOFFICE_PATHS) {
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }

  return "soffice";
}

function runLibreOfficeConversion(
  binaryPath: string,
  inputPath: string,
  outputDir: string,
  profileDir: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const controller = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const onParentAbort = () => {
      controller.abort();
    };

    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new Error("DOCX pagination aborted before LibreOffice invocation"));
        return;
      }
      signal.addEventListener("abort", onParentAbort, { once: true });
    }

    const args = [
      "--headless",
      "--nologo",
      "--nodefault",
      "--nofirststartwizard",
      "--norestore",
      `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
      "--convert-to",
      "pdf",
      "--outdir",
      outputDir,
      inputPath,
    ];

    execFile(
      binaryPath,
      args,
      {
        signal: controller.signal,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          HOME: profileDir,
        },
      },
      (error, _stdout, stderr) => {
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", onParentAbort);
        }

        if (error) {
          if (timedOut) {
            reject(new Error(`LibreOffice conversion timed out after ${timeoutMs}ms`));
            return;
          }
          const errWithCode = error as Error & { code?: string };
          if (errWithCode.code === "ENOENT") {
            reject(new Error(`LibreOffice binary not found (${binaryPath})`));
            return;
          }
          const detail = stderr?.trim() || error.message;
          reject(new Error(`LibreOffice conversion failed: ${detail}`));
          return;
        }

        resolve();
      }
    );
  });
}

/**
 * Calculates actual rendered page counts for DOCX buffers by converting them
 * to a temporary PDF via LibreOffice in headless mode and counting the PDF pages.
 *
 * Failures are non-fatal: if LibreOffice is unavailable, times out, or fails
 * on a document, text extraction still succeeds and pageCountAvailable=false.
 */
export class DocxPaginator {
  private readonly enabled: boolean;
  private readonly libreOfficePath?: string;
  private readonly timeoutMs: number;
  private readonly semaphore: ConcurrencySemaphore;
  private readonly customConverter?: DocxToPdfConverter;

  constructor(options?: DocxPaginatorOptions) {
    this.enabled = options?.enabled ?? env.DOCX_PAGINATION_ENABLED;
    this.libreOfficePath = options?.libreOfficePath ?? env.LIBREOFFICE_PATH;
    this.timeoutMs = options?.timeoutMs ?? env.DOCX_PAGINATION_TIMEOUT_MS;
    this.semaphore = new ConcurrencySemaphore(
      options?.concurrency ?? env.DOCX_PAGINATION_CONCURRENCY
    );
    this.customConverter = options?.convertToPdf;
  }

  public async countPages(
    buffer: Buffer,
    signal?: AbortSignal
  ): Promise<DocxPaginationResult> {
    if (!this.enabled) {
      return { pageCount: null, pageCountAvailable: false, reason: "disabled" };
    }

    if (!buffer || buffer.length === 0) {
      return { pageCount: null, pageCountAvailable: false, reason: "empty_buffer" };
    }

    if (signal?.aborted) {
      return { pageCount: null, pageCountAvailable: false, reason: "aborted" };
    }

    let acquired = false;
    let tempDir: string | null = null;

    try {
      await this.semaphore.acquire(signal);
      acquired = true;

      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "insightflow-docx-"));
      const inputPath = path.join(tempDir, "document.docx");
      const outputDir = path.join(tempDir, "out");
      const profileDir = path.join(tempDir, "profile");
      const expectedPdfPath = path.join(outputDir, "document.pdf");

      await fs.mkdir(outputDir, { recursive: true });
      await fs.mkdir(profileDir, { recursive: true });
      await fs.writeFile(inputPath, buffer);

      if (this.customConverter) {
        await this.customConverter(inputPath, outputDir, profileDir, signal);
      } else {
        const binaryPath = await resolveLibreOfficeBinary(this.libreOfficePath);
        await runLibreOfficeConversion(
          binaryPath,
          inputPath,
          outputDir,
          profileDir,
          this.timeoutMs,
          signal
        );
      }

      const pdfBuffer = await fs.readFile(expectedPdfPath);
      const pageCount = await extractPdfPageCount(pdfBuffer);

      return {
        pageCount,
        pageCountAvailable: true,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Do not expose temp paths in logs or upstream results
      const sanitizedMessage = tempDir ? message.split(tempDir).join("<tmp>") : message;
      console.warn(`[DocxPaginator] Pagination unavailable: ${sanitizedMessage}`);

      return {
        pageCount: null,
        pageCountAvailable: false,
        reason: "conversion_failed",
      };
    } finally {
      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {
          // Best-effort cleanup
        });
      }
      if (acquired) {
        this.semaphore.release();
      }
    }
  }
}

export const docxPaginator = new DocxPaginator();
