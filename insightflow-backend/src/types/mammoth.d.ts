declare module "mammoth" {
  export interface MammothMessage {
    type: string;
    message: string;
  }

  export interface MammothResult {
    value: string;
    messages: MammothMessage[];
  }

  export interface MammothInput {
    buffer: Buffer;
  }

  export interface MammothHtmlOptions {
    styleMap?: string | string[];
    includeDefaultStyleMap?: boolean;
  }

  export function extractRawText(input: MammothInput): Promise<MammothResult>;
  export function convertToHtml(input: MammothInput, options?: MammothHtmlOptions): Promise<MammothResult>;
  export function convertToMarkdown(input: MammothInput, options?: unknown): Promise<MammothResult>;
}

