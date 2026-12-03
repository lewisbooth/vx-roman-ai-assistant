import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ConversationCurrentState } from "../../../shared/conversation";
import {
  CATALOGUE_RETRY_ANSWER,
  formatMeasurementAnswer,
  questionActions,
  questionNavigationView,
  type MeasurementQuestionRange,
  type MeasurementUnit,
  type QuestionPart,
} from "../../../shared/questions";

const unitTenthsOfMillimetre = { mm: 10, cm: 100, in: 254 } as const;

function measurementRangeInUnit(
  range: MeasurementQuestionRange | undefined,
  unit: MeasurementUnit,
) {
  if (!range) return undefined;
  // Keep the displayed bounds and the input's 0.1 steps on the same grid.
  const scaled = (value: number) => {
    const converted = value * unitTenthsOfMillimetre[range.unit] * 10 / unitTenthsOfMillimetre[unit];
    const nearest = Math.round(converted);
    // Don't round exact tenths inward because of floating-point noise.
    return Math.abs(converted - nearest) <= converted * Number.EPSILON * 2
      ? nearest : converted;
  };
  const min = Math.ceil(scaled(range.min)) / 10;
  const max = Math.floor(scaled(range.max)) / 10;
  return min <= max ? { min, max, unit } : range;
}

export function Question({
  part,
  active,
  disabled,
  voice,
  onAnswer,
  onNavigate,
  currentTurn = false,
  historySequence,
  historyId,
  measurementRange,
  catalogueRetry,
}: {
  part: QuestionPart;
  active: boolean;
  disabled: boolean;
  voice: boolean;
  onAnswer: (part: QuestionPart, answer: string) => Promise<void>;
  onNavigate?: (view: "cart") => void;
  currentTurn?: boolean;
  historySequence?: number;
  historyId?: string;
  measurementRange?: MeasurementQuestionRange;
  catalogueRetry?: ConversationCurrentState["catalogueRetry"];
}) {
  const id = useId();
  const text = useRef<HTMLParagraphElement>(null);
  const panel = useRef<HTMLElement>(null);
  const sending = useRef(false);
  const submittedFocus = useRef<Element | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const [measurementValue, setMeasurementValue] = useState("");
  const [selectedMeasurementUnit, setMeasurementUnit] = useState<MeasurementUnit>();
  const autoRetried = useRef(false);
  const [now, setNow] = useState(Date.now);

  useLayoutEffect(() => {
    if (!active && submittedFocus.current) {
      const paragraph = text.current;
      const root = paragraph?.getRootNode() as
        Document | ShadowRoot | undefined;
      const focused = root?.activeElement;
      // Keep a keyboard user's place when the submitted control disappears,
      // without taking focus back from the composer or another control.
      if (
        paragraph &&
        (!focused ||
          focused === paragraph.ownerDocument.body ||
          focused === submittedFocus.current)
      )
        paragraph.focus({ preventScroll: true });
      submittedFocus.current = null;
    }
  }, [active]);

  async function answer(value: string) {
    if (!active || disabled || sending.current) return;
    if (value === CATALOGUE_RETRY_ANSWER && catalogueRetry && Date.now() < catalogueRetry.at) return;
    const view = questionNavigationView(value);
    if (view && onNavigate) { onNavigate(view); return; }
    sending.current = true;
    const root = panel.current?.getRootNode() as
      Document | ShadowRoot | undefined;
    const focused = root?.activeElement;
    submittedFocus.current =
      focused && panel.current?.contains(focused) ? focused : null;
    setPending(true);
    setError(undefined);
    setInvalid(false);
    try {
      await onAnswer(part, value);
    } catch (cause) {
      submittedFocus.current = null;
      setError(
        cause instanceof Error
          ? cause.message
          : "Your answer could not be sent. Please try again.",
      );
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  const answerRef = useRef(answer);
  useLayoutEffect(() => { answerRef.current = answer; });
  const retryAt = catalogueRetry?.at;
  const automatic = catalogueRetry?.automatic;
  useEffect(() => {
    if (!active || retryAt === undefined) return;
    const deadline = retryAt;
    let timer: number | undefined;
    function tick() {
      window.clearTimeout(timer);
      const time = Date.now();
      setNow(time);
      const remaining = deadline - time;
      if (remaining > 0) {
        timer = window.setTimeout(tick, (remaining % 1000) || 1000);
      } else if (automatic && !disabled && !voice && !document.hidden &&
        !sending.current && !autoRetried.current) {
        autoRetried.current = true;
        void answerRef.current(CATALOGUE_RETRY_ANSWER);
      }
    }
    tick();
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [active, retryAt, automatic, disabled, voice]);

  const seconds = retryAt === undefined ? 0 : Math.max(0, Math.ceil((retryAt - now) / 1000));
  const remaining = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const measurement = part.measurement;
  const measurementUnit = selectedMeasurementUnit ?? measurement?.unit ?? "mm";
  const displayRange = measurement && measurementRangeInUnit(measurementRange, measurementUnit);
  const inputRange = displayRange?.unit === measurementUnit ? displayRange : undefined;
  const rangeLabel = displayRange && `Range: ${displayRange.min}-${displayRange.max}${displayRange.unit}`;
  const actionButtons = questionActions(part)
    .filter((action) => action.kind !== "navigation" || onNavigate)
    .map((action) => {
      const countingDown = action.label === CATALOGUE_RETRY_ANSWER && seconds > 0;
      return (
        <button
          key={action.label}
          type="button"
          disabled={disabled || pending || countingDown}
          aria-label={countingDown ? action.label : undefined}
          onClick={() => {
            if (action.kind === "navigation") onNavigate?.(action.view);
            else void answer(action.label);
          }}
        >
          {action.label}
          {countingDown && <span aria-hidden="true"> ({remaining})</span>}
        </button>
      );
    });
  // Keep the component mounted when an optimistic voice answer retires it.
  // Failed submissions can restore the numeric draft and error without a
  // manufactured transcript row or a separate question-state cache.
  if (!active && part.voiceReply) return null;
  // The active card owns its question. Once answered, leave one plain-text
  // history entry. Voice captions alone own spoken history.
  const transcript = !part.voiceReply && !active && (
    <p
      ref={text}
      id={id}
      tabIndex={-1}
      className="roman-message-text"
      style={{ outline: "none" }}
    >
      {part.question}
    </p>
  );
  const controls = active && (
    <section
      ref={panel}
      className="roman-action-panel roman-question"
      aria-labelledby={`${id}-prompt`}
      aria-busy={pending}
      aria-live={voice ? "off" : "polite"}
    >
      <p id={`${id}-prompt`} className="roman-message-text">
        {part.question}
      </p>
      {measurement ? (
        <>
          {measurement.instructions && (
            <p
              id={`${id}-instructions`}
              className="roman-measurement-instructions"
            >
              {measurement.instructions}
            </p>
          )}
          <form
            className="roman-measurement-form"
            // The range and step guide entry. Roman can still interpret typed readings.
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (disabled || sending.current) return;
              try {
                const reading = measurementValue && `${measurementValue} ${measurementUnit}`;
                void answer(formatMeasurementAnswer(part, reading));
              } catch (cause) {
                setInvalid(true);
                setError(
                  cause instanceof Error
                    ? cause.message
                    : "Enter your measurement or reply.",
                );
              }
            }}
          >
            <div className="roman-action-buttons roman-measurement-entry">
              <div className="roman-measurement-field roman-text-entry">
                <div className="roman-text-entry-glow" aria-hidden="true" />
                <input
                  id={`${id}-measurement`}
                  type="number"
                  step="0.1"
                  min={inputRange?.min}
                  max={inputRange?.max}
                  aria-label={part.question}
                  required
                  value={measurementValue}
                  disabled={disabled}
                  readOnly={pending}
                  aria-invalid={invalid}
                  aria-describedby={
                    [
                      measurement.instructions && `${id}-instructions`,
                      rangeLabel && `${id}-range`,
                      error && `${id}-error`,
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  onChange={(event) => {
                    setMeasurementValue(event.target.value);
                    setError(undefined);
                    setInvalid(false);
                  }}
                />
                <select
                  aria-label="Measurement unit"
                  disabled={disabled || pending}
                  value={measurementUnit}
                  onChange={(event) => {
                    setMeasurementUnit(event.currentTarget.value as MeasurementUnit);
                    setError(undefined);
                    setInvalid(false);
                  }}
                >
                  <option value="mm">mm</option>
                  <option value="cm">cm</option>
                  <option value="in">in</option>
                </select>
              </div>
              <button type="submit" disabled={disabled || pending}>
                Submit
              </button>
              {actionButtons}
            </div>
          </form>
        </>
      ) : (
        <div className="roman-action-buttons">
          {actionButtons}
        </div>
      )}
      <p
        id={rangeLabel ? `${id}-range` : undefined}
        className={rangeLabel ? "roman-measurement-range" : "roman-question-hint"}
      >
        {rangeLabel ?? (voice
          ? measurement
            ? "Reply aloud or enter your measurement."
            : "Reply aloud or choose an answer."
          : "Or reply in your own words.")}
      </p>
      {error && (
        <p id={`${id}-error`} role="alert" className="roman-chat-error">
          {error}
        </p>
      )}
    </section>
  );
  return (
    <li
      data-history-sequence={historySequence}
      data-history-id={historyId}
      className="roman-message roman-message-assistant"
      data-current-turn={currentTurn ? "true" : undefined}
      data-active-question={active || undefined}
    >
      <span className="sr-only">Roman:</span>
      <div className="roman-message-parts">
        {transcript}
        {controls}
      </div>
    </li>
  );
}
