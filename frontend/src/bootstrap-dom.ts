/** Shared by the header launcher and the initial panel, before the app loads. */
export const createElement = document.createElement.bind(document);

export function isVisible(element: HTMLElement) {
  return element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
}
