import { useState } from "react";
import type { VisualizationJobDto, WindowPhotoDto } from "../../../shared/visualizations";
import type { ImageSource } from "../../../shared/visualizations/ImageComparison";
import { LoadMoreSentinel } from "./LoadMoreSentinel";
import { VisualizationCard } from "./VisualizationCard";
import { WindowCard } from "./WindowCard";

export function VisualizationGallery({ windows, visualizations, windowSource, beforeSource, resultSource, selectedWindowId,
  onViewWindow, onOpenVisualization, onCheck, onForget,
  loading = false, error, hasMoreWindows = false, nextVisualizationsCursor, onLoadMoreWindows, onLoadMoreVisualizations }: {
  windows: readonly WindowPhotoDto[];
  visualizations: readonly VisualizationJobDto[];
  windowSource: (photo: WindowPhotoDto) => ImageSource;
  beforeSource: (job: VisualizationJobDto) => ImageSource;
  resultSource: (job: VisualizationJobDto) => ImageSource;
  selectedWindowId?: string | null;
  onViewWindow: (photo: WindowPhotoDto) => void;
  onOpenVisualization: (job: VisualizationJobDto) => void;
  onCheck?: (job: VisualizationJobDto) => void;
  onForget?: () => Promise<void>;
  loading?: boolean;
  error?: string | null;
  hasMoreWindows?: boolean;
  nextVisualizationsCursor?: string | null;
  onLoadMoreWindows?: () => void;
  onLoadMoreVisualizations?: () => void;
}) {
  const [confirmForget, setConfirmForget] = useState(false);
  const [forgetting, setForgetting] = useState(false);
  const [forgetError, setForgetError] = useState<string | null>(null);
  async function forget() {
    if (!onForget || forgetting) return;
    setForgetting(true);
    setForgetError(null);
    try {
      await onForget();
      setConfirmForget(false);
    } catch (error) {
      setForgetError(error instanceof Error ? error.message : "Your Gallery could not be closed.");
    } finally {
      setForgetting(false);
    }
  }
  // The shared client still resolves failed jobs for their chat receipts.
  const visiblePreviews = visualizations.filter((job) => job.status !== "failed");
  return <div className="roman-gallery roman-visualization-gallery" aria-label="Your gallery" aria-busy={loading}>
    {error && <p role="alert" className="roman-media-error">{error}</p>}
    <section aria-labelledby="roman-gallery-uploads">
      <div className="roman-gallery-section-heading"><h2 id="roman-gallery-uploads">Your Uploads</h2></div>
      {windows.length ? <ul className="roman-media-grid">{windows.map((photo) => <li key={photo.id}><WindowCard photo={photo} source={() => windowSource(photo)} selected={selectedWindowId === photo.id}
        onView={() => onViewWindow(photo)} /></li>)}</ul>
        : <p className="roman-media-empty">{loading ? "Loading your uploads…" : "Save a room photo or mood board to help Roman understand your space and style."}</p>}
      <LoadMoreSentinel key={windows.at(-1)?.id} enabled={hasMoreWindows && !loading} onLoadMore={onLoadMoreWindows} />
    </section>
    <section aria-labelledby="roman-gallery-visualizations">
      <div className="roman-gallery-section-heading"><h2 id="roman-gallery-visualizations">Your Visualizations</h2></div>
      {visiblePreviews.length ? <ul className="roman-media-grid">{visiblePreviews.map((job) => <li key={job.id}><VisualizationCard job={job}
        source={() => beforeSource(job)}
        result={() => resultSource(job)} onOpen={onOpenVisualization}
        onCheck={onCheck} /></li>)}</ul>
        : <p className="roman-media-empty">{loading ? "Loading your visualizations…" : "Your room previews will appear here."}</p>}
      <LoadMoreSentinel key={nextVisualizationsCursor} enabled={!!nextVisualizationsCursor && !loading} onLoadMore={onLoadMoreVisualizations} />
    </section>
    {onForget && <div className="roman-gallery-privacy">
      {confirmForget ? <>
        <p>Forget this Gallery in all tabs on this browser. You’ll lose access to its saved images.</p>
        {forgetError && <p role="alert" className="roman-media-error">{forgetError}</p>}
        <div className="roman-gallery-privacy-actions">
          <button className="roman-media-button" type="button" disabled={forgetting} onClick={() => void forget()}>{forgetting ? "Closing Gallery…" : "Forget Gallery"}</button>
          <button className="roman-media-button" type="button" disabled={forgetting} onClick={() => { setConfirmForget(false); setForgetError(null); }}>Cancel</button>
        </div>
      </> : <button className="roman-media-button" type="button" onClick={() => setConfirmForget(true)}>Forget Gallery access</button>}
    </div>}
  </div>;
}
