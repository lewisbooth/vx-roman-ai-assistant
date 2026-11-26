type HistoryAnchor = {
  id?: string;
  sequence?: number;
  top: number;
  bottom: number;
  height: number;
  scrollTop: number;
};

/** Move only the transcript. A long compositor frame cannot skip to the end. */
export function animateTranscriptScroll(scroll: HTMLElement, destination: number, done: () => void) {
  const start = scroll.scrollTop;
  const distance = destination - start;
  const duration = Math.min(480, Math.max(180, Math.abs(distance) * 0.7));
  let previous = performance.now();
  let elapsed = 0;
  let frame = window.requestAnimationFrame(step);
  function step(now: number) {
    elapsed += Math.max(0, Math.min(32, now - previous));
    previous = now;
    const t = Math.min(1, elapsed / duration);
    scroll.scrollTop = start + distance * t * t * (3 - 2 * t);
    if (t < 1) frame = window.requestAnimationFrame(step);
    else done();
  }
  return () => window.cancelAnimationFrame(frame);
}

export function captureHistoryAnchor(scroll: HTMLElement): HistoryAnchor {
  const top = scroll.getBoundingClientRect().top;
  const row = [
    ...scroll.querySelectorAll<HTMLElement>("[data-history-sequence]"),
  ].find((element) => element.getBoundingClientRect().bottom > top);
  return {
    ...(row ? { id: row.dataset.historyId, sequence: Number(row.dataset.historySequence) } : {}),
    top: row ? row.getBoundingClientRect().top - top : 0,
    bottom: row ? row.getBoundingClientRect().bottom - top : 0,
    height: scroll.scrollHeight,
    scrollTop: scroll.scrollTop,
  };
}

export function restoreHistoryAnchor(
  scroll: HTMLElement,
  anchor: HistoryAnchor,
) {
  const candidates = [...scroll.querySelectorAll<HTMLElement>("[data-history-sequence]")];
  const row = candidates.find(element => anchor.id && element.dataset.historyId === anchor.id) ?? (
    anchor.sequence === undefined
      ? undefined
      : [
          ...scroll.querySelectorAll<HTMLElement>("[data-history-sequence]"),
        ].find(
          (element) =>
            Number(element.dataset.historySequence) <= anchor.sequence! &&
            Number(
              element.dataset.historyEnd ?? element.dataset.historySequence,
            ) >= anchor.sequence!,
        ));
  const mergedPrefix = row && Number(row.dataset.historySequence) < (anchor.sequence ?? 0);
  scroll.scrollTop = row
    ? scroll.scrollTop +
      (mergedPrefix ? row.getBoundingClientRect().bottom : row.getBoundingClientRect().top) -
      scroll.getBoundingClientRect().top -
      (mergedPrefix ? anchor.bottom : anchor.top)
    : anchor.scrollTop + scroll.scrollHeight - anchor.height;
}
