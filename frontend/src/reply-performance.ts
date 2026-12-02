import type { ConversationClientState } from "./session/types";

export function replyPerformance() {
  const timing = window.performance;
  return timing?.getEntriesByName?.("roman:measure-replies", "mark").length
    ? timing
    : undefined;
}

export function markReply(
  timing: Performance,
  name: string,
  assistantId: string,
  startTime?: number,
) {
  timing.clearMarks(name);
  timing.mark(name, { detail: assistantId, startTime });
}

function replyMark(timing: Performance, name: string): string | undefined {
  const detail = (timing.getEntriesByName(name, "mark")[0] as PerformanceMark | undefined)?.detail;
  return typeof detail === "string" ? detail : undefined;
}

export function observeReplyRender(scroll: HTMLElement, state: ConversationClientState) {
  const timing = replyPerformance();
  if (!timing || state.optimisticMessage) return;
  const assistantId = replyMark(timing, "roman:reply-snapshot-applied");
  if (!assistantId || replyMark(timing, "roman:reply-controls-visible") === assistantId &&
      replyMark(timing, "roman:reply-reveal-complete") === assistantId) return;

  const messages = state.conversation?.messages ?? [];
  let current = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user") break;
    if (message.id === assistantId && message.role === "assistant" && message.status === "complete") {
      current = true;
      break;
    }
  }
  if (!current) return;

  const rows = scroll.querySelectorAll<HTMLElement>(".roman-message-assistant[data-current-turn]");
  const row = [...rows].find(element => element.dataset.historyId === assistantId);
  const question = scroll.querySelector<HTMLElement>("[data-current-turn][data-active-question]");
  const ownQuestion = question?.dataset.historyId?.startsWith(`${assistantId}:question:`) ? question : undefined;
  if ((!row && !ownQuestion) || row?.querySelector("[data-reply-draft]")) return;

  if (replyMark(timing, "roman:reply-dom-committed") !== assistantId)
    markReply(timing, "roman:reply-dom-committed", assistantId);
  if (row?.getAttribute("aria-busy") !== "true" && replyMark(timing, "roman:reply-reveal-complete") !== assistantId)
    markReply(timing, "roman:reply-reveal-complete", assistantId);

  if (!ownQuestion || replyMark(timing, "roman:reply-controls-visible") === assistantId) return;
  const panel = ownQuestion.querySelector(".roman-question");
  const control = panel?.querySelector("input:not(:disabled):not([readonly]), button:not(:disabled)");
  if (!control || panel?.getAttribute("aria-busy") === "true") return;
  const viewport = scroll.getBoundingClientRect();
  const bounds = control.getBoundingClientRect();
  if (bounds.height > 0 && bounds.width > 0 && bounds.top >= viewport.top &&
      bounds.bottom <= viewport.bottom && bounds.left >= viewport.left && bounds.right <= viewport.right)
    markReply(timing, "roman:reply-controls-visible", assistantId);
}
