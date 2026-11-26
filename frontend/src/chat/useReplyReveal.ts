import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ConversationMessage } from "../../../shared/conversation";
import type { ReplyDraft } from "../../../shared/reply-stream";
import { prepareRichText, type PreparedRichText } from "./RichText";

type TextPart = Extract<ConversationMessage["parts"][number], { type: "text" }>;
type RevealedPart = {
  key: string;
  part: TextPart;
  source: string;
  pending: boolean;
  prepared: PreparedRichText;
  visible: number;
  fresh: boolean;
};
type ReplyReveal = {
  messages: readonly ConversationMessage[];
  parts: RevealedPart[];
  charactersPerMs: number;
};
type Opening = { assistantId: string; source: string; visible: number };

function lastCustomerIndex(messages: readonly ConversationMessage[]) {
  let index = -1;
  messages.forEach((message, position) => {
    if (message.role === "user") index = position;
  });
  return index;
}

/** Display state only: snapshots, tool execution and question ownership stay unchanged. */
export function reconcileReplyReveal(
  previous: ReplyReveal | undefined,
  messages: readonly ConversationMessage[],
  reducedMotion = false,
  opening?: Opening,
): ReplyReveal {
  const existing = new Map(previous?.parts.map((part) => [part.key, part]));
  const lastCustomer = lastCustomerIndex(messages);
  const previousStart = Math.min(
    ...(previous?.messages.flatMap((message) =>
      typeof message.sequence === "number" ? [message.sequence] : [],
    ) ?? []),
  );
  let committedLength = 0;
  const parts = messages.flatMap((message, messageIndex) => {
    if (message.role !== "assistant") return [];
    const voice = message.parts.some((part) => part.type === "voice");
    return message.parts.flatMap((part, partIndex) => {
      if (part.type !== "text") return [];
      const key = `${message.id}:${partIndex}`;
      const old = existing.get(key);
      const pending = message.status === "pending";
      const prepared =
        old?.source === part.text && old.pending === pending
          ? old.prepared
          : prepareRichText(part.text, pending);
      const historical =
        !!previous &&
        Number.isFinite(previousStart) &&
        typeof message.sequence === "number" &&
        message.sequence < previousStart;
      const fresh = old?.fresh ?? (!historical && (!!previous || pending));
      const animate =
        fresh &&
        !reducedMotion &&
        !voice &&
        messageIndex > lastCustomer &&
        message.status !== "failed";
      // Final replies can replace a streamed draft under the same ID. Keep the
      // displayed extent, clamped to the new safe text, rather than replaying it.
      const previewed = !pending && partIndex === 0 && opening?.assistantId === message.id &&
        part.text.trimStart().startsWith(opening.source) ? opening.visible : 0;
      const visible = animate
        ? Math.min(Math.max(old?.visible ?? 0, previewed), prepared.length)
        : prepared.length;
      if (animate && !pending) committedLength += prepared.length;
      return [
        {
          key,
          part,
          source: part.text,
          pending,
          prepared,
          visible,
          fresh,
        },
      ];
    });
  });
  return { messages, parts, charactersPerMs: Math.max(0.12, committedLength / 1500) };
}

/** One budget across text parts preserves their order when a whole turn arrives. */
export function advanceReplyReveal(
  state: ReplyReveal,
  elapsedMs: number,
): ReplyReveal {
  let budget = Math.max(0, elapsedMs) * state.charactersPerMs;
  let changed = false;
  const parts = state.parts.map((part) => {
    const remaining = part.prepared.length - part.visible;
    if (!remaining || budget <= 0) return part;
    const amount = Math.min(remaining, budget);
    budget -= amount;
    changed = true;
    return { ...part, visible: part.visible + amount };
  });
  return changed ? { ...state, parts } : state;
}

export function useReplyReveal(
  messages: readonly ConversationMessage[],
  onContentChange: () => void,
  draft?: ReplyDraft | null,
) {
  // Only parse the opening that can fit in the fixed preview. Wait for a
  // word boundary so the last word never jumps between lines mid-token.
  const openingSource = draft?.text.trimStart().slice(0, 320).replace(/\S*$/u, "").trimEnd() ?? "";
  const assistantId = draft?.assistantId;
  const opening = useMemo(() => assistantId && openingSource
    ? { assistantId, source: openingSource, prepared: prepareRichText(openingSource, true) }
    : undefined, [assistantId, openingSource]);
  const lastOpening = useRef<Opening>();
  const onDraftVisible = useCallback((visible: number) => {
    lastOpening.current = opening && { assistantId: opening.assistantId, source: opening.source, visible };
  }, [opening]);
  useLayoutEffect(() => {
    if (!opening) lastOpening.current = undefined;
  }, [opening]);
  const [motion] = useState(() => window.matchMedia?.("(prefers-reduced-motion: reduce)"));
  const [state, setState] = useState(() =>
    reconcileReplyReveal(undefined, messages, motion?.matches),
  );
  // Reconcile before committing the new snapshot so complete text blocks cannot
  // flash at full length for a frame before an effect runs.
  let current = state;
  if (state.messages !== messages) {
    current = reconcileReplyReveal(state, messages, motion?.matches, lastOpening.current);
    setState(current);
  }
  const remaining = current.parts.reduce(
    (total, part) => total + (part.prepared.length - part.visible),
    0,
  );
  const lastTick = useRef<number>();
  useLayoutEffect(() => {
    if (!remaining) {
      lastTick.current = undefined;
      return;
    }
    const now = performance.now();
    const started = lastTick.current ?? now;
    lastTick.current = started;
    const untilNextTick = Math.min(32, remaining / current.charactersPerMs) - (now - started);
    const timer = window.setTimeout(() => {
      const now = performance.now();
      lastTick.current = now;
      setState((value) => advanceReplyReveal(value, motion?.matches ? Infinity : now - started));
    }, Math.max(0, Math.ceil(untilNextTick)));
    return () => window.clearTimeout(timer);
  }, [remaining, current.charactersPerMs, motion]);

  const visibleCharacters = current.parts.reduce(
    (total, part) => total + Math.floor(part.visible),
    0,
  );
  useLayoutEffect(onContentChange, [onContentChange, visibleCharacters]);

  return {
    parts: new Map(current.parts.map((part) => [part.part, part])),
    opening,
    onDraftVisible,
  };
}
