import type { WindowPhotoDto } from "../../../shared/visualizations";
import type { ImageSource } from "../../../shared/visualizations/ImageComparison";
import { ProductCarousel } from "../chat/ProductCarousel";
import { PrivateImage } from "./PrivateImage";
import { PhotoAnalysisProgress } from "./PhotoAnalysisProgress";
import { MediaCardTarget } from "./MediaCardTarget";

export function WindowCard({ photo, source, selected = false, disabled = false, analysisProgress,
  onSelect, onView }: {
  photo: WindowPhotoDto;
  source: ImageSource | (() => ImageSource);
  selected?: boolean;
  disabled?: boolean;
  analysisProgress?: number | null;
  onSelect?: () => void;
  onView?: () => void;
}) {
  const analyzing = analysisProgress !== undefined && analysisProgress !== null;
  const activate = onView ?? onSelect;
  const Title = activate ? "span" : "h3";
  return <article className="roman-media-card roman-window-card" data-selected={selected}>
    <MediaCardTarget label={`${onView ? "View" : "Use"} ${photo.title}`} onActivate={activate} disabled={disabled}>
      <span className="roman-window-image">
        <PrivateImage source={source} sourceKey={photo.id} alt={photo.title} />
        {analyzing && <PhotoAnalysisProgress progress={analysisProgress} />}
        {activate && !analyzing && <span className="roman-window-use" aria-hidden="true">{onView ? "View image" : "Use this image"} →</span>}
      </span>
      <Title className="roman-media-card-title">{photo.title}</Title>
    </MediaCardTarget>
  </article>;
}

export const deletedImageText = "This image was deleted";
export type WindowCarouselItem = WindowPhotoDto | { id: string; deleted: true };

export function WindowCarousel({ windows, windowSource, onUpload, uploadDisabled = false, onSelect, referenceOnly = false }: {
  windows: readonly WindowCarouselItem[];
  windowSource: (photo: WindowPhotoDto) => ImageSource;
  onUpload: () => void;
  uploadDisabled?: boolean;
  onSelect: (photo: WindowPhotoDto) => void;
  referenceOnly?: boolean;
}) {
  return <ProductCarousel itemLabel="uploaded images"><ul className="roman-product-list roman-window-carousel">
    {!referenceOnly && <li><article className="roman-media-card roman-window-card roman-window-upload-card">
      <button type="button" className="roman-window-choice" disabled={uploadDisabled} onClick={onUpload}>
        <span className="roman-window-image roman-window-upload-image" aria-hidden="true">
          <svg viewBox="0 0 48 48"><path d="M8 29v9a3 3 0 0 0 3 3h26a3 3 0 0 0 3-3v-9M24 32V7m-9 9 9-9 9 9" /></svg>
        </span>
        <span className="roman-media-card-title">Upload a room photo or mood board</span>
      </button>
    </article></li>}
    {windows.map((photo) => <li key={photo.id}>{"deleted" in photo
      ? <p className="roman-inline-event">{deletedImageText}</p>
      : <WindowCard photo={photo} source={() => windowSource(photo)} onSelect={referenceOnly ? undefined : () => onSelect(photo)} />}</li>)}
  </ul></ProductCarousel>;
}
