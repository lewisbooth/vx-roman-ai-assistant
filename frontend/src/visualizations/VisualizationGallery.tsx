import type { VisualizationJobDto, WindowPhotoDto } from "../../../shared/visualizations";
import type { ImageSource } from "../../../shared/visualizations/ImageComparison";
import { LoadMoreSentinel } from "./LoadMoreSentinel";
import { VisualizationCard } from "./VisualizationCard";
import { WindowCard } from "./WindowCard";

export function VisualizationGallery({ windows, visualizations, windowSource, beforeSource, resultSource, selectedWindowId,
  onViewWindow, onRenameWindow, onDeleteWindow, onOpenVisualization, onDeleteVisualization, onCheck,
  loading = false, error, hasMoreWindows = false, nextVisualizationsCursor, onLoadMoreWindows, onLoadMoreVisualizations }: {
  windows: readonly WindowPhotoDto[];
  visualizations: readonly VisualizationJobDto[];
  windowSource: (photo: WindowPhotoDto) => ImageSource;
  beforeSource: (job: VisualizationJobDto) => ImageSource;
  resultSource: (job: VisualizationJobDto) => ImageSource;
  selectedWindowId?: string | null;
  onViewWindow: (photo: WindowPhotoDto) => void;
  onRenameWindow: (photo: WindowPhotoDto, title: string) => Promise<void> | void;
  onDeleteWindow: (photo: WindowPhotoDto) => Promise<void> | void;
  onOpenVisualization: (job: VisualizationJobDto) => void;
  onDeleteVisualization: (job: VisualizationJobDto) => Promise<void> | void;
  onCheck?: (job: VisualizationJobDto) => void;
  loading?: boolean;
  error?: string | null;
  hasMoreWindows?: boolean;
  nextVisualizationsCursor?: string | null;
  onLoadMoreWindows?: () => void;
  onLoadMoreVisualizations?: () => void;
}) {
  // The shared client still resolves failed jobs for their chat receipts.
  const visiblePreviews = visualizations.filter((job) => job.status !== "failed");
  return <div className="roman-gallery roman-visualization-gallery" aria-label="Your gallery" aria-busy={loading}>
    {error && <p role="alert" className="roman-media-error">{error}</p>}
    <section aria-labelledby="roman-gallery-uploads">
      <div className="roman-gallery-section-heading"><h2 id="roman-gallery-uploads">Your Uploads</h2></div>
      {windows.length ? <ul className="roman-media-grid">{windows.map((photo) => <li key={photo.id}><WindowCard photo={photo} source={() => windowSource(photo)} selected={selectedWindowId === photo.id}
        onView={() => onViewWindow(photo)} onRename={onRenameWindow} onDelete={onDeleteWindow} /></li>)}</ul>
        : <p className="roman-media-empty">{loading ? "Loading your uploads…" : "Save a room photo or mood board to help Roman understand your space and style."}</p>}
      <LoadMoreSentinel key={windows.at(-1)?.id} enabled={hasMoreWindows && !loading} onLoadMore={onLoadMoreWindows} />
    </section>
    <section aria-labelledby="roman-gallery-visualizations">
      <div className="roman-gallery-section-heading"><h2 id="roman-gallery-visualizations">Your Visualizations</h2></div>
      {visiblePreviews.length ? <ul className="roman-media-grid">{visiblePreviews.map((job) => <li key={job.id}><VisualizationCard job={job}
        source={() => beforeSource(job)}
        result={() => resultSource(job)} onOpen={onOpenVisualization}
        onCheck={onCheck} onDelete={onDeleteVisualization} /></li>)}</ul>
        : <p className="roman-media-empty">{loading ? "Loading your visualizations…" : "Your room previews will appear here."}</p>}
      <LoadMoreSentinel key={nextVisualizationsCursor} enabled={!!nextVisualizationsCursor && !loading} onLoadMore={onLoadMoreVisualizations} />
    </section>
  </div>;
}
