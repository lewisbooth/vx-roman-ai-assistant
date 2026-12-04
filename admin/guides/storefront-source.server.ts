import { createHash } from "node:crypto";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import {
  catalogAncestor,
  catalogAttribute as attr,
  catalogElements,
  readCatalogPage,
  readStorefrontQuery,
  type CatalogElement,
} from "../catalog-provenance.server";
import { PublicHttpsResponseError } from "../public-https.server";
import {
  GUIDE_LIBRARY_DIAGRAM_NOTICE,
  GUIDE_LIBRARY_PATHS,
  parseGuideLibraryResult,
  type GuideLibrary,
  type GuideLibraryResult,
} from "../../shared/guide-library";
import {
  parseProductGuideUrl,
  PRODUCT_GUIDE_LABELS,
  type ProductGuideKind,
  type ProductGuidesResult,
} from "../../shared/product-guides";

type Node = DefaultTreeAdapterTypes.ChildNode;
type Parent = DefaultTreeAdapterTypes.ParentNode;
const headings: Record<ProductGuideKind, RegExp> = {
  measuring: /^(?:measuring guide|measuring for .+)$/i,
  fitting: /^(?:easy )?(?:fitting|installation) guide$/i,
};
const legacySections = { measuring: "Details-measuring", fitting: "Details-installing" };
const headingTags = /^h[1-6]$/;
const hiddenTags = new Set([
  "script", "style", "template", "noscript", "nav", "form", "iframe", "object", "embed",
  "svg", "img", "video", "audio",
]);
const blockTags = /^(?:p|div|ul|ol|li|table|tbody|thead|tfoot|tr|td|th|br|section|article|main|blockquote)$/;
const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
const libraryPageQuery = `
  query RomanGuideLibraryPage($handle: String!) {
    page(handle: $handle) {
      handle
      title
      body
    }
  }
`;

function descendants(node: Parent, predicate: (element: CatalogElement) => boolean) {
  return [...catalogElements(node)].filter((element) => element !== node && predicate(element));
}

function visible(element: CatalogElement) {
  return !hiddenTags.has(element.tagName) && attr(element, "hidden") === undefined &&
    attr(element, "aria-hidden") !== "true";
}

function elementText(node: Node) {
  let text = "";
  const pending = [node];
  while (pending.length) {
    const current = pending.pop()!;
    if ("value" in current) text += current.value;
    if ("tagName" in current && visible(current))
      for (let index = current.childNodes.length - 1; index >= 0; index--)
        pending.push(current.childNodes[index]);
  }
  return normalize(text);
}

function hasClass(element: CatalogElement, name: string) {
  return attr(element, "class")?.split(/\s+/).includes(name) === true;
}

function productGuideAnchors(
  root: CatalogElement,
  kind: ProductGuideKind,
): CatalogElement[] | null {
  const panels = descendants(root, (element) => attr(element, "role") === "region" &&
    attr(element, "aria-labelledby") !== undefined &&
    catalogAncestor(element, (candidate) => candidate.tagName === "main-product") === root);
  const applicable = panels.flatMap((region) => {
    const ids = attr(region, "aria-labelledby")!.trim().split(/\s+/);
    if (!region.parentNode) return [];
    const titles = descendants(region.parentNode, (element) => element.tagName === "h2" &&
      ids.includes(attr(element, "id") ?? "") &&
      !catalogAncestor(element, (candidate) => candidate === region) &&
      catalogAncestor(element, (candidate) => candidate.tagName === "main-product") === root);
    return titles.some((title) => headings[kind].test(elementText(title)))
      ? [{ region, ids, titles }] : [];
  });
  if (!applicable.length) return null;
  if (applicable.length !== 1 || applicable[0].ids.length !== 1 || applicable[0].titles.length !== 1)
    return [];
  const { region } = applicable[0];
  return descendants(region, (element) => element.tagName === "a" &&
    attr(element, "href") !== undefined &&
    catalogAncestor(element, (candidate) => candidate.tagName === "main-product") === root &&
    catalogAncestor(element, (candidate) => attr(candidate, "role") === "region") === region &&
    ["download guide", PRODUCT_GUIDE_LABELS[kind].toLowerCase()].includes(elementText(element).toLowerCase()));
}

