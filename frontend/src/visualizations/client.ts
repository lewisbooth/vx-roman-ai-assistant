import { GALLERY_STORAGE_KEY, GALLERY_UPLOAD_BUSY_CODE, GALLERY_UPLOAD_CHAT_HEADER, MAX_GALLERY_PHOTOS, isMediaId, isWindowPhotoDto as photo, isVisualizationJobDto as job, type GalleryCredential, type GallerySnapshot, type MediaPart, type VisualizationJobDto, type WindowPhotoDto } from "../../../shared/visualizations";
import type { ConversationClient } from "../session/types";
import { SessionRequestError } from "../session/request-error";
import type { ImageLease } from "../../../shared/visualizations/ImageComparison";
import { parseProductPath } from "../../../shared/product-path";
import { photoAnalysisProgress } from "./photo-analysis-progress";

type State = GallerySnapshot & { loading: boolean; error: string | null; persistent: boolean; hasAccess: boolean };
type MediaKind = "window" | "visualization";
type MediaReadExclusions = Record<MediaKind, Set<string>>;
export type ChatReferenceRead = { resolved: boolean; absentWindowIds: ReadonlySet<string> };
type UploadStatus =
  | { status: "ready"; window: WindowPhotoDto }
  | { status: "not_found" | "saving" | "failed" | "unknown"; error?: string };
const STORAGE_KEY = GALLERY_STORAGE_KEY;
const pending = (job: VisualizationJobDto) => ["awaiting_product", "preparing_assets", "generating", "saving"].includes(job.status);
const merge = <T extends { id: string }>(previous: readonly T[], incoming: readonly T[]) => [...new Map([...previous, ...incoming].map((item) => [item.id, item])).values()];
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const UPLOAD_STATUS_CHECKS = 3;
const UPLOAD_STATUS_INTERVAL_MS = 500;
const UPLOAD_STATUS_DEADLINE_MS = 3_000;
const FULL_GALLERY_REFRESH_INTERVAL_MS = 15_000;
const ASSET_CACHE_TTL_MS = 60_000;
const MAX_CONCURRENT_ASSET_READS = 4;
const MAX_PENDING_ASSET_READS = 64;

function waitForUploadStatus(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      window.clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, UPLOAD_STATUS_INTERVAL_MS);
    signal.addEventListener("abort", abort, { once: true });
  });
}

function credential(value: unknown): value is GalleryCredential {
  if (!record(value) || !isMediaId(value.ownerId) || typeof value.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.token) || typeof value.apiBaseUrl !== "string") return false;
  try { const url = new URL(value.apiBaseUrl); return url.protocol === "https:" && url.pathname === "/api/gallery" && !url.search && !url.hash && !url.username && !url.password; } catch { return false; }
}
function snapshot(value: unknown): value is GallerySnapshot {
  if (!record(value) || typeof value.visualizationInventoryComplete !== "boolean") return false;
  const ids = (value: unknown, max: number) => Array.isArray(value) && value.length <= max && value.every(isMediaId) && new Set(value).size === value.length;
  return typeof value.enabled === "boolean" && ids(value.liveWindowIds, 100) && ids(value.liveVisualizationIds, 500) && Array.isArray(value.windows) && value.windows.length <= 24 && value.windows.every(photo) && Array.isArray(value.visualizations) && value.visualizations.length <= 24 && value.visualizations.every(job) && [value.nextWindowsCursor, value.nextVisualizationsCursor].every((cursor) => cursor === null || typeof cursor === "string" && cursor.length <= 300);
}
function readSavedCredential(stored: string | null) {
  try {
    const value: unknown = JSON.parse(stored ?? "null");
    return credential(value) ? value : null;
  } catch { return null; }
}
const sameCredential = (left: GalleryCredential | null, right: GalleryCredential) =>
  left !== null && left.ownerId === right.ownerId && left.token === right.token;
const emptyGallery: GallerySnapshot = { enabled: false, liveWindowIds: [], liveVisualizationIds: [], visualizationInventoryComplete: false, windows: [], visualizations: [], nextWindowsCursor: null, nextVisualizationsCursor: null };

