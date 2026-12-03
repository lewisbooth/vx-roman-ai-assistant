import type { ReplyDraftContent, ReplyStreamEvent } from "../../shared/reply-stream";
import { ConversationError } from "./errors.server";
import {
  claimReplyStream, pollReplyStream, releaseReplyStream, saveReplyProgress,
  type ReplyProgress,
} from "./reply-stream-repository.server";
import type { ProductGuideKind } from "../../shared/product-guides";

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

/** Local delivery is immediate. The writer shares one coalesced pending state with other replicas. */
export class ReplyEventChannel {
  private readonly subscribers = new Set<Subscriber>();
  private draft: ReplyDraftContent | null = null;
  private attempt = 1;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private streamRevision = 0;
  private readingGuides?: ProductGuideKind[];
  private draftRevision = 0;
  private writing = false;
  private dirty = false;
  private publicationFailed = false;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(readonly assistantId: string, private readonly writer = true) {}

  get readerCount() { return this.subscribers.size; }

  guideActivity(revision: number, kinds?: ProductGuideKind[]) {
    this.streamRevision = revision;
    this.readingGuides = kinds;
    this.publish();
    this.refresh();
  }

  private publish() {
    if (!this.writer || this.closed) return;
    this.dirty = true;
    if (this.writing || this.retry) return;
    this.dirty = false;
    this.writing = true;
    void saveReplyProgress(this.assistantId, {
      streamRevision: this.streamRevision, readingGuides: this.readingGuides,
      draftRevision: this.draftRevision, attempt: this.attempt, draft: this.draft,
    }).then(() => { this.publicationFailed = false; }).catch(() => {
      if (this.closed) return;
      if (!this.publicationFailed)
        console.warn("[Roman] Could not share pending reply progress.", { assistantId: this.assistantId });
      this.publicationFailed = true;
      this.retry = setTimeout(() => { this.retry = undefined; this.publish(); }, 1000);
    }).finally(() => {
      this.writing = false;
      if (this.dirty) this.publish();
    });
  }

  receive(progress: ReplyProgress) {
    if (this.closed || progress.draftRevision === this.draftRevision) return;
    this.draftRevision = progress.draftRevision;
    this.draft = progress.draft;
    this.attempt = progress.attempt;
    this.flushDraft();
  }

  updateDraft(draft: ReplyDraftContent | null) {
    if (this.closed || (!draft && !this.draft)) return;
    // A replacement attempt has a new identity even if a slow reader misses
    // its explicit retraction. Send the first words of each attempt immediately.
    const immediate = !draft || !this.draft || (!this.draft.text && !!draft.text);
    if (!draft) this.attempt++;
    this.draft = draft;
    this.draftRevision++;
    if (immediate) {
      this.flushDraft();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flushDraft(), 50);
    }
  }

  private flushDraft() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.publish();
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
    if (this.retry) clearTimeout(this.retry);
    this.timer = undefined;
    for (const subscriber of this.subscribers) subscriber.finish();
  }

  subscribe(signal: AbortSignal, onClose: () => void): ReadableStream<Uint8Array> {
    if (this.closed) { onClose(); return finishedReplyEvents(); }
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
          onClose();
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

interface Follower {
  channel: ReplyEventChannel;
  timer?: ReturnType<typeof setTimeout>;
}
const followers = new Map<string, Follower>();

/** Readers of the same remote turn share one bounded SQL polling loop per replica. */
function follow(assistantId: string, revision: number) {
  const current = followers.get(assistantId);
  if (current) return current;
  const follower: Follower = { channel: new ReplyEventChannel(assistantId, false) };
  followers.set(assistantId, follower);
  let streamRevision = 0;
  async function poll() {
    try {
      const row = await pollReplyStream(assistantId);
      if (followers.get(assistantId) !== follower) return;
      if (!row) { follower.channel.finish(); return; }
      const nextStreamRevision = row.progress?.streamRevision ?? 0;
      if (row.revision !== revision || streamRevision !== nextStreamRevision) follower.channel.refresh();
      revision = row.revision;
      streamRevision = nextStreamRevision;
      if (row.progress) follower.channel.receive(row.progress);
      follower.timer = setTimeout(() => void poll(), 200);
    } catch {
      console.warn("[Roman] Could not read pending reply progress.", { assistantId });
      follower.channel.finish();
    }
  }
  void poll();
  return follower;
}

export async function subscribeReplyEvents(id: string, signal: AbortSignal, local: () => ReplyEventChannel | undefined) {
  const lease = await claimReplyStream(id);
  if (!lease) return finishedReplyEvents();
  const owner = local();
  const follower = owner?.assistantId === lease.assistantId ? undefined : follow(lease.assistantId, lease.revision);
  const channel = follower?.channel ?? owner!;
  const detach = () => {
    if (follower && !channel.readerCount && followers.get(lease.assistantId) === follower) {
      followers.delete(lease.assistantId);
      clearTimeout(follower.timer);
    }
    void releaseReplyStream(lease.id).catch(() => {
      console.warn("[Roman] Could not release reply stream subscription.", { assistantId: lease.assistantId });
    });
  };
  try { return channel.subscribe(signal, detach); }
  catch (error) { detach(); throw error; }
}