/** Canonical PDP ownership is required before retaining the client's selected PDFs. */
export function bindProductGuideSources(
  document: Parent,
  origin: string,
  candidate: ProductGuidesResult,
): ProductGuidesResult {
  const productMains = descendants(document, (element) => element.tagName === "main" &&
    attr(element, "id") === "main" && element.parentNode?.nodeName === "app-provider");
  const productMain = productMains.length === 1 ? productMains[0] : undefined;
  const guides: ProductGuidesResult["guides"] = [];
  const output = { ...candidate, status: "unavailable" as const, guides };
  if (!productMain || !catalogAncestor(productMain, (element) =>
    element.tagName === "body" && hasClass(element, "template-product"))) return output;
  const primaryRoots = descendants(productMain, (element) => element.tagName === "main-product" &&
    attr(element, "update-url") === "true" && attr(element, "data-product-card") === undefined &&
    attr(element, "section-id") !== "product-card");
  if (primaryRoots.length > 1 || (primaryRoots.length === 1 &&
    attr(primaryRoots[0], "product-url") !== candidate.productPath)) return output;
  const legacy = descendants(productMain, (element) => element.tagName === "product-accordions");
  for (const guide of candidate.guides) {
    let anchors = primaryRoots.length ? productGuideAnchors(primaryRoots[0], guide.kind) : null;
    if (anchors === null && legacy.length === 1) {
      anchors = descendants(legacy[0], (element) => element.tagName === "a" &&
        attr(element, "href") !== undefined &&
        !!catalogAncestor(element, (ancestor) => attr(ancestor, "id") === legacySections[guide.kind]) &&
        elementText(element).toLowerCase() === PRODUCT_GUIDE_LABELS[guide.kind].toLowerCase());
    }
    if (anchors?.length !== 1) continue;
    try {
      const url = parseProductGuideUrl(attr(anchors[0], "href"), origin);
      if (guide.url === url) guides.push({ kind: guide.kind, url });
    } catch {
      // Unsupported files are absent, which allows the existing library fallback.
    }
  }
  return guides.length ? { ...output, status: "found" } : output;
}

export type VerifiedProductGuideDiscovery = ProductGuidesResult & { guideSourceUnavailable?: true };

export async function verifyProductGuideDiscovery(
  result: ProductGuidesResult,
  origin: string,
  signal: AbortSignal,
): Promise<VerifiedProductGuideDiscovery> {
  if (!result.guides.length) return result;
  try {
    const { document } = await readCatalogPage({ origin, path: result.productPath, signal });
    return bindProductGuideSources(document, origin, result);
  } catch (error) {
    signal.throwIfAborted();
    return {
      ...result,
      status: "unavailable",
      guides: [],
      ...(error instanceof PublicHttpsResponseError && error.status === 403
        ? { guideSourceUnavailable: true as const }
        : {}),
    };
  }
}

type Link = { title: string; url: string };
type Section = { title: string; paragraphs: string[]; links: Link[] };
const section = (title: string): Section => ({ title, paragraphs: [], links: [] });
const identity = (prefix: "s" | "g", value: unknown) =>
  prefix + "_" + createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

function directCells(row: CatalogElement) {
  return row.childNodes.filter((node): node is CatalogElement => "tagName" in node && visible(node));
}

function isCell(cell: CatalogElement) {
  return cell.tagName === "td" || cell.tagName === "th";
}

function tableColumns(table: CatalogElement) {
  const rows = descendants(table, (element) => element.tagName === "tr" &&
    catalogAncestor(element, (candidate) => candidate.tagName === "table") === table)
    .map(directCells);
  const first = rows[0] ?? [];
  if (first.length < 2 || !first.every((cell) => {
    const titles = descendants(cell, (element) => headingTags.test(element.tagName));
    return titles.length === 1 && !!elementText(titles[0]) && elementText(cell) === elementText(titles[0]);
  })) return;
  if (first.length > 4 || rows.some((row) => row.length !== first.length ||
    row.some((cell) => !isCell(cell) || (attr(cell, "colspan") ?? "1") !== "1" ||
      (attr(cell, "rowspan") ?? "1") !== "1"))) {
    throw new Error("The guide library has an ambiguous table layout.");
  }
  return first.flatMap((_cell, index) => rows.map((row) => row[index]));
}

