import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { ConversationMessage, ConversationSnapshot } from "../../../shared/conversation";
import { activeProduct } from "../../../shared/active-product";
import { DEFAULT_UPLOAD_TITLE, isCustomerMediaIntent, windowTitle, type MediaPart, type VisualizationJobDto, type WindowPhotoDto } from "../../../shared/visualizations";
import { imageCanvasForPhoto } from "../../../shared/visualizations/image-canvas";
import { ImageViewer } from "../../../shared/visualizations/ImageViewer";
import type { ConversationClient } from "../session/types";
import { createGalleryClient, type ChatReferenceRead } from "./client";
import { UploadModal, type UploadDraft } from "./UploadModal";
import { VisualizationGallery } from "./VisualizationGallery";
import { VisualizationCard } from "./VisualizationCard";
import { WindowCard, WindowCarousel, deletedImageText, type WindowCarouselItem } from "./WindowCard";
import type { ProductGalleryPreview } from "../chat/product-gallery-media";
import { isCurrentProduct } from "../tools/product-controls";
import { photoAnalysisProgress, usePhotoAnalysisClock } from "./photo-analysis-progress";

const emptyDraft = (): UploadDraft => ({file: null, window: null, preview: null, title: "", consent: false});
type OpenImage = {kind: "upload"; photo: WindowPhotoDto} | {kind: "visualization"; job: VisualizationJobDto};
const customerSequence = (message: ConversationMessage) => message.sourceEndSequence ?? message.sourceSequence ?? message.endSequence ?? message.sequence ?? 0;
const customerInputVersion = (conversation: ConversationSnapshot | null) => {
  const latest = conversation?.messages.filter((message) => message.role === "user").reduce<ConversationMessage | undefined>(
    (previous, message) => !previous || customerSequence(message) >= customerSequence(previous) ? message : previous, undefined);
  // Voice captions can extend a bubble without changing its first fragment ID.
  return latest ? `${latest.id}:${customerSequence(latest)}` : null;
};
type UploadAttempt = {
  requestId: string;
  generationId: string;
  createdAt: string;
  jobId: string | null;
  conversationId: string | null;
  customerInputVersion: string | null;
  draft: UploadDraft;
  product: {path: string; title: string} | undefined;
  photo: WindowPhotoDto | null;
  progress: number;
  stage: "uploading" | "checking-upload" | "retry-upload" | "preparing" | "failed";
  error: string | null;
};

