import {
  Component,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
/* eslint-disable jsx-a11y/no-noninteractive-tabindex, jsx-a11y/no-noninteractive-element-interactions -- The named history region is focusable for native keyboard scrolling; its handlers only track scroll intent. */
import {
  MemoryRouter,
  useLocation,
  useNavigate,
  type NavigateFunction,
} from "react-router";
import { Composer } from "./chat/Composer";
import { AssistantHeader } from "./chat/AssistantHeader";
import { Timeline } from "./chat/Timeline";
import { Welcome } from "./chat/Welcome";
import { VoiceControls } from "./chat/VoiceControls";
import { ReplyActivity } from "./chat/ReplyActivity";
import { ProductStage } from "./chat/ProductStage";
import { CartStage } from "./chat/CartStage";
import { BrandedDialog } from "./chat/BrandedDialog";
import { CartAddedNotice } from "./chat/CartAddedNotice";
import { useCart } from "./chat/useCart";
import { useMessageQueue } from "./chat/useMessageQueue";
import { MessageQueue } from "./chat/MessageQueue";
import { animateTranscriptScroll, captureHistoryAnchor, restoreHistoryAnchor } from "./chat/history-scroll";
import { RomanViewContext } from "./chat/views";
import { activeProduct } from "../../shared/active-product";
import type { CatalogProduct } from "../../shared/catalog";
import {
  parseProductChoice,
  productChoiceText,
} from "../../shared/product-choice";
import type { StorefrontNavigation } from "./navigation/shared";
import type { ConversationClient } from "./session/types";
import { observeReplyRender } from "./reply-performance";
import { liveSnapshotMessages } from "./session/live-messages";
import { persistWelcomeState } from "./welcome-state";
import { brandLogoUrl } from "./brand-logo";
import { useVisualizations, committedMediaIntent } from "./visualizations/useVisualizations";
import { currentVisualizationProduct } from "./visualizations/entry";
import {
  CATALOGUE_RETRY_ANSWER,
  isQuestionAnswer,
  currentQuestion,
  type QuestionPart,
} from "../../shared/questions";

type AssistantProps = {
  logoUrl: string;
  navigation: StorefrontNavigation;
  session: ConversationClient;
  onReady: (welcome: boolean) => void;
  onError: (error: unknown) => void;
  onNavigate?: (navigate: NavigateFunction | undefined) => void;
};

function Assistant({
  logoUrl,
  navigation,
  session,
  onReady,
  onError,
  onNavigate,
}: AssistantProps) {
  const location = useLocation();
  const navigateView = useNavigate();
  useLayoutEffect(() => {
    onNavigate?.(navigateView);
    return () => onNavigate?.(undefined);
  }, [navigateView, onNavigate]);
  const view =
    location.pathname === "/cart"
      ? "cart"
      : location.pathname === "/gallery"
        ? "gallery"
        : "chat";
  const showView = useCallback(
    (next: "chat" | "cart" | "gallery") => {
      void navigateView(next === "chat" ? "/" : `/${next}`);
    },
    [navigateView],
  );
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const initialRestoring = useRef(state.restoring);
  const storefront = useSyncExternalStore(
    navigation.subscribe,
    navigation.getSnapshot,
  );
  const cart = useCart(navigation, session);
  const cartCount = !cart.error ? cart.cart?.itemCount : undefined;
  const viewport = useRef<HTMLDivElement>(null);
  const streamedReplyId = useRef<string>();
  const controlScroll = useRef<{ messageId: string; destination: number; cancel: () => void }>();
  const stopControlScroll = useCallback(() => {
    controlScroll.current?.cancel();
    controlScroll.current = undefined;
  }, []);
  useLayoutEffect(() => {
    const onVisibility = () => { if (document.hidden) stopControlScroll(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stopControlScroll();
    };
  }, [state.open, view, stopControlScroll]);
  const draftId = state.replyDraft?.text ? state.replyDraft.assistantId : undefined;
  useLayoutEffect(() => {
    if (draftId) streamedReplyId.current = draftId;
  }, [draftId]);
  const textReplyAnchor = useRef<{
    element: HTMLElement;
    messageId?: string;
    released: boolean;
    previewInset?: number;
  } | null>(null);
  const scrollPositions = useRef({ chat: 0, cart: 0, gallery: 0 });
  const following = useRef(true);
  const manualScroll = useRef<{
    top: number;
    width: number;
    height: number;
  }>();
  const scrollTouch = useRef<{ id: number; x: number; y: number }>();
  const [readingHistory, setReadingHistory] = useState(false);
  const historyAnchor = useRef<ReturnType<typeof captureHistoryAnchor> | null>(null);
  const messages = useMemo(
    () =>
      state.optimisticMessage
        ? [...(state.conversation?.messages ?? []), state.optimisticMessage]
        : state.conversation?.messages,
    [state.conversation?.messages, state.optimisticMessage],
  );
  // Voice lifecycle events and Roman's opening are still the welcome state.
  // An optimistic text/tile reply counts immediately, as does customer speech.
  const observedCustomerReply =
    state.conversation?.current?.hasCustomerReply ||
    committedMediaIntent(state.conversation) ||
    !!messages?.some(
      (message) =>
        message.role === "user" &&
        message.parts.some(
          (part) =>
            (part.type === "text" || part.type === "voice") && !!part.text.trim(),
        ),
    );
  // Once a customer begins, keep the conversation surface light through
  // pending sends, errors and history pagination. Only clearing chat resets it.
  const [customerTurnStarted, setCustomerTurnStarted] = useState(false);
  const hasCustomerReply = customerTurnStarted || observedCustomerReply;
  const welcomeTheme = view === "chat" && !hasCustomerReply;
  const conversationId = state.conversation?.id;
  const previousConversationId = useRef(conversationId);
  useLayoutEffect(() => {
    const cleared = previousConversationId.current && !conversationId;
    previousConversationId.current = conversationId;
    if (observedCustomerReply) setCustomerTurnStarted(true);
    else if (cleared) setCustomerTurnStarted(false);
  }, [observedCustomerReply, conversationId]);
  const selectedProduct = activeProduct(state.conversation);
  const displayedWidgets = useRef<{
    conversationId?: string;
    ids: Set<string>;
  }>({ ids: new Set() });
  useEffect(() => {
    const conversationId = state.conversation?.id;
    const ids = new Set(
      liveSnapshotMessages(state.conversation).flatMap((message) =>
        message.parts.flatMap((part) =>
          part.type === "products" ||
          (part.type === "question" && part.measurement)
            ? [part.invocationId]
            : [],
        ),
      ),
    );
    const previous = displayedWidgets.current;
    displayedWidgets.current = { conversationId, ids: previous.conversationId === conversationId ? new Set([...previous.ids, ...ids]) : ids };
    // A new visual result must be visible even when voice continues from Cart
    // or Gallery. Restoring old widgets or changing tabs never steals focus.
    if (
      conversationId &&
      previous.conversationId === conversationId &&
      [...ids].some((id) => !previous.ids.has(id))
    )
      showView("chat");
  }, [state.conversation, showView]);
  const [ending, setEnding] = useState(false);
  const [confirmingEnd, setConfirmingEnd] = useState(false);
  const [microphoneDenied, setMicrophoneDenied] = useState(false);
  const endingRef = useRef(false);
  const [endError, setEndError] = useState<string | null>(null);
  const [chatVersion, setChatVersion] = useState(0);
  const [answering, setAnswering] = useState(false);
  const answeringRef = useRef(false);
  const [startError, setStartError] = useState<string | null>(null);
  const startingTopic = useRef(false);
  const voice = state.voice;
  const [voiceIdleWarning, setVoiceIdleWarning] = useState(false);
  useEffect(() => {
    const warningAt = state.voiceIdleWarningAt;
    if (
      voice.status !== "active" ||
      state.conversation?.busy ||
      typeof warningAt !== "number" ||
      !Number.isFinite(warningAt)
    ) {
      setVoiceIdleWarning(false);
      return;
    }
    const untilWarning = warningAt - performance.now();
    if (untilWarning <= 0) {
      setVoiceIdleWarning(true);
      return;
    }
    setVoiceIdleWarning(false);
    const timer = window.setTimeout(
      () => setVoiceIdleWarning(true),
      untilWarning,
    );
    return () => window.clearTimeout(timer);
  }, [state.voiceIdleWarningAt, state.conversation?.busy, voice.status]);
  const localVoice =
    voice.status === "starting" ||
    voice.status === "active" ||
    voice.status === "stopping" ||
    (voice.status === "error" && voice.muted);
  const waitingForVoice =
    !localVoice &&
    (state.conversation?.voice?.status === "starting" ||
      state.conversation?.voice?.status === "active");
  const voiceMode = localVoice || waitingForVoice;
  const suspended = state.availability === "suspended";
  const messageQueue = useMessageQueue(
    session,
    ending || answering || suspended,
  );
  const textBusy = ending || answering || messageQueue.busy;
  const chatError = state.error || startError || (!confirmingEnd ? endError : null);
  const currentError =
    chatError ||
    (voice.errorCode !== "microphone_denied" ? voice.error : null);
  // A failed queued message owns its error and retry action.
  const composerError = messageQueue.messages.some(
    (item) => item.status === "failed" && item.error === currentError,
  )
    ? null
    : currentError;
  const activeQuestion =
    state.conversation?.status === "active" && !state.optimisticMessage
      ? currentQuestion(state.conversation, storefront.url)
      : undefined;
  const questionDisabled =
    (suspended && voice.status !== "active") ||
    ending ||
    answering ||
    ((!suspended || voice.status !== "active") && messageQueue.messages.length > 0) ||
    (!!activeQuestion?.measurement && storefront.pending) ||
    state.pending ||
    !!state.conversation?.busy ||
    waitingForVoice ||
    (voice.status === "error" && voice.muted) ||
    voice.status === "starting" ||
    voice.status === "stopping";

  async function sendMessage(text: string, requestId?: string) {
    if (session.getSnapshot().availability === "suspended")
      throw new Error("Roman is currently unavailable");
    if (endingRef.current || state.restoring)
      throw new Error("Wait until your conversation is ready.");
    setStartError(null);
    showView("chat");
    following.current = true;
    messageQueue.enqueue(text, undefined, requestId);
    setCustomerTurnStarted(true);
  }

  async function startVoice() {
    setStartError(null);
    try {
      await session.startVoice();
    } catch (error) {
      // Only an explicit Start voice attempt opens this explanation;
      // background recovery errors remain visible in the bar.
      const failedVoice = session.getSnapshot().voice;
      if (failedVoice.errorCode === "microphone_denied")
        setMicrophoneDenied(true);
      else if (!failedVoice.error)
        setStartError(
          error instanceof Error
            ? error.message
            : "Voice could not start. Please try again.",
        );
    }
  }

  async function startTopic(text: string) {
    if (
      suspended ||
      startingTopic.current ||
      endingRef.current ||
      state.restoring
    )
      return;
    startingTopic.current = true;
    try {
      await sendMessage(text);
    } catch (error) {
      setStartError(
        error instanceof Error
          ? error.message
          : "Your message could not be sent. Please retry.",
      );
    } finally {
      startingTopic.current = false;
    }
  }

  async function answerQuestion(part: QuestionPart, answer: string) {
    const current = session.getSnapshot();
    if (current.availability === "suspended" && current.voice.status !== "active")
      throw new Error("Roman is currently unavailable");
    const page = navigation.getSnapshot();
    const question = currentQuestion(
      current.conversation,
      page.url,
    );
    if (
      answeringRef.current ||
      (current.availability !== "suspended" && messageQueue.hasMessages()) ||
      endingRef.current ||
      current.pending ||
      current.restoring ||
      current.conversation?.busy
    )
      throw new Error("Wait for Roman's current reply.");
    if (
      current.conversation?.status !== "active" ||
      question?.invocationId !== part.invocationId ||
      !isQuestionAnswer(question, answer) ||
      (question.measurement && page.pending)
    )
      throw new Error(
        "This question is no longer waiting for an answer. Continue with the latest message.",
      );
    const catalogueRetry =
      answer === CATALOGUE_RETRY_ANSWER ? current.conversation.current?.catalogueRetry : undefined;
    if (catalogueRetry && (!current.open || Date.now() < catalogueRetry.at))
      throw new Error("Product search is still busy.");
    answeringRef.current = true;
    setAnswering(true);
    try {
      following.current = true;
      if (current.voice.status === "active") {
        await session.sendVoiceAnswer(part.invocationId, answer);
      } else if (localVoice || waitingForVoice) {
        throw new Error(
          "Wait until voice is connected here before choosing an answer.",
        );
      } else {
        await session.sendMessage(answer, undefined, catalogueRetry ? part.invocationId : undefined);
      }
    } finally {
      answeringRef.current = false;
      setAnswering(false);
    }
  }

  async function endChat() {
    if (endingRef.current) return;
    endingRef.current = true;
    setEnding(true);
    setEndError(null);
    try {
      await session.end();
      setConfirmingEnd(false);
      messageQueue.clear();
      setCustomerTurnStarted(false);
      scrollPositions.current.chat = 0;
      showView("chat");
      setStartError(null);
      following.current = true;
      if (viewport.current) viewport.current.scrollTop = 0;
      setChatVersion((value) => value + 1);
    } catch (error) {
      setEndError(
        error instanceof Error
          ? error.message
          : "Your chat could not be ended. Please retry.",
      );
    } finally {
      endingRef.current = false;
      setEnding(false);
    }
  }

  useLayoutEffect(() => {
    if (!chatVersion) return;
    viewport.current?.closest(".roman-content")
      ?.querySelector<HTMLElement>('.roman-view-nav a[href="/"]')
      ?.focus({ preventScroll: true });
  }, [chatVersion]);

  async function chooseProduct(carouselId: string, product: CatalogProduct) {
    const current = session.getSnapshot();
    if (current.availability === "suspended")
      throw new Error("Roman is currently unavailable");
    if (
      endingRef.current ||
      current.restoring ||
      microphoneDenied ||
      current.conversation?.status !== "active"
    )
      throw new Error("Wait until your conversation is ready.");
    const url = new URL(product.url, window.location.origin);
    if (url.origin !== window.location.origin || url.username || url.password)
      throw new Error("Choose a product from this storefront.");
    const choice = parseProductChoice({
      carouselId,
      productId: product.id,
      title: product.title,
      productPath: url.pathname,
    });
    setStartError(null);
    showView("chat");
    following.current = true;
    messageQueue.enqueue(productChoiceText(choice), choice);
    setCustomerTurnStarted(true);
  }

  useLayoutEffect(() => {
    if (state.restoring) return;
    if (initialRestoring.current && (state.error || !conversationId)) {
      onError(new Error(state.error ?? "Roman could not restore this conversation. Retry."));
      return;
    }
    initialRestoring.current = false;
    persistWelcomeState(!hasCustomerReply, conversationId);
    onReady(welcomeTheme);
  }, [onReady, onError, state.restoring, state.error, welcomeTheme, hasCustomerReply, conversationId]);

  const followTranscript = useCallback((viewportResized = false) => {
    const scroll = viewport.current;
    if (view === "chat" && hasCustomerReply && following.current && scroll) {
      manualScroll.current = undefined;
      const previousAnchor = textReplyAnchor.current;
      let anchor = previousAnchor?.element ?? null;
      if (
        voiceMode ||
        !anchor?.isConnected ||
        !anchor.closest(".roman-message-assistant[data-current-turn]")
      )
        anchor = null;
      if (!voiceMode && !anchor && previousAnchor?.previewInset !== undefined) {
        // A short or reduced-motion final reply can settle in its first render.
        const row = [...scroll.querySelectorAll<HTMLElement>(".roman-message-assistant[data-current-turn]")]
          .find(message => message.dataset.historyId === previousAnchor.messageId);
        anchor = row?.querySelector<HTMLElement>(".roman-reply-layout") ?? null;
      }
      if (!voiceMode && !anchor)
        anchor =
          scroll
            .querySelector(
              ".roman-message-assistant[data-current-turn] :is([data-reply-draft], .roman-reply-reservation)",
            )
            ?.closest<HTMLElement>(".roman-reply-layout") ?? null;
      if (
        anchor &&
        [
          ...scroll.querySelectorAll(
            ".roman-message-assistant[data-current-turn] .roman-voice-caption",
          ),
        ].some(
          (caption) =>
            !!(
              anchor!.compareDocumentPosition(caption) &
              Node.DOCUMENT_POSITION_FOLLOWING
            ),
        )
      )
        anchor = null;
      // Keep the start readable during reveal. Once the current controls are
      // usable, hand off to them without taking focus or moving a history reader.
      const messageId = anchor?.closest<HTMLElement>("[data-history-id]")?.dataset.historyId;
      textReplyAnchor.current = anchor
        ? previousAnchor?.element === anchor
          ? previousAnchor
          : {
              element: anchor,
              messageId,
              released: false,
              previewInset: previousAnchor?.messageId === messageId ? previousAnchor?.previewInset : undefined,
            }
        : null;
      const panel = scroll.querySelector<HTMLElement>(
        ".roman-message[data-current-turn][data-active-question] .roman-question",
      );
      const control = panel?.querySelector<HTMLElement>(
        "input:not(:disabled), button:not(:disabled)",
      );
      if (
        anchor && control && panel?.getAttribute("aria-busy") !== "true" &&
        !scroll.querySelector(
          ".roman-message-assistant[data-current-turn][aria-busy=true], " +
          ".roman-message-assistant[data-current-turn] .roman-reply-reservation",
        )
      ) {
        const viewportBounds = scroll.getBoundingClientRect();
        const panelBounds = panel!.getBoundingClientRect();
        const availableHeight = scroll.clientHeight - 32;
        // An oversized panel cannot fit: expose its first usable input/action,
        // leaving the rest reachable through the same transcript scroll area.
        const target = panelBounds.height <= availableHeight
          ? panelBounds
          : control.getBoundingClientRect();
        if (target.height > 0) {
          const reply = textReplyAnchor.current!;
          reply.released = true;
          const top = viewportBounds.top + 16;
          const bottom = viewportBounds.bottom - 16;
          const delta = target.height > availableHeight || target.top < top
            ? target.top - top
            : Math.max(0, target.bottom - bottom);
          const destination = Math.max(0, Math.min(
            scroll.scrollHeight - scroll.clientHeight,
            scroll.scrollTop + delta,
          ));
          // Resizing reflows the entire transcript. Keep the active controls in
          // view on that paint; animate only the handoff during a normal reply.
          if (!viewportResized && messageId && streamedReplyId.current === messageId &&
              !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
            const current = controlScroll.current;
            if (current?.messageId === messageId && Math.abs(current.destination - destination) <= 1) return;
            stopControlScroll();
            if (state.open !== false && !document.hidden && Math.abs(destination - scroll.scrollTop) > 1) {
              const cancel = animateTranscriptScroll(scroll, destination, () => { controlScroll.current = undefined; });
              controlScroll.current = { messageId, destination, cancel };
            }
          } else {
            stopControlScroll();
            scroll.scrollTop = destination;
          }
          return;
        }
      }
      stopControlScroll();
      const bounds = !textReplyAnchor.current?.released
        ? anchor?.getBoundingClientRect()
        : undefined;
      scroll.scrollTop = bounds?.height
        ? Math.min(
            Math.max(0, scroll.scrollHeight - scroll.clientHeight),
            Math.max(
              0,
              scroll.scrollTop +
                bounds.top -
                scroll.getBoundingClientRect().top -
                (textReplyAnchor.current?.previewInset ?? 16),
            ),
          )
        : scroll.scrollHeight;
      if (anchor?.hasAttribute("data-reply-draft") && textReplyAnchor.current) {
        // Preserve the line's actual position at commit, including short chats
        // where the viewport couldn't scroll it all the way to the top.
        textReplyAnchor.current.previewInset = anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      }
    }
  }, [hasCustomerReply, state.open, stopControlScroll, view, voiceMode]);

  const observeReply = useCallback((scroll: HTMLElement | null) => {
    if (scroll && view === "chat" && state.open !== false && !voiceMode && !document.hidden)
      observeReplyRender(scroll, session.getSnapshot());
  }, [session, state.open, view, voiceMode]);

  const followConversation = useCallback((viewportResized = false) => {
    followTranscript(viewportResized);
    observeReply(viewport.current);
  }, [followTranscript, observeReply]);

  function markManualScroll(
    scroll: HTMLDivElement,
    releaseTextAnchor = false,
  ) {
    if (view === "chat" && controlScroll.current) {
      // Stop the transcript's automatic handoff before the user's wheel,
      // touch, key or pointer interaction takes ownership of this position.
      stopControlScroll();
      following.current = false;
      setReadingHistory(true);
    }
    manualScroll.current = {
      top: scroll.scrollTop,
      width: scroll.clientWidth,
      height: scroll.clientHeight,
    };
    // Passive input can arrive after compositor scrolling. Release on explicit
    // vertical intent; a later scroll-position comparison is not reliable here.
    if (releaseTextAnchor && textReplyAnchor.current)
      textReplyAnchor.current.released = true;
  }

  function loadEarlierMessages(scroll: HTMLDivElement) {
    if (view !== "chat" || scroll.scrollTop > 160 || !state.historyBefore || state.loadingHistory || state.restoring) return;
    historyAnchor.current = captureHistoryAnchor(scroll);
    following.current = false;
    setReadingHistory(true);
    void session.loadOlderHistory();
  }

  useLayoutEffect(() => {
    if (!viewport.current || !historyAnchor.current) return;
    restoreHistoryAnchor(viewport.current, historyAnchor.current);
    scrollPositions.current.chat = viewport.current.scrollTop;
    historyAnchor.current = null;
  }, [state.historyVersion]);

  useLayoutEffect(() => {
    const scroll = viewport.current;
    if (scroll) scroll.scrollTop = scrollPositions.current[view];
  }, [view]);

  useLayoutEffect(() => {
    if (!viewport.current || !window.ResizeObserver) return;
    const observer = new ResizeObserver((entries) => {
      followConversation(entries.some(entry => entry.target === viewport.current));
    });
    observer.observe(viewport.current);
    const history = viewport.current.querySelector(".roman-chat-history");
    if (history) observer.observe(history);
    return () => observer.disconnect();
  }, [followConversation]);

  useLayoutEffect(followConversation, [
    messages,
    view,
    followConversation,
    questionDisabled,
    activeQuestion?.invocationId,
  ]);

  const visualization = useVisualizations({
    session, conversation: state.conversation, galleryEnabled: state.galleryEnabled, view,
    onCustomerIntent: () => { setCustomerTurnStarted(true); following.current = true; },
    sendMessage, showChat: () => showView("chat"),
  });

  const visualizationLaunch = useRef<string>();
  // Availability/restoration may finish after the route arrives. The transient
  // launch ID is consumed once; ordinary render commits do not reopen a modal.
  useEffect(() => {
    const launch = location.state as { visualizeProduct?: unknown; requestId?: unknown } | null;
    if (!launch || typeof launch.requestId !== "string" || typeof launch.visualizeProduct !== "string" ||
        visualizationLaunch.current === launch.requestId || state.restoring || suspended || !visualization.enabled) return;
    visualizationLaunch.current = launch.requestId;
    const product = currentVisualizationProduct(launch.visualizeProduct);
    if (!product) return;
    visualization.openUpload(undefined, product);
    if (selectedProduct?.path !== product.path)
      void startTopic(`Please select the ${product.title} I'm currently viewing for photo setup only. Do not create a preview yet; I'll submit the upload form when ready.`);
  });

  return (
    <RomanViewContext.Provider value={showView}>
      <div
        className="roman-content roman-chat"
        data-welcome-theme={
          (!state.restoring && welcomeTheme) || undefined
        }
      >
        <div className="roman-edge-fill roman-edge-fill-top" aria-hidden="true" />
        <div className="roman-edge-fill roman-edge-fill-bottom" aria-hidden="true" />
        <AssistantHeader
          logoUrl={logoUrl}
          welcomeTheme={welcomeTheme}
          cartCount={cartCount}
          cartNotice={
            <CartAddedNotice
              conversation={state.conversation}
              restoring={state.restoring}
              blocked={
                confirmingEnd ||
                ending ||
                suspended ||
                microphoneDenied
              }
            />
          }
          hasConversation={state.conversation?.status === "active"}
          endDisabled={
            ending ||
            (!suspended && (answering || state.pending || state.restoring))
          }
          ending={ending}
          onEnd={() => {
            setEndError(null);
            setConfirmingEnd(true);
          }}
        />
        <div className="roman-conversation">
          <div className="roman-workspace" data-view={view}>
            {selectedProduct && (
              <ProductStage
                key={selectedProduct.path}
                session={session}
                navigation={navigation}
                selectedPath={selectedProduct.path}
                selectedTitle={selectedProduct.title}
                previews={visualization.productPreviews}
                hidden={view !== "chat"}
                onMessage={sendMessage}
                disabled={suspended || ending || state.restoring}
              />
            )}
            <div className="roman-dialogue">
              <div
                ref={viewport}
                className="roman-chat-scroll"
                tabIndex={0}
                role="region"
                aria-label={
                  view === "chat" ? "Conversation history" : `Roman ${view}`
                }
                onWheel={(event) => {
                  if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
                    markManualScroll(event.currentTarget, true);
                    if (event.deltaY < 0) loadEarlierMessages(event.currentTarget);
                  }
                }}
                onTouchStart={(event) => {
                  const touch = event.touches.length === 1 && event.touches[0];
                  scrollTouch.current = touch
                    ? { id: touch.identifier, x: touch.clientX, y: touch.clientY }
                    : undefined;
                  manualScroll.current = undefined;
                }}
                onTouchMove={(event) => {
                  const start = scrollTouch.current;
                  const touch = event.touches.length === 1 && event.touches[0];
                  if (!start || !touch || touch.identifier !== start.id) return;
                  const x = Math.abs(touch.clientX - start.x);
                  const y = Math.abs(touch.clientY - start.y);
                  if (y >= 8 && y > x) {
                    markManualScroll(event.currentTarget, true);
                    if (touch.clientY > start.y) loadEarlierMessages(event.currentTarget);
                  }
                }}
                onTouchEnd={() => {
                  scrollTouch.current = undefined;
                  manualScroll.current = undefined;
                }}
                onTouchCancel={() => {
                  scrollTouch.current = undefined;
                  manualScroll.current = undefined;
                }}
                onPointerDown={(event) => {
                  if (view === "chat" && (event.target === event.currentTarget ||
                      !!controlScroll.current))
                    markManualScroll(event.currentTarget);
                }}
                onKeyDown={(event) => {
                  const target = event.target;
                  const duringHandoff = !!controlScroll.current &&
                    target instanceof HTMLElement && !target.closest("input, textarea, select, [contenteditable]") &&
                    !(event.key === " " && target.closest("button, [role=button]"));
                  if (
                    view === "chat" &&
                    !event.defaultPrevented && (target === event.currentTarget || duringHandoff) &&
                    [
                      "ArrowUp",
                      "ArrowDown",
                      "PageUp",
                      "PageDown",
                      "Home",
                      "End",
                      " ",
                    ].includes(event.key)
                  )
                    markManualScroll(event.currentTarget, true);
                }}
                onBlur={(event) => {
                  // A key at the scroll boundary may never produce a scroll event.
                  if (event.target === event.currentTarget)
                    manualScroll.current = undefined;
                }}
                onScroll={(event) => {
                  const scroll = event.currentTarget;
                  if (event.target !== scroll) return;
                  const intent = manualScroll.current;
                  manualScroll.current = undefined;
                  // A resize can move the transcript after an input that did not scroll.
                  // The compositor may move it before the input handler runs.
                  const movedManually =
                    intent &&
                    scroll.clientWidth === intent.width &&
                    scroll.clientHeight === intent.height &&
                    (scroll.scrollTop !== intent.top ||
                      scroll.scrollTop !== scrollPositions.current[view]);
                  if (movedManually && textReplyAnchor.current)
                    textReplyAnchor.current.released = true;
                  if (
                    movedManually &&
                    window.matchMedia?.("(max-width: 1023px)").matches
                  ) {
                    const active = (scroll.getRootNode() as Document | ShadowRoot)
                      .activeElement;
                    if (
                      active instanceof HTMLTextAreaElement &&
                      active.matches("[data-roman-composer]")
                    )
                      active.blur();
                  }
                  scrollPositions.current[view] = scroll.scrollTop;
                  if (view !== "chat") return;
                  observeReply(scroll);
                  const atBottom =
                    scroll.scrollHeight -
                      scroll.scrollTop -
                      scroll.clientHeight <
                    48;
                  if (atBottom) following.current = true;
                  else if (movedManually) following.current = false;
                  setReadingHistory(!following.current);
                  if (movedManually || !following.current) loadEarlierMessages(scroll);
                }}
              >
                {view !== "chat" && (
                  <div className="roman-secondary-view">
                    {view === "cart" && <CartStage {...cart} />}
                    {view === "gallery" && visualization.galleryView}
                  </div>
                )}
                <div className="roman-chat-history" hidden={view !== "chat"}>
                  {(state.loadingHistory || state.historyError) && (
                    <p className="roman-history-status" role="status">
                      {state.loadingHistory ? "Loading earlier messages…" : "Earlier messages could not load. Scroll up to retry."}
                    </p>
                  )}
                  {state.restoring ? (
                    <p className="roman-chat-restoring" role="status">
                      Restoring your conversation…
                    </p>
                  ) : hasCustomerReply || messageQueue.messages.length > 0 ? (
                    <Timeline
                      messages={messages ?? []}
                      replyDraft={view === "chat" && !ending ? state.replyDraft : undefined}
                      session={session}
                      navigation={navigation}
                      onContentChange={followConversation}
                      activeQuestionId={activeQuestion?.invocationId}
                      measurementRange={state.conversation?.current?.measurementRange}
                      catalogueRetry={state.open && view === "chat" && !confirmingEnd
                        ? state.conversation?.current?.catalogueRetry : undefined}
                      productsDisabled={
                        suspended ||
                        ending ||
                        microphoneDenied ||
                        state.conversation?.status !== "active"
                      }
                      questionDisabled={questionDisabled}
                      voice={localVoice || waitingForVoice}
                      onAnswer={answerQuestion}
                      onNavigate={showView}
                      onChooseProduct={chooseProduct}
                      renderMedia={visualization.renderMedia}
                    />
                  ) : (
                    <Welcome
                      logoUrl={brandLogoUrl(logoUrl, true)}
                      busy={suspended || ending || state.restoring}
                      onStart={(text) => void startTopic(text)}
                      onVisualize={visualization.enabled ? () => {
                        void startTopic("I'd like to visualize blinds in my room.");
                      } : undefined}
                    />
                  )}
                  {visualization.localCards}
                </div>
                {(hasCustomerReply || visualization.analyzingRoom || view !== "chat") && (
                  <ReplyActivity
                    state={state}
                    ending={ending}
                    analyzingRoom={visualization.analyzingRoom}
                    onContentChange={followConversation}
                  />
                )}
              </div>
              {view === "chat" && readingHistory && hasCustomerReply && (
                <button
                  className="roman-return-current"
                  type="button"
                  onClick={() => {
                    following.current = true;
                    setReadingHistory(false);
                    followConversation();
                  }}
                >
                  Back to the conversation <span aria-hidden="true">↓</span>
                </button>
              )}
              {voiceIdleWarning && (
                <p className="roman-voice-idle-warning" role="alert">
                  Voice will end soon due to inactivity. Speak or reply to keep
                  it open.
                </p>
              )}
              <Composer
                key={chatVersion}
                busy={textBusy}
                disabled={ending || state.restoring || (suspended && (state.pending || !!state.conversation?.busy))}
                unavailable={suspended}
                onRetryAvailability={() => session.retryAvailability()}
                queuedMessages={
                  <MessageQueue
                    messages={messageQueue.messages}
                    onRemove={messageQueue.remove}
                    onRetry={messageQueue.retry}
                    disabled={suspended}
                  />
                }
                voiceControls={
                  voiceMode ? (
                    <VoiceControls
                      session={session}
                      voice={voice}
                      waiting={waitingForVoice}
                    />
                  ) : undefined
                }
                error={composerError}
                onClearError={
                  chatError
                    ? () => {
                        setEndError(null);
                        setStartError(null);
                        session.clearError();
                      }
                    : undefined
                }
                onSend={sendMessage}
                onStartVoice={
                  !localVoice && !waitingForVoice ? startVoice : undefined
                }
                onUpload={visualization.enabled ? () => visualization.openUpload() : undefined}
              />
            </div>
          </div>
        </div>
        {confirmingEnd && (
          <BrandedDialog
            title="End this chat?"
            description="Your conversation will be cleared. Your cart, saved uploads and visualizations will remain."
            pending={ending}
            error={endError}
            onClose={() => setConfirmingEnd(false)}
            returnFocus=".roman-menu-toggle:not(:disabled), .roman-end-chat"
          >
            <button
              type="button"
              className="roman-dialog-secondary"
              disabled={ending}
              onClick={() => setConfirmingEnd(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="roman-dialog-primary"
              data-roman-confirm-end
              disabled={ending}
              onClick={() => void endChat()}
            >
              {ending ? "Ending…" : "End chat"}
            </button>
          </BrandedDialog>
        )}
        {microphoneDenied && (
          <BrandedDialog
            title="Microphone access is off"
            description="Allow microphone access in your browser’s site settings, then choose Start voice again. You can keep chatting by text."
            onClose={() => setMicrophoneDenied(false)}
            returnFocus="[data-roman-start-voice]"
          >
            <button
              type="button"
              className="roman-dialog-primary"
              onClick={() => setMicrophoneDenied(false)}
            >
              Got it
            </button>
          </BrandedDialog>
        )}
        {visualization.dialogs}
      </div>
    </RomanViewContext.Provider>
  );
}

class AssistantErrorBoundary extends Component<
  Pick<AssistantProps, "onError"> & { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    this.props.onError(error);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function AssistantApp(props: AssistantProps) {
  return (
    <AssistantErrorBoundary onError={props.onError}>
      <MemoryRouter initialEntries={["/"]}>
        <Assistant {...props} />
      </MemoryRouter>
    </AssistantErrorBoundary>
  );
}