/** Reconstruct titles, sections, and file links from operator-controlled markup. */
export function parseStorefrontGuideLibrary(
  document: Parent,
  origin: string,
  library: GuideLibrary,
): GuideLibraryResult {
  const mains = descendants(document, (element) => element.tagName === "main" && attr(element, "id") === "main");
  const primary = mains.length === 1 ? directCells(mains[0]).filter((element) =>
    hasClass(element, "shopify-section") && attr(element, "id")?.endsWith("__main")) : [];
  const titles = primary.length === 1 ? descendants(primary[0], (element) => element.tagName === "h1") : [];
  const contents = primary.length === 1 ? descendants(primary[0], (element) => hasClass(element, "rte")) : [];
  if (titles.length !== 1 || contents.length !== 1)
    throw new Error("The storefront guide library content is unavailable or ambiguous.");

  return parseGuideLibraryContents(contents[0], elementText(titles[0]), origin, library);
}

function parseGuideLibraryContents(
  contents: Parent,
  title: string,
  origin: string,
  library: GuideLibrary,
): GuideLibraryResult {
  const sections: Section[] = [];
  let current = section(title);
  let line = "";
  const flush = () => {
    const text = normalize(line);
    if (text) current.paragraphs.push(text);
    line = "";
  };
  const finish = () => {
    flush();
    if (current.paragraphs.length || current.links.length) sections.push(current);
  };
  // Iterative traversal avoids using the server stack for nesting in storefront HTML.
  const pending: (Node | "flush")[] = [...contents.childNodes].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (node === "flush") {
      flush();
      continue;
    }
    if ("value" in node) line += node.value;
    if (!("tagName" in node) || !visible(node)) continue;
    const { tagName } = node;
    if (headingTags.test(tagName)) {
      const heading = elementText(node);
      if (heading) {
        finish();
        current = section(heading);
      }
      continue;
    }
    const columns = tagName === "table" ? tableColumns(node) : undefined;
    if (columns) {
      flush();
      pending.push("flush");
      for (let i = columns.length - 1; i >= 0; i--) pending.push(columns[i]);
      continue;
    }
    if (tagName === "a") {
      try {
        const url = parseProductGuideUrl(attr(node, "href"), origin);
        const label = elementText(node);
        if (label && !current.links.some((link) => link.url === url && link.title === label))
          current.links.push({ title: label, url });
      } catch {
        // Links outside the guide URL contract remain text only.
      }
    }
    const block = blockTags.test(tagName);
    if (block) flush();
    const cells = tagName === "tr" ? directCells(node) : [];
    if (cells.length > 1 && cells.every((cell) => isCell(cell) &&
      !descendants(cell, (element) => /^(?:h[1-6]|p|ul|ol|table|a)$/.test(element.tagName)).length)) {
      line += cells.map(elementText).join(" | ");
      flush();
      continue;
    }
    if (block) pending.push("flush");
    for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index]);
  }
  finish();
  const result: GuideLibraryResult = {
    library, title, pagePath: GUIDE_LIBRARY_PATHS[library],
    sections: [], guides: [], diagramNotice: GUIDE_LIBRARY_DIAGRAM_NOTICE,
  };
  for (const [index, { title, paragraphs, links }] of sections.entries()) {
    const text = paragraphs.join("\n\n");
    const id = identity("s", [library, index, title, text]);
    result.sections.push({ id, title, text });
    for (const link of links)
      result.guides.push({ ...link, id: identity("g", [library, id, link.title, link.url]), section: id });
  }
  return parseGuideLibraryResult(result, origin);
}

export async function readStorefrontGuideLibrary(
  library: GuideLibrary,
  origin: string,
  signal: AbortSignal,
): Promise<GuideLibraryResult> {
  const path = GUIDE_LIBRARY_PATHS[library];
  const source = await readCatalogPage({ origin, path, signal }).catch((error: unknown) => {
    signal.throwIfAborted();
    if (!(error instanceof PublicHttpsResponseError) || error.status !== 403) throw error;
    return undefined;
  });
  if (source) return parseStorefrontGuideLibrary(source.document, origin, library);

  // The published page's own API body provides the same library without theme chrome.
  const handle = path.slice("/pages/".length);
  const data = await readStorefrontQuery(origin, libraryPageQuery, { handle }, signal);
  const page = data && typeof data === "object" && "page" in data ? data.page : undefined;
  if (!page || typeof page !== "object" || !("handle" in page) || page.handle !== handle ||
    !("title" in page) || typeof page.title !== "string" ||
    !("body" in page) || typeof page.body !== "string" || !page.body.trim())
    throw new Error("The storefront guide library page could not be verified.");
  return parseGuideLibraryContents(parseFragment(page.body), normalize(page.title), origin, library);
}
