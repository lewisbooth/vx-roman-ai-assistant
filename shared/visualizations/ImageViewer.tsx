import { useEffect, useRef, useState } from "react";
import { ImageComparison, type ImageResolver } from "./ImageComparison";
import { VisualizationDialog } from "./VisualizationDialog";
import { saveVisualization, type VisualizationAsset } from "./save-visualization";

type LoadImage = () => Promise<VisualizationAsset | null>;

/** Fullscreen viewer for an authorized saved image, with an optional before/after comparison. */
export function ImageViewer({ title, roomName, loadImage, filename, width, height, before, onDelete, onClose }: {
  title: string;
  roomName?: string;
  loadImage: LoadImage;
  filename: string;
  width: number;
  height: number;
  before?: ImageResolver;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}) {
  const [request, setRequest] = useState<{ load: LoadImage; source: Promise<string | null>; asset?: VisualizationAsset | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    setSaveError(null);
    let disposed = false;
    let held: VisualizationAsset | null = null;
    // Display and download borrow the same object URL from this viewer.
    const source = loadImage().catch(() => null).then((asset) => {
      if (disposed) { asset?.release?.(); return null; }
      held = asset;
      setRequest({ load: loadImage, source, asset });
      return asset?.url ?? null;
    });
    setRequest({ load: loadImage, source });
    return () => { disposed = true; mounted.current = false; held?.release?.(); };
  }, [loadImage]);
  const current = request?.load === loadImage ? request : null;
  const asset = current?.asset;
  const download = async () => {
    if (!asset || saving) return;
    setSaving(true); setSaveError(null);
    try { await saveVisualization(asset, filename); }
    catch { if (mounted.current) setSaveError("Unable to save this image. Please try again."); }
    finally { if (mounted.current) setSaving(false); }
  };
  return <>
    <VisualizationDialog title={title} subtitle={roomName ? `Shown in '${roomName}'` : undefined} fullscreen onClose={onClose}>
      <div className="roman-visualization-viewer-image">
        {current && <ImageComparison before={before} image={current.source} alt={before === undefined ? title : "After visualization"} width={width} height={height} />}
      </div>
      <footer className="roman-visualization-viewer-footer">
        {before !== undefined && <p>AI preview only. Colour, fit and scale may differ from the finished product.</p>}
        <div className="roman-visualization-viewer-actions">
          <button type="button" className="roman-visualization-viewer-button roman-visualization-save" disabled={!asset || saving} onClick={() => { void download(); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M4 17v3h16v-3" /></svg>
            <span className="roman-visualization-save-desktop">Download</span><span className="roman-visualization-save-mobile">Save Image</span>
          </button>
          {onDelete && <button type="button" className="roman-visualization-viewer-button" onClick={() => setConfirming(true)}>Delete this image</button>}
        </div>
        {saveError && <p role="status" className="roman-visualization-viewer-error">{saveError}</p>}
      </footer>
    </VisualizationDialog>
    {confirming && onDelete && <DeleteImageDialog upload={before === undefined} onDelete={onDelete} onCancel={() => setConfirming(false)} onDeleted={onClose} />}
  </>;
}

function DeleteImageDialog({ upload, onDelete, onCancel, onDeleted }: { upload: boolean; onDelete: () => Promise<void>; onCancel: () => void; onDeleted: () => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = useRef(false);
  const remove = async () => {
    if (locked.current) return;
    locked.current = true;
    setPending(true); setError(null);
    try {
      await onDelete();
      onDeleted();
    } catch (reason) {
      locked.current = false;
      setPending(false);
      setError(reason instanceof Error ? reason.message : "Unable to delete this image. Please try again.");
    }
  };
  const description = upload
    ? "This removes the image from Your Uploads. Previews using it keep the original for Before/After. Delete those previews too to remove the original."
    : "This permanently deletes this preview.";
  return <VisualizationDialog title="Delete this image?" description={description} className="roman-image-delete-confirmation" showClose={false} pending={pending} onClose={onCancel}>
    <div className="roman-visualization-viewer-actions">
      <button type="button" className="roman-visualization-viewer-button" onClick={onCancel} disabled={pending}>Cancel</button>
      <button type="button" className="roman-visualization-viewer-button roman-image-delete-confirm" data-roman-confirm-delete-image onClick={() => { void remove(); }} disabled={pending}>{pending ? "Deleting…" : "Delete image"}</button>
    </div>
    {error && <p role="alert" className="roman-visualization-viewer-error">{error}</p>}
  </VisualizationDialog>;
}
