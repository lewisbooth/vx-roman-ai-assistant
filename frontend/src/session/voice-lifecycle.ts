import { VOICE_IDLE_WARNING_MS, type VoiceCloseReason } from "../../../shared/voice";
import { SessionRequestError } from "./request-error";
import { isRecord } from "./response-decoders";
import { createVoiceConnection } from "./voice-connection";

type VoiceFailure = (message: string, reason: VoiceCloseReason) => void;

interface VoiceLifecycleOptions {
  heartbeat(id: string, signal: AbortSignal): Promise<unknown>;
  setIdleWarning(at: number | null): void;
  onFailure: VoiceFailure;
}

/** Owns this tab's voice transport, heartbeat and idle-warning freshness. */
export function createVoiceLifecycle({ heartbeat, setIdleWarning, onFailure }: VoiceLifecycleOptions) {
  let connection: ReturnType<typeof createVoiceConnection> | undefined;
  let activityVersion = 0;
  let heartbeatTimer: number | undefined;
  let heartbeatTimeout: number | undefined;
  let heartbeatController: AbortController | undefined;

  function noteActivity() {
    activityVersion++;
  }

  function idleWarningUpdate() {
    const version = activityVersion;
    return (remaining: unknown) => {
      if (version !== activityVersion) return;
      setIdleWarning(typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0
        ? performance.now() + remaining - VOICE_IDLE_WARNING_MS
        : null);
    };
  }

  function startHeartbeat(id: string, current: () => boolean) {
    function schedule(retry = false) {
      window.clearTimeout(heartbeatTimer);
      if (!current()) return;
      heartbeatTimer = window.setTimeout(() => {
        heartbeatTimer = undefined;
        if (!current()) return;

        const updateIdleWarning = idleWarningUpdate();
        const controller = new AbortController();
        heartbeatController = controller;
        // 20s interval + two 5s attempts + 1s retry stays within the 45s lease.
        const timeout = window.setTimeout(() => controller.abort(), 5_000);
        heartbeatTimeout = timeout;
        void heartbeat(id, controller.signal)
          .then((result) => {
            if (!current() || controller.signal.aborted) return;
            if (!isRecord(result) || result.ok !== true)
              throw new Error("Voice heartbeat failed.");
            updateIdleWarning(result.idleRemainingMs);
            schedule();
          })
          .catch((error: unknown) => {
            if (!current()) return;
            if (error instanceof SessionRequestError && error.status === 429) {
              onFailure(error.message, "policy");
              return;
            }
            if (!retry && error instanceof SessionRequestError &&
                (error.status === 0 || error.status >= 500)) {
              schedule(true);
              return;
            }
            onFailure("Voice lost its connection. Your microphone has stopped; start voice again to reconnect.", "transport_lost");
          })
          .finally(() => {
            window.clearTimeout(timeout);
            if (heartbeatController === controller) {
              heartbeatController = undefined;
              heartbeatTimeout = undefined;
            }
          });
      }, retry ? 1_000 : 20_000);
    }

    schedule();
  }

  return {
    open(onConnectionFailure: VoiceFailure) {
      connection = createVoiceConnection(onConnectionFailure);
      return connection;
    },
    hasConnection: () => Boolean(connection),
    setMicrophoneMuted(muted: boolean) {
      connection?.setMicrophoneMuted(muted);
    },
    noteActivity,
    idleWarningUpdate,
    startHeartbeat,
    close() {
      noteActivity();
      setIdleWarning(null);
      connection?.close();
      connection = undefined;
      window.clearTimeout(heartbeatTimer);
      window.clearTimeout(heartbeatTimeout);
      heartbeatTimer = undefined;
      heartbeatTimeout = undefined;
      heartbeatController?.abort();
      heartbeatController = undefined;
    },
  };
}
