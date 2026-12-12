/**
 * A Server-Sent Events reader on web streams: it turns a `text/event-stream`
 * body into frames (`id`, `event`, `data`), dropping comments such as the
 * runtime's keep-alive lines. It ends when the body ends and throws when
 * the body errors (a dropped connection), so a caller can tell the two
 * apart. Breaking out of the loop cancels the body.
 */

export interface SseFrame {
  id?: string;
  event?: string;
  /** The frame's data lines joined by newlines. */
  data: string;
}

/** Parse one frame's lines; undefined for a block with no field (only comments). */
function frameOf(lines: string[]): SseFrame | undefined {
  let id: string | undefined;
  let event: string | undefined;
  const data: string[] = [];
  let any = false;
  for (const line of lines) {
    if (line === "" || line.startsWith(":")) continue;
    const at = line.indexOf(":");
    const field = at < 0 ? line : line.slice(0, at);
    const value = at < 0 ? "" : line.slice(at + 1).replace(/^ /, "");
    if (field === "id") id = value;
    else if (field === "event") event = value;
    else if (field === "data") data.push(value);
    else continue;
    any = true;
  }
  if (!any) return undefined;
  return { ...(id !== undefined ? { id } : {}), ...(event !== undefined ? { event } : {}), data: data.join("\n") };
}

/** Read the frames of an event stream body. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
        buffer += decoder.decode();
      } else {
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      // A CR at the end of a chunk may be the first half of a CRLF: keep it for the next one.
      const held = !done && buffer.endsWith("\r") ? "\r" : "";
      buffer = buffer.slice(0, buffer.length - held.length).replace(/\r\n?/g, "\n");
      let end = buffer.indexOf("\n\n");
      while (end >= 0) {
        const frame = frameOf(buffer.slice(0, end).split("\n"));
        buffer = buffer.slice(end + 2);
        if (frame) yield frame;
        end = buffer.indexOf("\n\n");
      }
      buffer += held;
      // A frame not closed by a blank line when the stream ends is incomplete: per the SSE rules it is dropped.
      if (done) return;
    }
  } finally {
    if (!done) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
