import type { ReplyDraftContent, ReplyStreamEvent } from "../../shared/reply-stream";
import { ConversationError } from "./errors.server";

function frame(event: ReplyStreamEvent) {
  return new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
}

/** A missed or completed turn always reconciles from the authenticated snapshot. */
export function finishedReplyEvents() {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(frame({ type: "refresh" }));
      controller.close();
    },
  });
}

interface Subscriber {
  notify: (type: ReplyStreamEvent["type"]) => void;
  finish: () => void;
}

/** Owned by one text turn. The bounded, validated model draft is never persisted. */
export class ReplyEventChannel {
  private readonly subscribers = new Set<Subscriber>();
  private draft: ReplyDraftContent | null = null;
  private attempt = 1;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly assistantId: string) {}

  updateDraft(draft: ReplyDraftContent | null) {
    if (this.closed || (!draft && !this.draft)) return;
    // A replacement attempt has a new identity even if a slow reader misses
    // its explicit retraction. Send the first words of each attempt immediately.
    const immediate = !draft || !this.draft || (!this.draft.text && !!draft.text);
    if (!draft) this.attempt++;
    this.draft = draft;
    if (!this.subscribers.size) return;
    if (immediate) {
      this.flushDraft();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flushDraft(), 50);
    }
  }

  private flushDraft() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const subscriber of this.subscribers) subscriber.notify("draft");
  }

  refresh() {
    for (const subscriber of this.subscribers) subscriber.notify("refresh");
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    this.draft = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const subscriber of this.subscribers) subscriber.finish();
  }

  subscribe(signal: AbortSignal): ReadableStream<Uint8Array> {
    if (this.closed) return finishedReplyEvents();
    if (this.subscribers.size >= 4)
      throw new ConversationError(429, "This chat already has several open connections.");

    let pull: () => void;
    let detach: () => void;
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        let needsRefresh = true;
        let needsDraft = !!this.draft || this.attempt > 1;
        let detached = false;
        // Each reader buffers one frame. While blocked, retain only the two
        // pending flags and encode the latest state once the reader catches up.
        pull = () => {
          if (detached || (controller.desiredSize ?? 0) <= 0) return;
          if (needsRefresh) {
            needsRefresh = false;
            controller.enqueue(frame({ type: "refresh" }));
          } else if (needsDraft) {
            needsDraft = false;
            controller.enqueue(frame({
              type: "draft", assistantId: this.assistantId,
              attempt: this.attempt, draft: this.draft,
            }));
          }
        };
        const subscriber: Subscriber = {
          notify: (type) => {
            if (type === "refresh") needsRefresh = true;
            else needsDraft = true;
            pull();
          },
          finish: () => {
            // Enqueue the terminal wake even if a previous frame is buffered.
            controller.enqueue(frame({ type: "refresh" }));
            close();
          },
        };
        const close = () => { detach(); controller.close(); };
        const heartbeat = setInterval(() => {
          if ((controller.desiredSize ?? 0) > 0)
            controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
        }, 15_000);
        const lifetime = setTimeout(subscriber.finish, 100_000);
        detach = () => {
          if (detached) return;
          detached = true;
          clearInterval(heartbeat);
          clearTimeout(lifetime);
          signal.removeEventListener("abort", close);
          this.subscribers.delete(subscriber);
        };
        this.subscribers.add(subscriber);
        signal.addEventListener("abort", close, { once: true });
        if (signal.aborted) close();
        else pull();
      },
      pull: () => pull(),
      cancel: () => detach(),
    });
  }
}
