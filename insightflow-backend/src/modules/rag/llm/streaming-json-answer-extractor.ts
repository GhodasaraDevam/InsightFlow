export class StreamingJsonAnswerExtractor {
  private state: "searching" | "inside_answer" | "finished" = "searching";
  private buffer = "";
  private escapeBuffer = "";
  private pendingHighSurrogate: number | null = null;

  constructor(private readonly onDelta?: (delta: string) => void | Promise<void>) {}

  public get isFinished(): boolean {
    return this.state === "finished";
  }

  public get currentState(): "searching" | "inside_answer" | "finished" {
    return this.state;
  }

  public async feed(chunk: string): Promise<void> {
    if (this.state === "finished") {
      return;
    }

    if (this.state === "searching") {
      this.buffer += chunk;
      const match = /"answer"\s*:\s*"/.exec(this.buffer);
      if (match) {
        this.state = "inside_answer";
        const answerStartIndex = match.index + match[0].length;
        const remainder = this.buffer.slice(answerStartIndex);
        this.buffer = "";
        if (remainder.length > 0) {
          await this.feedAnswerContent(remainder);
        }
      }
      return;
    }

    if (this.state === "inside_answer") {
      await this.feedAnswerContent(chunk);
    }
  }

  private async feedAnswerContent(text: string): Promise<void> {
    let unescapedDelta = "";

    const flushHighSurrogate = () => {
      if (this.pendingHighSurrogate !== null) {
        unescapedDelta += String.fromCharCode(this.pendingHighSurrogate);
        this.pendingHighSurrogate = null;
      }
    };

    for (let i = 0; i < text.length; i++) {
      if (this.state === "finished") {
        break;
      }

      const char = text[i];

      // Handle in-flight escape sequence
      if (this.escapeBuffer.length > 0) {
        if (this.escapeBuffer === "\\") {
          if (char === '"') {
            flushHighSurrogate();
            unescapedDelta += '"';
            this.escapeBuffer = "";
          } else if (char === "\\") {
            flushHighSurrogate();
            unescapedDelta += "\\";
            this.escapeBuffer = "";
          } else if (char === "/") {
            flushHighSurrogate();
            unescapedDelta += "/";
            this.escapeBuffer = "";
          } else if (char === "b") {
            flushHighSurrogate();
            unescapedDelta += "\b";
            this.escapeBuffer = "";
          } else if (char === "f") {
            flushHighSurrogate();
            unescapedDelta += "\f";
            this.escapeBuffer = "";
          } else if (char === "n") {
            flushHighSurrogate();
            unescapedDelta += "\n";
            this.escapeBuffer = "";
          } else if (char === "r") {
            flushHighSurrogate();
            unescapedDelta += "\r";
            this.escapeBuffer = "";
          } else if (char === "t") {
            flushHighSurrogate();
            unescapedDelta += "\t";
            this.escapeBuffer = "";
          } else if (char === "u") {
            this.escapeBuffer = "\\u";
          } else {
            // Unrecognized escape: emit raw and reset
            flushHighSurrogate();
            unescapedDelta += "\\" + char;
            this.escapeBuffer = "";
          }
          continue;
        }

        if (this.escapeBuffer.startsWith("\\u")) {
          this.escapeBuffer += char;
          if (this.escapeBuffer.length === 6) {
            // Full \uXXXX collected
            const hex = this.escapeBuffer.slice(2);
            const code = Number.parseInt(hex, 16);
            if (!Number.isNaN(code)) {
              if (code >= 0xd800 && code <= 0xdbff) {
                // High surrogate
                flushHighSurrogate();
                this.pendingHighSurrogate = code;
              } else if (
                code >= 0xdc00 &&
                code <= 0xdfff &&
                this.pendingHighSurrogate !== null
              ) {
                // Low surrogate matching active high surrogate
                unescapedDelta += String.fromCharCode(this.pendingHighSurrogate, code);
                this.pendingHighSurrogate = null;
              } else {
                flushHighSurrogate();
                unescapedDelta += String.fromCharCode(code);
              }
            } else {
              flushHighSurrogate();
              unescapedDelta += this.escapeBuffer;
            }
            this.escapeBuffer = "";
          }
          continue;
        }
      }

      // Normal character processing
      if (char === "\\") {
        this.escapeBuffer = "\\";
        continue;
      }

      if (char === '"') {
        flushHighSurrogate();
        this.state = "finished";
        if (unescapedDelta.length > 0 && this.onDelta) {
          await this.onDelta(unescapedDelta);
          unescapedDelta = "";
        }
        return;
      }

      flushHighSurrogate();
      unescapedDelta += char;
    }

    if (unescapedDelta.length > 0 && this.onDelta) {
      await this.onDelta(unescapedDelta);
    }
  }
}
