export type SseFrame = { event: string; data: unknown };

/** Incremental SSE parser. Feed arbitrary text chunks; complete frames come out. Malformed JSON frames are dropped. */
export class SseParser {
  private buf = "";
  push(chunk: string): SseFrame[] {
    this.buf += chunk.replace(/\r\n/g, "\n");
    const out: SseFrame[] = [];
    let i: number;
    while ((i = this.buf.indexOf("\n\n")) >= 0) {
      const raw = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (!data.length) continue;
      try {
        out.push({ event, data: JSON.parse(data.join("\n")) });
      } catch {
        /* drop malformed frame */
      }
    }
    return out;
  }
}
