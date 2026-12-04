import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { MAX_MESSAGE_LENGTH } from "../../../shared/conversation";
import { StartVoiceButton, UploadImageButton } from "./VoiceControls";

type ComposerProps = {
  busy: boolean;
  disabled?: boolean;
  unavailable?: boolean;
  voiceControls?: ReactNode;
  queuedMessages?: ReactNode;
  error: string | null;
  onClearError?: () => void;
  onRetryAvailability?: () => Promise<void>;
  onSend: (message: string) => Promise<void>;
  onStartVoice?: () => Promise<void>;
  onUpload?: () => void;
};

export function Composer({
  busy,
  disabled = false,
  unavailable = false,
  voiceControls,
  queuedMessages,
  error,
  onClearError,
  onRetryAvailability,
  onSend,
  onStartVoice,
  onUpload,
}: ComposerProps) {
  const id = useId();
  const [message, setMessage] = useState("");
  const [sendError, setSendError] = useState<string>();
  const [sending, setSending] = useState(false);
  const [checkingConnection, setCheckingConnection] = useState(false);
  const retryingConnection = useRef(false);
  const submitting = useRef(false);
  const draftRevision = useRef(0);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const textUnavailable = unavailable && !voiceControls;
  const sendDisabled = disabled || sending || textUnavailable;
  const hasMessage = !!message.trim();
  const displayedError = error || (!textUnavailable && sendError);
  const sendLabel = busy ? "Queue message" : "Send";

  async function retryConnection() {
    if (!onRetryAvailability || retryingConnection.current) return;
    retryingConnection.current = true;
    setCheckingConnection(true);
    try {
      await onRetryAvailability();
    } finally {
      retryingConnection.current = false;
      setCheckingConnection(false);
    }
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    const text = message.trim();
    if (!text || sendDisabled || voiceControls || submitting.current) return;
    // Focus during the user's submission, never after the network response: a
    // later completion must not steal focus from another control or voice mode.
    textarea.current?.focus({ preventScroll: true });
    submitting.current = true;
    const submittedRevision = draftRevision.current;
    setSending(true);
    setSendError(undefined);
    try {
      await onSend(text);
      // Enqueueing is immediate, but a completion must still leave any newer
      // typing intact. Network delivery belongs to the queue owner.
      if (draftRevision.current === submittedRevision) setMessage("");
    } catch (cause) {
      setSendError(
        cause instanceof Error
          ? cause.message
          : "Your message could not be sent.",
      );
    } finally {
      submitting.current = false;
      setSending(false);
    }
  }

  return (
    <div className="roman-composer">
      {queuedMessages}
      {textUnavailable && onRetryAvailability && (
        <div className="roman-unavailable-retry">
          <button
            type="button"
            disabled={checkingConnection}
            onClick={() => void retryConnection()}
          >
            {checkingConnection ? "Checking connection…" : "Retry connection"}
          </button>
        </div>
      )}
      {displayedError && (
        <p className="roman-chat-error" role="alert">
          {displayedError}
          {error && onClearError && (
            <button
              type="button"
              className="roman-chat-retry"
              onClick={() => {
                setSendError(undefined);
                onClearError();
              }}
            >
              Retry connection
            </button>
          )}
        </p>
      )}
      <form
        className="roman-text-entry"
        onSubmit={(event) => void submit(event)}
        aria-busy={sending}
        data-unavailable={textUnavailable || undefined}
      >
        <span className="roman-text-entry-glow" aria-hidden="true" />
        {textUnavailable ? (
          <div
            className="roman-composer-unavailable"
            data-actions={onUpload && onStartVoice ? 2 : onUpload || onStartVoice ? 1 : undefined}
          >
            <div className="roman-unavailable-bar" role="status">
              Text chat is currently unavailable
            </div>
            {(onStartVoice || onUpload) && (
              <div className="roman-composer-actions" data-upload={!!onUpload && !!onStartVoice || undefined}>
                {onStartVoice && <StartVoiceButton onStart={onStartVoice} disabled={disabled} />}
                {onUpload && <UploadImageButton onUpload={onUpload} />}
              </div>
            )}
          </div>
        ) : voiceControls ? (
          <div
            className="roman-composer-voice"
            data-upload={!!onUpload || undefined}
          >
            {voiceControls}
            {onUpload && <UploadImageButton onUpload={onUpload} />}
          </div>
        ) : (
          <>
            <label htmlFor={id} className="sr-only">
              Message Roman
            </label>
            <div
              className="roman-composer-field"
              data-upload={(!!onUpload && !hasMessage) || undefined}
            >
              <textarea
                ref={textarea}
                data-roman-composer
                id={id}
                value={message}
                onChange={(event) => {
                  draftRevision.current++;
                  setMessage(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    void submit();
                  }
                }}
                rows={1}
                maxLength={MAX_MESSAGE_LENGTH}
                placeholder="Ask Roman anything..."
                disabled={disabled}
              />
              <div
                className="roman-composer-actions"
                data-upload={(!!onUpload && !hasMessage) || undefined}
              >
                {hasMessage ? (
                  <button
                    type="submit"
                    className="roman-composer-action roman-send-message"
                    aria-label={sendLabel}
                    disabled={sendDisabled || !message.trim()}
                  >
                    <span className="roman-action-label" aria-hidden="true">
                      {sendLabel}
                    </span>
                    <span className="roman-action-icon" aria-hidden="true">
                      <svg
                        width="22"
                        height="22"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="m21 3-6.5 18-4-7.5L3 9.5 21 3Z" />
                        <path d="m10.5 13.5 5-5" />
                      </svg>
                    </span>
                  </button>
                ) : (
                  onStartVoice && (
                    <StartVoiceButton
                      onStart={onStartVoice}
                      disabled={disabled || sending || busy}
                    />
                  )
                )}
                {onUpload && !hasMessage && (
                  <UploadImageButton onUpload={onUpload} />
                )}
              </div>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
