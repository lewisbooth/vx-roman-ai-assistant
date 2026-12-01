import "../../shared/visualizations/image-comparison.css";
import "../../shared/visualizations/visualization-dialog.css";
import { useCallback, useEffect, useRef, useState } from "react";
import type { MediaPart } from "../../shared/visualizations";
import { ImageViewer } from "../../shared/visualizations/ImageViewer";
import type { ConversationInspection } from "./contracts";

function mediaUrl(
  conversationId: string,
  type: "window" | "before" | "result",
  id: string,
) {
  return `/app/conversations/${encodeURIComponent(conversationId)}/media/${type}/${encodeURIComponent(id)}`;
}

function InspectedMediaImage({
  id,
  type,
  title,
  roomName,
  width,
  height,
  deletable,
  conversationId,
  onRemoved,
}: {
  id: string;
  type: "window" | "result";
  title: string;
  roomName?: string;
  width: number;
  height: number;
  deletable: boolean;
  conversationId: string;
  onRemoved?: () => void;
}) {
  const [opened, setOpened] = useState(false);
  const requests = useRef(new Set<AbortController>());
  useEffect(() => {
    if (!opened) return;
    const pending = requests.current;
    return () => {
      for (const request of pending) request.abort();
      pending.clear();
    };
  }, [opened]);
  const load = useCallback(
    async (assetType: "window" | "before" | "result") => {
      const abort = new AbortController();
      requests.current.add(abort);
      try {
        const response = await fetch(mediaUrl(conversationId, assetType, id), {
          signal: abort.signal,
          credentials: "same-origin",
          cache: "no-store",
        });
        if (
          !response.ok ||
          !response.headers.get("content-type")?.startsWith("image/")
        )
          return null;
        const blob = await response.blob();
        if (abort.signal.aborted) return null;
        const url = URL.createObjectURL(blob);
        return { url, blob, release: () => URL.revokeObjectURL(url) };
      } catch {
        return null;
      } finally {
        requests.current.delete(abort);
      }
    },
    [conversationId, id],
  );
  const loadImage = useCallback(() => load(type), [load, type]);
  const loadBefore = useCallback(() => load("before"), [load]);
  const url = mediaUrl(conversationId, type, id);
  const remove = async () => {
    const response = await fetch(url, {
      method: "DELETE",
      credentials: "same-origin",
      cache: "no-store",
    }).catch(() => null);
    if (!response || (!response.ok && response.status !== 404))
      throw new Error("Unable to delete this image. Please try again.");
    onRemoved?.();
  };
  return (
    <>
      <button
        type="button"
        onClick={() => setOpened(true)}
        className="block w-full overflow-hidden rounded border border-gray-200 text-left"
      >
        <img
          src={url}
          alt={roomName ? `${title} in ${roomName}` : title}
          className="max-h-64 w-full object-contain"
          loading="lazy"
          decoding="async"
        />
        <span className="block p-2 text-sm underline">
          {type === "window" ? "View image" : "Compare and download"}
        </span>
      </button>
      {opened && (
        <ImageViewer
          title={title}
          roomName={roomName}
          loadImage={loadImage}
          before={type === "result" ? loadBefore : undefined}
          filename={`roman-${type === "window" ? "photo-" : ""}${id.slice(0, 8)}.jpg`}
          width={width}
          height={height}
          onDelete={deletable ? remove : undefined}
          onClose={() => setOpened(false)}
        />
      )}
    </>
  );
}

export function InspectedMedia({
  part,
  media,
  conversationId,
  onRemoved,
}: {
  part: MediaPart;
  media: Pick<ConversationInspection, "windows" | "visualizations">;
  conversationId: string;
  onRemoved?: () => void;
}) {
  if (part.kind === "renamed")
    return (
      <p>
        Renamed window: {part.previousTitle} → {part.title}
      </p>
    );
  if (part.kind === "upload")
    return (
      <p>
        Photo upload offered
        {part.suggestedTitle ? ` for ${part.suggestedTitle}` : ""}.
      </p>
    );
  if (part.kind === "windows")
    return (
      <div>
        <p className="text-sm font-semibold">Window photo choices</p>
        <ul className="list-inside list-disc text-sm">
          {part.windowIds.map((id) => (
            <li key={id}>
              {media.windows.find((window) => window.id === id)?.title ??
                "Unavailable window photo"}
            </li>
          ))}
        </ul>
      </div>
    );
  if (part.kind === "outcome") return <p>Visualization {part.status}.</p>;
  if (part.kind === "window") {
    const photo = media.windows.find((window) => window.id === part.windowId);
    return (
      <div className="max-w-sm space-y-2">
        <p className="font-semibold">
          Window photo: {photo?.title ?? part.title}
        </p>
        {photo?.available ? (
          <InspectedMediaImage
            key={mediaUrl(conversationId, "window", photo.id)}
            {...photo}
            type="window"
            conversationId={conversationId}
            onRemoved={onRemoved}
          />
        ) : (
          <p className="text-sm text-gray-600">Photo deleted or unavailable.</p>
        )}
      </div>
    );
  }
  const job = media.visualizations.find((job) => job.id === part.jobId);
  return (
    <div className="max-w-sm space-y-2">
      <p className="font-semibold">
        {job ? `${job.windowTitle} · ${job.productTitle}` : "Visualization"}
      </p>
      {job?.available ? (
        <InspectedMediaImage
          key={mediaUrl(conversationId, "result", job.id)}
          id={job.id}
          type="result"
          title={job.productTitle}
          roomName={job.windowTitle}
          width={job.width}
          height={job.height}
          deletable
          conversationId={conversationId}
          onRemoved={onRemoved}
        />
      ) : (
        <p className="text-sm text-gray-600">
          {job?.deleted
            ? "Visualization deleted."
            : job
              ? job.error || `Visualization ${job.status.replaceAll("_", " ")}.`
              : "Visualization unavailable."}
        </p>
      )}
    </div>
  );
}