export function createGalleryClient(session: ConversationClient) {
  let state: State = { ...emptyGallery, loading: false, error: null, persistent: true, hasAccess: false };
  let access: GalleryCredential | null = null;
  let boot: Promise<void> | undefined;
  let linkedChat: { owner: GalleryCredential; id: string; request: Promise<unknown> } | undefined;
  let disposed = false;
  const lifetime = new AbortController();
  let credentialLifetime = new AbortController();
  const listeners = new Set<() => void>();
  const preparing = new Set<string>();
  const failedPreparations = new Set<string>();
  // Cache compressed bytes only: eviction cannot revoke a mounted consumer's URL.
  const assets = new Map<string, { blob: Blob; expiresAt: number }>();
  const waitingAssetReads: (() => void)[] = [];
  let activeAssetReads = 0;
  const assetRequests = new Map<string, { promise: Promise<Blob | null>; controller: AbortController }>();
  const leases = new Map<string, ImageLease & { key: string; blob: Blob }>();
  let timer: number | undefined;
  let refreshing: Promise<ReadonlySet<string> | null> | undefined;
  let polling = false;
  let lastFullRefresh = 0;
  let productRead: { path: string; promise: Promise<void>; controller: AbortController } | undefined;
  const mediaReads = new Set<MediaReadExclusions>();
  const clientId = crypto.randomUUID();
  const update = (patch: Partial<State>) => { if (!disposed) { state = { ...state, ...patch }; listeners.forEach((listener) => listener()); } };
  function saved() { try { return readSavedCredential(localStorage.getItem(STORAGE_KEY)); } catch { update({ persistent: false }); return null; } }
  function persist(value: GalleryCredential) { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(value)); } catch { update({ persistent: false }); } }
  function clearAccess(previous: GalleryCredential, removeStored: boolean) {
    if (access !== previous) return;
    access = null;
    linkedChat = undefined;
    credentialLifetime.abort();
    credentialLifetime = new AbortController();
    if (removeStored && sameCredential(saved(), previous)) {
      try { localStorage.removeItem(STORAGE_KEY); }
      catch { update({ persistent: false }); }
    }
    productRead?.controller.abort();
    window.clearTimeout(timer);
    for (const request of assetRequests.values()) request.controller.abort();
    for (const lease of leases.values()) lease.release();
    assets.clear();
    update({ ...emptyGallery, loading: false, error: null, hasAccess: false });
  }
  function onStorage(event: StorageEvent) {
    if (event.key !== STORAGE_KEY) return;
    const next = readSavedCredential(event.newValue);
    if (access && sameCredential(readSavedCredential(event.oldValue), access) && !sameCredential(next, access)) clearAccess(access, false);
    if (!access && next) void restore().catch(() => undefined);
  }
  async function readJson(url: string, init: RequestInit = {}) {
    if (disposed) throw new Error("Roman has been removed.");
    const response = await fetch(url, { ...init, cache: "no-store", redirect: "error", signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000), ...(init.signal ? [init.signal] : [])]) });
    if (disposed) throw new Error("Roman has been removed.");
    const value: unknown = await response.json();
    if (!response.ok) {
      const error = record(value) && record(value.error) ? value.error : null;
      throw new SessionRequestError(
        typeof error?.message === "string" ? error.message : "Your image request could not be completed.",
        response.status,
        typeof error?.code === "string" ? error.code : undefined,
      );
    }
    init.signal?.throwIfAborted();
    return value;
  }
  async function bootstrap(allowCreate: boolean) {
    const previous = saved();
    // Re-read storage under the cross-tab lock. Another tab may have created or forgotten a Gallery.
    if (!previous && !allowCreate) { update({ loading: false }); return; }
    const url = new URL("/apps/roman/gallery", location.origin);
    url.searchParams.set("storefront_origin", location.origin);
    const requestGallery = (body: { ownerId: string; token: string } | Record<string, never>) =>
      readJson(url.href, { method: "POST", mode: "same-origin", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    let value: unknown;
    try {
      value = await requestGallery(previous ? { ownerId: previous.ownerId, token: previous.token } : {});
    } catch (error) {
      if (!previous || disposed || !(error instanceof SessionRequestError) || error.status !== 410) throw error;
      if (sameCredential(saved(), previous)) {
        try { localStorage.removeItem(STORAGE_KEY); } catch { update({ persistent: false }); }
      }
      if (!allowCreate) { update({ loading: false, error: null }); return; }
      value = await requestGallery({});
    }
    if (disposed) throw new Error("Roman has been removed.");
    if (!record(value) || !credential(value.credential) || !snapshot(value.gallery)) throw new Error("Roman received an invalid gallery response.");
    access = value.credential;
    persist(access);
    lastFullRefresh = Date.now();
    update({ ...value.gallery, loading: false, error: null, hasAccess: true });
    schedule();
  }
  async function initialize(allowCreate: boolean) {
    if (disposed) throw new Error("Roman has been removed.");
    if (access || !allowCreate && !saved()) return;
    if (boot) {
      await boot;
      if (access || !allowCreate) return;
    }
    if (!boot) {
      update({ loading: true });
      const operation = () => bootstrap(allowCreate);
      const locked = async () => { if (navigator.locks) await navigator.locks.request(STORAGE_KEY, operation); else await operation(); };
      boot = locked().catch((error: unknown) => { update({ loading: false, error: error instanceof Error ? error.message : "Your gallery could not be loaded." }); throw error; }).finally(() => { boot = undefined; });
    }
    return boot;
  }
  const restore = () => initialize(false);
  async function api(operation: string, body?: unknown, signal?: AbortSignal) {
    if (disposed) throw new Error("Roman has been removed.");
    if (!access) await restore();
    if (disposed) throw new Error("Roman has been removed.");
    if (!access) throw new Error("Your gallery is unavailable.");
    const owner = access;
    const requestSignal = AbortSignal.any([credentialLifetime.signal, ...(signal ? [signal] : [])]);
    try {
      return await readJson(`${owner.apiBaseUrl}/${owner.ownerId}/${operation}`, { method: body === undefined ? "GET" : "POST", mode: "cors", credentials: "omit", signal: requestSignal, headers: { Authorization: `Bearer ${owner.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch (error) {
      if (error instanceof SessionRequestError && error.code === "gallery_closed") clearAccess(owner, true);
      throw error;
    }
  }
  async function readMedia<T>(operation: string, body: unknown, apply: (value: unknown, excluded: MediaReadExclusions) => T, signal?: AbortSignal): Promise<T> {
    const excluded = { window: new Set<string>(), visualization: new Set<string>() };
    mediaReads.add(excluded);
    try { return apply(await api(operation, body, signal), excluded); }
    finally { mediaReads.delete(excluded); }
  }
  async function link() {
    if (disposed) throw new Error("Roman has been removed.");
    const conversation = await session.ensureMediaConversation();
    if (disposed) throw new Error("Roman has been removed.");
    if (!access) await restore();
    if (!access) throw new Error("Your gallery is unavailable.");
    if (linkedChat?.owner !== access || linkedChat.id !== conversation.conversationId) {
      const request = api("link", conversation).catch((error: unknown) => {
        if (linkedChat?.request === request) linkedChat = undefined;
        throw error;
      });
      linkedChat = { owner: access, id: conversation.conversationId, request };
    }
    await linkedChat.request;
    return conversation;
  }
  function acceptUpload(value: unknown) {
    if (!photo(value)) throw new Error("Roman received an invalid saved photo.");
    update({ windows: merge(state.windows, [value]).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
    schedule();
    return value;
  }
  async function recoverUpload(requestId: string, scope: AbortSignal): Promise<UploadStatus> {
    const signal = AbortSignal.any([scope, lifetime.signal, AbortSignal.timeout(UPLOAD_STATUS_DEADLINE_MS)]);
    let saving = false;
    try {
      for (let check = 0; check < UPLOAD_STATUS_CHECKS; check++) {
        if (check) await waitForUploadStatus(signal);
        signal.throwIfAborted();
        const value = await api(`upload-status?requestId=${requestId}`, undefined, signal);
        signal.throwIfAborted();
        if (record(value) && value.status === "ready" && photo(value.window)) return { status: "ready", window: acceptUpload(value.window) };
        if (!record(value) || value.status !== "not_found" && value.status !== "saving" && value.status !== "failed") return { status: "unknown" };
        if (value.status === "failed") return { status: "failed" };
        saving ||= value.status === "saving";
      }
      return { status: saving ? "saving" : "not_found" };
    } catch {
      // A deadline or failed status read is not proof that a save is absent.
      scope.throwIfAborted();
      lifetime.signal.throwIfAborted();
      return { status: "unknown" };
    }
  }
  function acceptJob(value: unknown) {
    if (!job(value)) throw new Error("Roman received an invalid visualization status.");
    update({ visualizations: merge(state.visualizations, [value]).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
    schedule();
    return value;
  }
  async function requestGeneration(operation: "start" | "retry", input: {requestId: string} & Record<string, unknown>, onAccepted?: (job: VisualizationJobDto) => void) {
    let result;
    try { result = await api(operation, input); }
    catch (error) {
      const status = await api(`request-status?requestId=${input.requestId}`);
      if (!record(status) || !job(status.job)) throw error;
      result = status.job;
    }
    const accepted = acceptJob(result);
    onAccepted?.(accepted);
    await session.refreshMediaContext();
    return accepted;
  }
  function schedule() {
    window.clearTimeout(timer);
    if (disposed) return;
    if (state.enabled) for (const item of state.visualizations) if (item.status === "awaiting_product" && !preparing.has(item.id) && !failedPreparations.has(item.id)) void prepare(item);
    const analyzing = state.windows.some((item) => photoAnalysisProgress(item.analysis) !== null);
    if (!polling && (analyzing || state.visualizations.some(pending))) timer = window.setTimeout(() => { void pollActiveMedia(); }, document.hidden ? 10_000 : analyzing ? 500 : 2000);
  }
  async function pollActiveMedia() {
    if (disposed || polling) return;
    polling = true;
    try {
      if (refreshing || Date.now() - lastFullRefresh >= FULL_GALLERY_REFRESH_INTERVAL_MS) {
        await refresh().catch(() => undefined);
      } else {
        const windowIds = state.windows.filter((item) => photoAnalysisProgress(item.analysis) !== null).map(({id}) => id);
        const jobIds = state.visualizations.filter(pending).map(({id}) => id);
        await readReferences(windowIds, jobIds);
        if (!state.windows.some((item) => photoAnalysisProgress(item.analysis) !== null) && !state.visualizations.some(pending)) {
          // Catch other-tab changes before stopping this polling cycle.
          await refresh().catch(() => undefined);
        }
      }
    } catch (error) {
      update({ error: error instanceof Error ? error.message : "Your gallery could not be loaded." });
    } finally {
      polling = false;
      schedule();
    }
  }
  async function prepare(item: VisualizationJobDto) {
    if (!state.enabled || disposed) return;
    preparing.add(item.id);
    try {
      const value = await api("claim", { jobId: item.id, clientId });
      if (!record(value) || !record(value.claim) || typeof value.claim.token !== "string" || value.claim.productPath !== item.productPath) return;
      const token = value.claim.token;
      try {
        const preparation = await session.prepareVisualizationProduct(item.productPath, AbortSignal.any([lifetime.signal, AbortSignal.timeout(40_000)]));
        acceptJob(await api("prepare", { jobId: item.id, claimToken: token, preparation }));
      } catch (error) {
        // A lost acknowledgement is a read, never another generation request.
        const status = await api(`job?id=${item.id}`);
        if (job(status) && status.status !== "awaiting_product") acceptJob(status);
        else { failedPreparations.add(item.id); acceptJob(await api("prepare", { jobId: item.id, claimToken: token, error: error instanceof Error ? error.message.slice(0, 300) : "Product preparation failed." })); }
      }
    } catch (error) { failedPreparations.add(item.id); update({ error: error instanceof Error ? error.message : "The preview could not be prepared." }); }
    finally { preparing.delete(item.id); }
  }
  async function refresh(windowsCursor?: string, jobsCursor?: string) {
    if (refreshing && !windowsCursor && !jobsCursor) return refreshing;
    const operation = async () => {
      await restore();
      if (!access) return null;
      const query = new URLSearchParams();
      if (windowsCursor) query.set("windowsCursor", windowsCursor);
      if (jobsCursor) query.set("jobsCursor", jobsCursor);
      const windowsAtStart = new Set([...state.liveWindowIds, ...state.windows.map(({id}) => id)]);
      const jobsAtStart = new Set([...state.liveVisualizationIds, ...state.visualizations.map(({id}) => id)]);
      const checkJobs: string[] = [];
      const completeWindowInventory = await readMedia(`list${query.size ? `?${query}` : ""}`, undefined, (value, excluded) => {
        if (!snapshot(value)) throw new Error("Roman received an invalid gallery response.");
        const windowIds = new Set(value.liveWindowIds.filter((id) => !excluded.window.has(id)));
        const jobIds = new Set(value.liveVisualizationIds.filter((id) => !excluded.visualization.has(id)));
        const visibleJobIds = new Set(jobIds);
        if (!value.visualizationInventoryComplete) {
          for (const {id} of value.visualizations) if (!excluded.visualization.has(id)) visibleJobIds.add(id);
          for (const {id} of state.visualizations) {
            if (jobsAtStart.has(id) && !visibleJobIds.has(id) && !excluded.visualization.has(id)) {
              visibleJobIds.add(id);
              checkJobs.push(id);
            }
          }
        }
        const inventoryIsComplete = value.liveWindowIds.length < MAX_GALLERY_PHOTOS &&
          value.windows.every(({id}) => windowIds.has(id) || excluded.window.has(id));
        // A list response can precede a newly acknowledged upload or preview.
        for (const {id} of state.windows) if (!windowsAtStart.has(id)) windowIds.add(id);
        for (const {id} of state.visualizations) if (!jobsAtStart.has(id)) visibleJobIds.add(id);
        invalidate("window", [...windowsAtStart].filter((id) => !windowIds.has(id)));
        invalidate("visualization", [...jobsAtStart].filter((id) => !visibleJobIds.has(id)));
        if (!windowsCursor && !jobsCursor) lastFullRefresh = Date.now();
        update({ ...value, liveWindowIds: [...windowIds], liveVisualizationIds: [...jobIds],
          windows: merge(state.windows, value.windows).filter((item) => windowIds.has(item.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
          visualizations: merge(state.visualizations, value.visualizations).filter((item) => visibleJobIds.has(item.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
          ...(windowsCursor ? { nextVisualizationsCursor: state.nextVisualizationsCursor } : {}), ...(jobsCursor ? { nextWindowsCursor: state.nextWindowsCursor } : {}), error: null });
        return inventoryIsComplete ? windowIds : null;
      });
      if (checkJobs.length) await readReferences([], checkJobs);
      schedule();
      return completeWindowInventory;
    };
    const promise = operation().catch((error: unknown) => { update({ error: error instanceof Error ? error.message : "Your gallery could not be loaded." }); schedule(); throw error; }).finally(() => { if (refreshing === promise) refreshing = undefined; });
    if (!windowsCursor && !jobsCursor) refreshing = promise;
    return promise;
  }
  function invalidate(kind: MediaKind, ids: string[]) {
    if (!ids.length) return;
    const removed = new Set(ids);
    // Keep exclusions only for reads that might already hold the deleted rows.
    for (const excluded of mediaReads) for (const id of removed) excluded[kind].add(id);
    const matches = (key: string) => key.startsWith("window/") === (kind === "window") && removed.has(key.slice(key.indexOf("/") + 1));
    for (const [key, request] of assetRequests) if (matches(key)) request.controller.abort();
    for (const key of assets.keys()) if (matches(key)) assets.delete(key);
    for (const lease of leases.values()) if (matches(lease.key)) lease.release();
  }
  async function deleteMedia(kind: MediaKind, id: string) {
    const isWindow = kind === "window";
    try { await api(isWindow ? "delete-window" : "delete-job", isWindow ? { windowId: id } : { jobId: id }); }
    catch (error) {
      // An acknowledgement can be lost after the server commits the deletion.
      const status = await api("list").catch(() => null);
      if (!snapshot(status) || (isWindow ? status.liveWindowIds : status.liveVisualizationIds).includes(id)) throw error;
      if (!isWindow && !status.visualizationInventoryComplete && !(await readReferences([], [id])).has(id)) throw error;
    }
    invalidate(kind, [id]);
    if (isWindow) {
      update({ windows: state.windows.filter((row) => row.id !== id), liveWindowIds: state.liveWindowIds.filter((value) => value !== id) });
      void session.refreshMediaContext().catch(() => undefined);
    } else {
      update({ visualizations: state.visualizations.filter((row) => row.id !== id), liveVisualizationIds: state.liveVisualizationIds.filter((value) => value !== id) });
    }
    schedule();
  }
  async function runAssetRead(signal: AbortSignal, read: () => Promise<Blob | null>) {
    signal.throwIfAborted();
    if (activeAssetReads >= MAX_CONCURRENT_ASSET_READS) {
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal.removeEventListener("abort", abort);
          activeAssetReads++;
          resolve();
        };
        const abort = () => {
          waitingAssetReads.splice(waitingAssetReads.indexOf(start), 1);
          reject(signal.reason);
        };
        waitingAssetReads.push(start);
        signal.addEventListener("abort", abort, { once: true });
      });
    } else activeAssetReads++;
    try {
      signal.throwIfAborted();
      return await read();
    } finally {
      activeAssetReads--;
      waitingAssetReads.shift()?.();
    }
  }

  async function asset(type: "window" | "before" | "result", id: string) {
    await restore();
    const owner = access;
    if (!isMediaId(id) || !owner || disposed) return null;
    const key = `${type}/${id}`;
    const cached = assets.get(key);
    if (cached) {
      assets.delete(key);
      if (cached.expiresAt > Date.now()) {
        assets.set(key, cached);
        return cached.blob;
      }
    }
    const existing = assetRequests.get(key);
    if (existing) return existing.promise;
    if (assetRequests.size >= MAX_PENDING_ASSET_READS) return null;

    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, credentialLifetime.signal, controller.signal]);
    const request = runAssetRead(signal, async () => {
      const response = await fetch(`${owner.apiBaseUrl}/${owner.ownerId}/media/${key}`, {
        credentials: "omit", mode: "cors", redirect: "error", cache: "no-store",
        headers: { Authorization: `Bearer ${owner.token}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      });
      if (response.status === 410) clearAccess(owner, true);
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/jpeg")) return null;
      const blob = await response.blob();
      if (disposed || signal.aborted || blob.size > 10 * 1024 * 1024) return null;
      assets.set(key, { blob, expiresAt: Date.now() + ASSET_CACHE_TTL_MS });
      let total = [...assets.values()].reduce((sum, item) => sum + item.blob.size, 0);
      for (const [oldKey, old] of assets) {
        if (assets.size <= 12 && total <= 32 * 1024 * 1024) break;
        if (oldKey === key) continue;
        total -= old.blob.size;
        assets.delete(oldKey);
      }
      return blob;
    }).catch(() => null).finally(() => {
      if (assetRequests.get(key)?.controller === controller) assetRequests.delete(key);
    });
    assetRequests.set(key, { promise: request, controller });
    return request;
  }

  async function acquire(type: "window" | "before" | "result", id: string) {
    const blob = await asset(type, id);
    if (!blob || disposed) return null;
    // Visible-band consumers release promptly. Bound their retained URLs/bytes
    // separately from the LRU; never evict a URL an image is still using.
    const activeBlobs = new Set([...leases.values()].map((lease) => lease.blob));
    activeBlobs.add(blob);
    if (leases.size >= 64 || [...activeBlobs].reduce((sum, item) => sum + item.size, 0) > 64 * 1024 * 1024) return null;
    const url = URL.createObjectURL(blob);
    const lease = { key: `${type}/${id}`, blob, url, release: () => {
      if (!leases.delete(url)) return;
      URL.revokeObjectURL(url);
    } };
    leases.set(url, lease);
    return lease;
  }
  function onVisibility() { if (!document.hidden && access && (state.visualizations.some(pending) || state.windows.some((item) => photoAnalysisProgress(item.analysis) !== null))) void refresh().catch(() => undefined); }
  async function readReferences(windowIds: string[], jobIds: string[]) {
    const absentJobs = new Set<string>();
    for (let start = 0; start < Math.max(windowIds.length, jobIds.length); start += 24) {
      const requestedWindows = windowIds.slice(start, start + 24), requestedJobs = jobIds.slice(start, start + 24);
      const knownWindows = new Map(state.windows.filter((item) => requestedWindows.includes(item.id)).map((item) => [item.id, item]));
      const knownJobs = new Map(state.visualizations.filter((item) => requestedJobs.includes(item.id)).map((item) => [item.id, item]));
      await readMedia("references", { windowIds: requestedWindows, jobIds: requestedJobs }, (value, excluded) => {
        if (!record(value) || !Array.isArray(value.windows) || value.windows.length > 24 || !value.windows.every(photo) || !Array.isArray(value.visualizations) || value.visualizations.length > 24 || !value.visualizations.every(job)) throw new Error("Roman received invalid private media references.");
        // Keep newer information from foreground actions or overlapping reads.
        const windowIds = new Set(requestedWindows.filter((id) => state.windows.find((item) => item.id === id) === knownWindows.get(id)));
        const jobIds = new Set(requestedJobs.filter((id) => state.visualizations.find((item) => item.id === id) === knownJobs.get(id)));
        const windows = value.windows.filter((item) => windowIds.has(item.id) && !excluded.window.has(item.id));
        const visualizations = value.visualizations.filter((item) => jobIds.has(item.id) && !excluded.visualization.has(item.id));
        const missingWindows = new Set([...windowIds].filter((id) => !windows.some((item) => item.id === id)));
        const missingJobs = new Set([...jobIds].filter((id) => !visualizations.some((item) => item.id === id)));
        for (const id of missingJobs) absentJobs.add(id);
        invalidate("window", [...missingWindows]);
        invalidate("visualization", [...missingJobs]);
        update({ windows: merge(state.windows.filter((item) => !windowIds.has(item.id)), windows).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
          visualizations: merge(state.visualizations.filter((item) => !jobIds.has(item.id)), visualizations).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
          liveWindowIds: state.liveWindowIds.filter((id) => !missingWindows.has(id)), liveVisualizationIds: state.liveVisualizationIds.filter((id) => !missingJobs.has(id)) });
      });
    }
    return absentJobs;
  }
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener?.("storage", onStorage);
  return {
    async forget() {
      const owner = access;
      if (!owner) return;
      try {
        const value = await api("forget", {});
        if (!record(value) || value.closed !== true) throw new Error("Your Gallery could not be closed.");
      } catch (error) {
        if (access === owner && (!(error instanceof SessionRequestError) || error.code !== "gallery_closed")) throw error;
      }
      clearAccess(owner, true);
    },
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    restore, refresh, link,
    async loadProductVisualizations(input: string) {
      const productPath = parseProductPath(input);
      if (productRead?.path === productPath) return productRead.promise;
      productRead?.controller.abort();
      const controller = new AbortController();
      const operation = async () => {
        await restore();
        if (!access || controller.signal.aborted) return;
        const known = new Map(state.visualizations.filter((item) => item.productPath === productPath && item.status === "completed").map((item) => [item.id, item]));
        await readMedia(`product-visualizations?${new URLSearchParams({ productPath })}`, undefined, (value, excluded) => {
          if (!record(value) || value.productPath !== productPath || !Array.isArray(value.visualizations) || value.visualizations.length > 500 || !value.visualizations.every((item) => job(item) && item.productPath === productPath && item.status === "completed" && item.resultAvailable) || new Set(value.visualizations.map((item) => item.id)).size !== value.visualizations.length) throw new Error("Roman received invalid product previews.");
          if (disposed || controller.signal.aborted) return;
          const incoming = (value.visualizations as VisualizationJobDto[]).filter((item) => !excluded.visualization.has(item.id));
          const ids = new Set(incoming.map((item) => item.id));
          const staleIds = new Set(state.visualizations.filter((item) => known.get(item.id) === item && !ids.has(item.id)).map((item) => item.id));
          invalidate("visualization", [...staleIds]);
          // Preserve pending jobs and completions published while this read was
          // in flight. This read never prepares products or schedules polling.
          const completedWhileReading = state.visualizations.filter((item) => item.productPath === productPath && item.status === "completed" && known.get(item.id) !== item);
          update({ visualizations: merge(merge(state.visualizations.filter((item) => !staleIds.has(item.id)), incoming), completedWhileReading).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
            liveVisualizationIds: state.liveVisualizationIds.filter((id) => !staleIds.has(id)), error: null });
        }, controller.signal);
      };
      const promise = operation().catch((error: unknown) => {
        if (controller.signal.aborted || disposed) return;
        update({ error: error instanceof Error ? error.message : "Your product previews could not be loaded." });
        throw error;
      }).finally(() => { if (productRead?.promise === promise) productRead = undefined; });
      productRead = { path: productPath, promise, controller };
      return promise;
    },
    async loadReferences(parts: readonly MediaPart[]): Promise<ChatReferenceRead> {
      const windowIds = [...new Set(parts.flatMap((part) => part.kind === "window" ? [part.windowId] : part.kind === "windows" || part.kind === "upload" ? part.windowIds ?? [] : []))];
      const jobIds = [...new Set(parts.flatMap((part) => part.kind === "visualization" ? [part.jobId] : []))];
      const newInventoryRead = !refreshing;
      const [inventory, references] = await Promise.allSettled([
        refresh(),
        readReferences(windowIds, jobIds),
      ]);
      // A fresh, complete owner inventory independently resolves absent uploads.
      // A metadata page, capped list, or refresh already in flight does not.
      const completeInventory = newInventoryRead && inventory.status === "fulfilled" ? inventory.value : null;
      schedule();
      return {
        resolved: references.status === "fulfilled",
        absentWindowIds: new Set(completeInventory ? windowIds.filter((id) => !completeInventory.has(id)) : []),
      };
    },
    windowSource: (item: WindowPhotoDto) => acquire("window", item.id),
    resultSource: (item: VisualizationJobDto) => acquire("result", item.id),
    beforeSource: (item: VisualizationJobDto) => acquire("before", item.id),
    async loadWindows() { if (state.nextWindowsCursor) await refresh(state.nextWindowsCursor); },
    async loadVisualizations() { if (state.nextVisualizationsCursor) await refresh(undefined, state.nextVisualizationsCursor); },
    async select(item: WindowPhotoDto) { const conversation = await link(); const value = await api("select", { ...conversation, windowId: item.id }); if (!photo(value)) throw new Error("The window could not be selected."); await session.refreshMediaContext(); return value; },
    deleteWindow: (item: WindowPhotoDto) => deleteMedia("window", item.id),
    deleteVisualization: (item: VisualizationJobDto) => deleteMedia("visualization", item.id),
    async start(item: WindowPhotoDto, productPath: string, requestId: string = crypto.randomUUID(), onAccepted?: (job: VisualizationJobDto) => void) {
      const conversation = await link();
      return requestGeneration("start", { ...conversation, requestId, windowId: item.id, productPath }, onAccepted);
    },
    async retry(item: VisualizationJobDto, conversationId: string, requestId: string) {
      const current = session.getSnapshot().conversation;
      if (current?.id !== conversationId || current.status !== "active") throw new Error("This chat has ended.");
      const conversation = await session.ensureMediaConversation();
      if (conversation.conversationId !== conversationId) throw new Error("This chat has ended.");
      return requestGeneration("retry", { ...conversation, requestId, jobId: item.id });
    },
    async check(item: VisualizationJobDto) { failedPreparations.delete(item.id); return acceptJob(await api(`job?id=${item.id}`)); },
    async recoverStart(requestId: string) {
      const value = await api(`request-status?requestId=${requestId}`);
      if (!record(value) || !job(value.job)) return null;
      const accepted = acceptJob(value.job);
      await session.refreshMediaContext();
      return accepted;
    },
    recoverUpload,
    async upload(input: { file: File; title: string; requestId: string; conversationId: string }, {
      scope, retry, onChecking, onProgress,
    }: {
      scope: AbortSignal;
      retry: boolean;
      onChecking: () => void;
      onProgress: (percentage: number) => void;
    }): Promise<UploadStatus> {
      const current = session.getSnapshot().conversation;
      scope.throwIfAborted();
      if (current?.id !== input.conversationId || current.status !== "active") throw new Error("This chat has ended.");
      try {
        await initialize(true);
      } catch (error) {
        // The photo has not left the browser. An explicit retry can safely reopen the Gallery.
        scope.throwIfAborted();
        lifetime.signal.throwIfAborted();
        return { status: "not_found", error: error instanceof Error ? error.message : "Your Gallery could not be opened." };
      }
      scope.throwIfAborted();
      if (retry) {
        const status = await recoverUpload(input.requestId, scope);
        if (status.status !== "not_found") return status;
      }
      const conversation = await link();
      scope.throwIfAborted();
      lifetime.signal.throwIfAborted();
      const linked = session.getSnapshot().conversation;
      if (conversation.conversationId !== input.conversationId || linked?.id !== input.conversationId || linked.status !== "active") throw new Error("This chat has ended.");
      const owner = access;
      if (!owner) throw new Error("Your gallery is unavailable.");
      const uploadSignal = AbortSignal.any([lifetime.signal, credentialLifetime.signal]);
      uploadSignal.throwIfAborted();
      const form = new FormData();
      Object.entries({ requestId: input.requestId, title: input.title, consent: "true" }).forEach(([key, value]) => form.set(key, value));
      form.set("photo", input.file);
      let saved: WindowPhotoDto;
      try {
        const result = await new Promise<unknown>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open("POST", `${owner.apiBaseUrl}/${owner.ownerId}/upload`);
          xhr.setRequestHeader("Authorization", `Bearer ${owner.token}`);
          xhr.setRequestHeader(GALLERY_UPLOAD_CHAT_HEADER, `${conversation.conversationId}.${conversation.conversationToken}`);
          xhr.timeout = 30_000;
          xhr.upload.onprogress = (event) => { if (event.lengthComputable) onProgress(event.loaded / event.total * 100); };
          const abort = () => xhr.abort();
          uploadSignal.addEventListener("abort", abort, { once: true });
          xhr.onloadend = () => uploadSignal.removeEventListener("abort", abort);
          xhr.onload = () => {
            try {
              const body: unknown = JSON.parse(xhr.responseText);
              if (xhr.status < 200 || xhr.status >= 300) {
                const error = record(body) && record(body.error) ? body.error : null;
                throw new SessionRequestError(
                  typeof error?.message === "string" ? error.message : "Your photo could not be saved.",
                  xhr.status,
                  typeof error?.code === "string" ? error.code : undefined,
                );
              }
              resolve(body);
            } catch (error) { reject(error); }
          };
          xhr.onerror = xhr.ontimeout = xhr.onabort = () => reject(new Error("Your photo upload was interrupted."));
          onProgress(0);
          xhr.send(form);
        });
        uploadSignal.throwIfAborted();
        saved = acceptUpload(result);
      } catch (error) {
        uploadSignal.throwIfAborted();
        scope.throwIfAborted();
        if (error instanceof SessionRequestError && error.status === 429 && error.code === GALLERY_UPLOAD_BUSY_CODE)
          return { status: "not_found", error: error.message };
        onChecking();
        const status = await recoverUpload(input.requestId, scope);
        uploadSignal.throwIfAborted();
        if (status.status !== "ready") return { ...status, error: error instanceof Error ? error.message : undefined };
        saved = status.window;
      }
      return { status: "ready", window: saved };
    },
    dispose() { disposed = true; productRead?.controller.abort(); lifetime.abort(); credentialLifetime.abort(); window.clearTimeout(timer); document.removeEventListener("visibilitychange", onVisibility); window.removeEventListener?.("storage", onStorage); for (const lease of leases.values()) lease.release(); assets.clear(); listeners.clear(); },
  };
}
export type GalleryClient = ReturnType<typeof createGalleryClient>;