/** Gallery resources survive chat clearing; conversation and media keep separate lifetimes. */
export function useVisualizations({ session, conversation, galleryEnabled, view, onCustomerIntent, sendMessage, showChat }: {
  session: ConversationClient;
  conversation: ConversationSnapshot | null;
  galleryEnabled: boolean;
  view: "chat" | "cart" | "gallery";
  onCustomerIntent: () => void;
  sendMessage: (message: string, requestId?: string) => Promise<void>;
  showChat: () => void;
}) {
  const client = useMemo(() => createGalleryClient(session), [session]);
  const gallery = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const enabled = gallery.hasAccess ? gallery.enabled : galleryEnabled;
  const analysisNow = usePhotoAnalysisClock(gallery.windows.map((photo) => photo.analysis));
  const [modal, setModal] = useState(false);
  const [modalProduct, setModalProduct] = useState<{path: string; title: string} | undefined>();
  const [draft, setDraft] = useState<UploadDraft>(emptyDraft);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [attempts, setAttempts] = useState<UploadAttempt[]>([]);
  const [viewer, setViewer] = useState<OpenImage | null>(null);
  const [selectedWindow, setSelectedWindow] = useState<string | null>(null);
  const currentWindowId = conversation?.current?.selectedWindow?.id ?? null;
  const selectedProductPath = activeProduct(conversation)?.path ?? null;
  const urls = useRef(new Set<string>());
  const mounted = useRef(false);
  const fileVersion = useRef(0);
  const running = useRef(new Map<string, AbortController>());
  const previousConversation = useRef(conversation?.id);
  const advisorStarted = useRef(new Set<string>());
  const failedProductRead = useRef<string | null>(null);
  const sourceVersion = JSON.stringify(conversation?.messages.flatMap((message) => message.parts.filter((part) => part.type === "media")) ?? []);
  const referenceRequest = useRef<{ client: typeof client; sourceVersion: string; promise: Promise<void> } | null>(null);
  const [referenceRead, setReferenceRead] = useState<(ChatReferenceRead & { sourceVersion: string }) | null>(null);
  const currentReferenceRead = gallery.hasAccess && referenceRead?.sourceVersion === sourceVersion ? referenceRead : null;
  const readReferences = useCallback(() => {
    const existing = referenceRequest.current;
    if (existing?.client === client && existing.sourceVersion === sourceVersion) return existing.promise;
    const promise = client.loadReferences(JSON.parse(sourceVersion) as MediaPart[]).then((outcome) => {
      if (mounted.current && referenceRequest.current?.promise === promise) setReferenceRead({ sourceVersion, ...outcome });
    }).finally(() => { if (referenceRequest.current?.promise === promise) referenceRequest.current = null; });
    referenceRequest.current = { client, sourceVersion, promise };
    return promise;
  }, [client, sourceVersion]);
  useEffect(() => {
    mounted.current = true;
    void client.restore().catch(() => undefined);
    const ownedUrls = urls.current;
    return () => {
      mounted.current = false;
      // StrictMode immediately re-establishes this owner. True removal disposes
      // the client and its URLs after that synchronous lifecycle has finished.
      queueMicrotask(() => {
        if (mounted.current) return;
        // This is an async selection generation counter, not a DOM ref.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        fileVersion.current++;
        client.dispose();
        for (const url of ownedUrls) URL.revokeObjectURL(url);
        ownedUrls.clear();
      });
    };
  }, [client]);
  useEffect(() => {
    if (view === "gallery") void client.restore().catch(() => undefined);
  }, [client, view]);
  useEffect(() => {
    const previous = previousConversation.current;
    previousConversation.current = conversation?.id;
    if (previous && previous !== conversation?.id) {
      for (const request of running.current.values()) request.abort();
      setAttempts([]); setModal(false); fileVersion.current++;
      setDraft((current) => {
        if (typeof current.preview === "string" && urls.current.delete(current.preview)) URL.revokeObjectURL(current.preview);
        return emptyDraft();
      });
    }
  }, [conversation?.id]);
  useEffect(() => {
    if (gallery.hasAccess && conversation?.status === "active") void client.link().catch(() => undefined);
  }, [client, gallery.hasAccess, conversation?.id, conversation?.status]);
  useEffect(() => {
    if (gallery.hasAccess && sourceVersion !== "[]") void readReferences();
  }, [gallery.hasAccess, readReferences, sourceVersion]);
  useEffect(() => {
    if (!gallery.hasAccess || view !== "gallery") return;
    let disposed = false;
    void readReferences().then(async () => {
      if (!disposed && selectedProductPath && failedProductRead.current === selectedProductPath) {
        await client.loadProductVisualizations(selectedProductPath);
        if (!disposed) failedProductRead.current = null;
      }
    }).catch(() => undefined);
    return () => { disposed = true; };
  }, [client, gallery.hasAccess, view, readReferences, selectedProductPath]);
  useEffect(() => { setSelectedWindow(currentWindowId); }, [currentWindowId]);
  useEffect(() => {
    if (!gallery.hasAccess || !selectedProductPath) return;
    let disposed = false;
    // Existing previews stay readable when generation is disabled. This
    // optional lookup is independent of model turns and Gallery pagination.
    void client.loadProductVisualizations(selectedProductPath).then(() => {
      if (!disposed) failedProductRead.current = null;
    }).catch(() => { if (!disposed) failedProductRead.current = selectedProductPath; });
    return () => { disposed = true; };
  }, [client, gallery.hasAccess, selectedProductPath]);
  useEffect(() => {
    if (!viewer || gallery.loading) return;
    const exists = viewer.kind === "upload"
      ? gallery.windows.some((photo) => photo.id === viewer.photo.id)
      : gallery.visualizations.some((job) => job.id === viewer.job.id);
    if (!exists) setViewer(null);
  }, [gallery.loading, gallery.windows, gallery.visualizations, viewer]);
  const activity = () => session.noteMediaActivity?.();
  const openUpload = (suggestedTitle?: string | null, product?: {path: string; title: string}) => {
    activity();
    setDraftError(null); setMediaError(null);
    if (suggestedTitle) setDraft((current) => ({...current, title: current.title || suggestedTitle}));
    setModalProduct(product);
    setModal(true);
  };
  const release = (value: UploadDraft) => {
    if (typeof value.preview === "string" && urls.current.delete(value.preview)) URL.revokeObjectURL(value.preview);
  };
  const closeUpload = () => {
    fileVersion.current++;
    setModal(false);
    setDraft((value) => {
      if (!attempts.some((attempt) => attempt.draft.file === value.file && value.file)) { release(value); return emptyDraft(); }
      return value;
    });
  };
  const selectForReview = (photo: WindowPhotoDto) => {
    activity(); fileVersion.current++; setDraftError(null);
    setDraft((current) => { if (!attempts.some((attempt) => attempt.draft.file === current.file && current.file)) release(current); return {file: null, window: photo, preview: () => client.windowSource(photo), title: photo.title, consent: true, width: photo.width, height: photo.height}; });
    setModal(true);
    setModalProduct(undefined);
  };
  const selectFile = async (file: File) => {
    activity(); const version = ++fileVersion.current;
    let url: string | undefined;
    try {
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) throw new Error("Choose a JPEG, PNG or WebP photo.");
      if (!file.size || file.size > 25 * 1024 * 1024) throw new Error("Choose a photo no larger than 25 MB.");
      url = URL.createObjectURL(file); urls.current.add(url);
      const image = new Image(); image.src = url; await image.decode();
      const canvas = imageCanvasForPhoto(image.naturalWidth, image.naturalHeight);
      if (!mounted.current || version !== fileVersion.current) { if (urls.current.delete(url)) URL.revokeObjectURL(url); return; }
      setDraftError(null);
      setDraft((current) => {
        if (!attempts.some((attempt) => attempt.draft.file === current.file && current.file)) release(current);
        return {...current, file, window: null, preview: url!, width: canvas.width, height: canvas.height};
      });
    } catch (error) {
      if (url && urls.current.delete(url)) URL.revokeObjectURL(url);
      if (!mounted.current || version !== fileVersion.current) return;
      setDraftError(error instanceof Error ? error.message : "Choose a readable image.");
      setDraft((current) => { release(current); return {...current, file: null, window: null, preview: null, consent: false}; });
    }
  };
  const changeDraft = (patch: Partial<UploadDraft>) => {
    setDraft((current) => {
      if (patch.preview === null && !attempts.some((attempt) => attempt.draft.file === current.file && current.file)) release(current);
      return {...current, ...patch};
    });
  };
  const patchAttempt = (id: string, patch: Partial<UploadAttempt>) => {
    if (mounted.current) setAttempts((values) => values.map((item) => item.requestId === id ? {...item, ...patch} : item));
  };
  const execute = async (attempt: UploadAttempt, action: "submit" | "check" | "retry-upload" = "submit") => {
    if (running.current.has(attempt.requestId)) return;
    const request = new AbortController();
    running.current.set(attempt.requestId, request);
    patchAttempt(attempt.requestId, {stage: attempt.photo ? "preparing" : action === "submit" ? "uploading" : "checking-upload", error: null});
    try {
      const conversationId = attempt.conversationId ?? (await session.ensureMediaConversation()).conversationId;
      patchAttempt(attempt.requestId, {conversationId});
      const continuing = () => !request.signal.aborted && session.getSnapshot().conversation?.id === conversationId && session.getSnapshot().conversation?.status === "active";
      if (!continuing()) { release(attempt.draft); return; }
      let photo = attempt.photo;
      if (!photo && attempt.draft.file) {
        const result = action === "check"
          ? await client.recoverUpload(attempt.requestId, request.signal)
          : await client.upload({file: attempt.draft.file, title: attempt.draft.title, requestId: attempt.requestId, conversationId}, {
            scope: request.signal,
            retry: action === "retry-upload",
            onChecking: () => patchAttempt(attempt.requestId, {stage: "checking-upload"}),
            onProgress: (progress) => patchAttempt(attempt.requestId, {stage: "uploading", progress}),
          });
        if (!continuing()) { release(attempt.draft); return; }
        if (result.status !== "ready") {
          const error = result.status === "saving" ? "Your photo is still being saved. Check its status in a moment."
            : result.status === "not_found" ? result.error ?? "We haven’t found a saved copy of your photo. You can retry the upload."
            : result.status === "failed" ? result.error ?? "Your photo could not be saved. Choose an image to try again."
            : result.error ?? "We could not confirm that your photo was saved. Check its status before retrying.";
          patchAttempt(attempt.requestId, {stage: result.status === "not_found" ? "retry-upload" : "failed", error});
          return;
        }
        photo = result.window;
      }
      if (!photo) throw new Error("Choose an uploaded image or upload a room photo or mood board.");
      if (!continuing()) { release(attempt.draft); return; }
      patchAttempt(attempt.requestId, {photo, stage: "preparing", progress: 100});
      // The upload commits its photo and selection together. Refresh that event
      // on either acknowledgement path without selecting the photo a second time.
      if (attempt.draft.file) await session.refreshMediaContext();
      else if (!attempt.product && session.getSnapshot().conversation?.current?.selectedWindow?.id !== photo.id) await client.select(photo);
      if (!continuing()) { release(attempt.draft); return; }
      if (attempt.product) {
        const recovered = action !== "submit" ? await client.recoverStart(attempt.generationId) : null;
        if (recovered) patchAttempt(attempt.requestId, {jobId: recovered.id});
        else if (continuing()) {
          if (activeProduct(session.getSnapshot().conversation)?.path !== attempt.product.path || !isCurrentProduct(attempt.product.path))
            throw new Error("Return to the blind selected for this photo request before starting its preview.");
          await client.start(photo, attempt.product.path, attempt.generationId, (job) => patchAttempt(attempt.requestId, {jobId: job.id}));
        }
      }
      const current = session.getSnapshot().conversation;
      // A photo completion never overrides a newer customer turn or a different
      // selected window. Generation is already accepted; it is not requested twice.
      if (mounted.current && continuing() && current?.current?.selectedWindow?.id === photo.id && customerInputVersion(current) === attempt.customerInputVersion) {
        setSelectedWindow(photo.id);
        if ((!attempt.product || attempt.draft.file) && !advisorStarted.current.has(attempt.requestId)) {
          advisorStarted.current.add(attempt.requestId);
          const savedMessage = photo.title === DEFAULT_UPLOAD_TITLE ? "My image is saved." : `My image “${photo.title}” is saved.`;
          await sendMessage(attempt.product
            ? `My image “${photo.title}” is saved and its preview with ${attempt.product.title} has already started.`
            : attempt.draft.file ? savedMessage : `Use my uploaded image “${photo.title}”.`,
            attempt.product && attempt.draft.file ? attempt.generationId : undefined);
        }
      }
      release(attempt.draft);
      if (mounted.current) {
        setAttempts((values) => values.filter((item) => item.requestId !== attempt.requestId));
        // A late acknowledgement still releases its file, but cannot clear a
        // new chat's review of the same saved window.
        setDraft((current) => continuing() && ((attempt.draft.file && current.file === attempt.draft.file) || (attempt.draft.window && current.window?.id === attempt.draft.window.id)) ? emptyDraft() : current);
      }
    } catch (error) {
      if (!request.signal.aborted) patchAttempt(attempt.requestId, {stage: "failed", error: error instanceof Error ? error.message : "Your image request could not finish. Please check its status before trying again."});
    } finally { running.current.delete(attempt.requestId); }
  };
  const submit = (input: UploadDraft) => {
    const previous = attempts.find((attempt) => !!input.file && attempt.draft.file === input.file || !!input.window && attempt.draft.window?.id === input.window.id);
    if (previous) {
      if (previous.draft.title !== input.title) { setDraftError("Check the status of your previous image request before changing its details."); return; }
      setModal(false);
      showChat();
      void execute(previous, previous.stage === "retry-upload" ? "retry-upload" : "check");
      return;
    }
    if (modalProduct && (activeProduct(session.getSnapshot().conversation)?.path !== modalProduct.path || !isCurrentProduct(modalProduct.path))) {
      setDraftError("Return to the blind selected for this photo request before visualizing, or close this upload to choose another blind."); return;
    }
    if (attempts.length >= 4) { setDraftError("Wait for one of your photo requests to finish before adding another."); return; }
    activity();
    const current = session.getSnapshot().conversation;
    const attempt: UploadAttempt = {requestId: crypto.randomUUID(), generationId: crypto.randomUUID(), createdAt: new Date().toISOString(), jobId: null, conversationId: current?.id ?? null, customerInputVersion: customerInputVersion(current), draft: {...input, title: windowTitle(input.title)}, product: modalProduct, photo: input.window, progress: 0, stage: input.file ? "uploading" : "preparing", error: null};
    setModal(false); onCustomerIntent(); showChat(); setAttempts((values) => [...values, attempt]);
    void execute(attempt);
  };
  const chooseWindow = async (photo: WindowPhotoDto) => {
    activity(); setMediaError(null);
    const conversationId = session.getSnapshot().conversation?.id;
    try {
      await client.select(photo);
      if (session.getSnapshot().conversation?.id !== conversationId || session.getSnapshot().conversation?.status !== "active") return;
      setSelectedWindow(photo.id);
      await sendMessage(`Use my uploaded image “${photo.title}”.`);
    }
    catch (error) { setMediaError(error instanceof Error ? error.message : "Your image could not be selected."); }
  };
  const checkJob = async (job: VisualizationJobDto) => {
    activity(); setMediaError(null);
    try { await client.check(job); }
    catch (error) { setMediaError(error instanceof Error ? error.message : "Your visualization status could not be checked."); }
  };
  const openViewer = useCallback((job: VisualizationJobDto) => {
    session.noteMediaActivity?.();
    setViewer({kind: "visualization", job});
  }, [session]);
  const productPreviews = useMemo<ProductGalleryPreview[]>(() => gallery.visualizations
    .filter((job) => job.productPath === selectedProductPath && job.status === "completed" && job.resultAvailable)
    .map((job) => ({kind: "visualization", id: `visualization:${job.id}`, alt: `AI preview for ${job.windowTitle}`, width: job.width, height: job.height, sourceKey: `${job.id}:result`, source: () => client.resultSource(job), onOpen: () => openViewer(job)})), [client, gallery.visualizations, selectedProductPath, openViewer]);
  const viewerMedia = useMemo(() => {
    if (!viewer) return null;
    if (viewer.kind === "upload") {
      const {photo} = viewer;
      return {title: photo.title, width: photo.width, height: photo.height, loadImage: () => client.windowSource(photo), filename: `${photo.title}.jpg`};
    }
    const {job} = viewer;
    return {
      title: job.productTitle, roomName: job.windowTitle, width: job.width, height: job.height,
      loadImage: () => client.resultSource(job), before: () => client.beforeSource(job), filename: `roman-${job.id}.jpg`,
    };
  }, [client, viewer]);
  const removeViewedImage = async () => {
    if (!viewer) return;
    activity();
    if (viewer.kind === "upload") {
      await client.deleteWindow(viewer.photo);
      setSelectedWindow((current) => current === viewer.photo.id ? null : current);
    } else await client.deleteVisualization(viewer.job);
  };
  const isDeletedUpload = (id: string) => currentReferenceRead?.resolved === true || currentReferenceRead?.absentWindowIds.has(id) === true;
  const referencedWindows = (ids: readonly string[]) => ids.flatMap<WindowCarouselItem>((id) => {
    const photo = gallery.windows.find((item) => item.id === id);
    if (photo) return [photo];
    return isDeletedUpload(id) ? [{id, deleted: true}] : [];
  });
  const renderMedia = (part: MediaPart, messageCreatedAt: string): ReactNode => {
    const missing = (label: string, deleted = currentReferenceRead?.resolved) => {
      if (deleted) return deletedImageText;
      if (currentReferenceRead || (!gallery.hasAccess && !gallery.loading)) return `${label} could not load. Open Gallery to retry.`;
      return `Loading your ${label.toLowerCase()}…`;
    };
    if (part.kind === "renamed" || part.kind === "outcome") return null;
    if (part.kind === "upload") {
      // Each saved picker owns the uploads offered at that moment. Keep current
      // names/deletions authoritative without adding later uploads to history.
      const windows = part.windowIds
        ? referencedWindows(part.windowIds)
        : gallery.windows.filter((photo) => Date.parse(photo.createdAt) <= Date.parse(messageCreatedAt));
      return <WindowCarousel windows={windows} windowSource={client.windowSource}
        onUpload={() => openUpload(part.suggestedTitle)} uploadDisabled={!enabled} onSelect={(photo) => { void chooseWindow(photo); }} />;
    }
    if (part.kind === "windows") {
      const windows = referencedWindows(part.windowIds);
      return windows.length ? <WindowCarousel windows={windows} windowSource={client.windowSource} referenceOnly={part.purpose === "reference"}
        onUpload={() => openUpload()} uploadDisabled={!enabled} onSelect={(photo) => { void chooseWindow(photo); }} /> : <p className="roman-inline-event">{missing("Uploaded images")}</p>;
    }
    if (part.kind === "window") {
      const photo = gallery.windows.find((item) => item.id === part.windowId);
      return photo ? <div className="roman-inline-window"><WindowCard photo={photo} source={() => client.windowSource(photo)} analysisProgress={photoAnalysisProgress(photo.analysis, analysisNow)} onSelect={() => selectForReview(photo)} /></div> : <p className="roman-inline-event">{missing("Uploaded image", isDeletedUpload(part.windowId))}</p>;
    }
    const job = gallery.visualizations.find((item) => item.id === part.jobId);
    const retryConversation = gallery.enabled && conversation?.status === "active" && job && gallery.liveWindowIds.includes(job.windowId) ? conversation.id : null;
    return job ? <VisualizationCard job={job} source={() => client.beforeSource(job)} result={() => client.resultSource(job)} onOpen={openViewer} onCheck={(item) => { void checkJob(item); }}
      onRetry={retryConversation ? async (item, requestId) => { activity(); await client.retry(item, retryConversation, requestId); } : undefined} /> : <p className="roman-inline-event">{missing("Visualization")}</p>;
  };
  return {
    enabled, openUpload, renderMedia, productPreviews,
    analyzingRoom: conversation?.status === "active" && gallery.windows.some((photo) => photoAnalysisProgress(photo.analysis, analysisNow) !== null && (attempts.some((attempt) => attempt.conversationId === conversation.id && attempt.photo?.id === photo.id) || conversation.messages.some((message) => message.parts.some((part) => part.type === "media" && part.kind === "window" && part.customerIntent && part.windowId === photo.id)))),
    galleryView: <VisualizationGallery {...gallery} error={mediaError ?? gallery.error} selectedWindowId={selectedWindow} windowSource={client.windowSource} beforeSource={client.beforeSource} resultSource={client.resultSource}
      onForget={gallery.hasAccess ? client.forget : undefined}
      onViewWindow={(photo) => { activity(); setViewer({kind: "upload", photo}); }}
      onOpenVisualization={openViewer}
      onCheck={(job) => { void checkJob(job); }}
      hasMoreWindows={!!gallery.nextWindowsCursor}
      onLoadMoreWindows={() => { void client.loadWindows().catch(() => undefined); }} onLoadMoreVisualizations={() => { void client.loadVisualizations().catch(() => undefined); }} />,
    localCards: [mediaError && <p key="media-error" role="alert" className="roman-media-error">{mediaError}</p>, ...attempts.map((attempt) => {
      if (attempt.jobId && conversation?.messages.some((message) => message.parts.some((part) => part.type === "media" && part.kind === "visualization" && part.jobId === attempt.jobId))) return null;
      const needsAction = attempt.stage === "failed" || attempt.stage === "retry-upload";
      if ((!attempt.product || attempt.draft.file) && !needsAction && attempt.photo && conversation?.messages.some((message) => message.parts.some((part) => part.type === "media" && part.kind === "window" && part.windowId === attempt.photo!.id))) return null;
      const accepted = gallery.visualizations.find((item) => item.id === attempt.jobId);
      const job: VisualizationJobDto = {id: attempt.requestId, windowId: attempt.photo?.id ?? attempt.requestId, windowTitle: attempt.draft.title, productPath: attempt.product?.path ?? "", productTitle: attempt.product?.title ?? "Your uploaded image", status: needsAction ? "unknown" : "awaiting_product", width: attempt.photo?.width ?? attempt.draft.width ?? 1024, height: attempt.photo?.height ?? attempt.draft.height ?? 1024, createdAt: attempt.createdAt, startedAt: null, completedAt: null, error: attempt.error, resultAvailable: false};
      const currentPhoto = gallery.windows.find((photo) => photo.id === attempt.photo?.id) ?? attempt.photo;
      const retryUpload = attempt.stage === "retry-upload";
      return <div key={attempt.requestId} className="roman-local-media"><VisualizationCard job={accepted ?? job} source={attempt.draft.preview}
        uploadProgress={attempt.stage === "uploading" ? attempt.progress : undefined}
        checkingUpload={attempt.stage === "checking-upload"}
        analysisProgress={attempt.stage === "preparing" ? photoAnalysisProgress(currentPhoto?.analysis, analysisNow) : undefined}
        checkLabel={retryUpload ? "Retry upload" : undefined} onCheck={() => { void execute(attempt, retryUpload ? "retry-upload" : "check"); }} /></div>;
    })],
    dialogs: <>{modal && <UploadModal draft={draft} productTitle={modalProduct?.title}
      awaitingProduct={!!modalProduct && (selectedProductPath !== modalProduct.path || !isCurrentProduct(modalProduct.path))}
      onDraftChange={changeDraft} onFile={(file) => { void selectFile(file); }} onSubmit={submit} onClose={closeUpload}
      error={draftError} />}
      {viewerMedia && <ImageViewer {...viewerMedia} onDelete={removeViewedImage}
        onClose={() => setViewer((current) => current === viewer ? null : current)} />}</>,
  };
}

export const committedMediaIntent = (conversation: ConversationSnapshot | null) => !!conversation?.messages.some((message) => message.parts.some((part) => part.type === "media" && isCustomerMediaIntent(part)));
