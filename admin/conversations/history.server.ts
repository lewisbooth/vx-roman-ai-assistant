import type { QuestionSelection } from "../../shared/questions";
import type { ProductConfiguration } from "../../shared/product-configuration";

/** Server-projected history shared by text and voice; never a browser input. */
export interface ModelMessage {
  role: "user" | "assistant";
  text: string;
  /** Roman has replied through a widget, even when no assistant prose exists. */
  source?: "roman_question" | "application_state" | "memory" | "history_boundary";
  /** Original source range, unaffected by display reordering/grouping. */
  sequence?: number;
  endSequence?: number;
  /** Typed metadata for channel lifecycle decisions; text owns the model projection. */
  pendingQuestion?: QuestionSelection;
  /** Latest storefront observation for resolving a current-product tool target. */
  backgroundPath?: string;
  /** Latest verified Roman-selected product, distinct from the background. */
  activeProductPath?: string;
  /** Verified same-visit native display evidence, never a mutation capability. */
  measurementObservation?: ProductConfiguration;
}
