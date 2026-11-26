import type { ConversationCredential } from "../../../shared/conversation";
import { parseReplyStreamEvent, type ReplyStreamEvent } from "../../../shared/reply-stream";

// Drafts are capped at 2,000 characters upstream. Bound unfinished lines and
// frames as well, since neither JSON validation nor the fetch reader does so.
const MAX_FRAME_LENGTH = 32_768;

/** The caller owns cancellation. A quiet or incompatible proxy falls back to snapshot reads. */
export async function followReplyEvents(
  access: ConversationCredential,
  controller: AbortController,
  onEvent: (event: ReplyStreamEvent) => void,
) {
  let watchdog = window.setTimeout(() => controller.abort(), 5_000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await window.fetch(`${access.apiBaseUrl}/${access.conversationId}/events`, {
      method: "GET", mode: "cors", credentials: "omit", redirect: "error", cache: "no-store",
      headers: { Accept: "text/event-stream", Authorization: `Bearer ${access.token}` },
      signal: controller.signal,
    });
    if (!response.ok || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/event-stream" || !response.body)
      throw new Error("Reply events are unavailable.");
    reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let line = "";
    let data: string[] = [];
    let frameLength = 0;
    let skipLF = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (controller.signal.aborted) return;
      if (done) {
        if (frameLength || decoder.decode()) throw new Error("Incomplete reply event.");
        return;
      }
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => controller.abort(), 35_000);
      const chunk = decoder.decode(value, { stream: true });
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const character = chunk[i];
        if (skipLF) {
          skipLF = false;
          if (character === "\n") {
            start = i + 1;
            continue;
          }
        }
        if (++frameLength > MAX_FRAME_LENGTH) throw new Error("Reply event is too large.");
        if (character !== "\n" && character !== "\r") continue;
        skipLF = character === "\r";
        line += chunk.slice(start, i);
        start = i + 1;
        if (!line) {
          if (data.length) onEvent(parseReplyStreamEvent(JSON.parse(data.join("\n"))));
          data = [];
          frameLength = 0;
        } else if (line === "data" || line.startsWith("data:")) {
          data.push(line.slice(line[5] === " " ? 6 : 5));
        }
        line = "";
      }
      line += chunk.slice(start);
    }
  } finally {
    window.clearTimeout(watchdog);
    controller.abort();
    if (reader) {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}
