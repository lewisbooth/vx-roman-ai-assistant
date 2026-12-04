import { parseCheckoutResult, type CheckoutResult } from "../../shared/checkout";
import type { BrowserToolOutcome } from "./browser-tools.server";
import { photoDto, photoAnalysisFacts } from "../visualizations/photo-metadata.server";
import { customerContentCutoff, customerContentExpiresAt, unexpiredMedia, unexpiredPreview } from "../retention/cutoff.server";
import {
  parseGuideLibraryCall,
  parseGuideLibraryResult,
  type GuideLibraryResult,
} from "../../shared/guide-library";
import {
  parseStoreSupportResult,
  type StoreSupportResult,
} from "../../shared/store-support";
import {
  parseLibrarySourceReceipt,
  readBoundLibrarySource,
  type BoundLibrarySource,
  type LibrarySourceReceipt,
} from "../guides/library.server";
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  type Conversation,
  type ConversationMessage as StoredMessage,
  type ToolInvocation as StoredTool,
  type VoiceTranscript,
  Prisma,
} from "@prisma/client";
import type {
  ConversationBootstrap,
  ConversationCurrentState,
  ConversationTurnFinished,
  ConversationSnapshot,
  ConversationTurnAccepted,
  SendMessageInput,
  ConversationPart,
  BrowserToolInvocation,
  BrowserToolName,
  JourneyInput,
  ToolClaim,
} from "../../shared/conversation";
import { CONVERSATION_HISTORY_PAGE_SIZE, MAX_MESSAGE_LENGTH, MAX_PRODUCT_CARDS, requiresDurableReceipt } from "../../shared/conversation";
import {
  MAX_CATALOG_CANDIDATES,
  isCatalogQueryError,
  isCatalogRetryAfterSeconds,
  parseCatalogQueryOutcomes,
  assertCatalogQueryProvenance,
  type CatalogQueryError,
  type CatalogQueryOutcome,
} from "../../shared/catalog";
import { activeProduct } from "../../shared/active-product";
import {
  CATALOGUE_RETRY_ANSWER,
  CATALOGUE_RETRY_NOTICE,
  isQuestionAnswer,
  MAX_QUESTION_ANSWER_LENGTH,
  latestQuestion,
  parseQuestionPart,
  parseQuestionSelection,
  type QuestionSelection,
  type MeasurementQuestion,
  type VoiceSelectionInput,
} from "../../shared/questions";
import {
  parseProductChoice,
  productChoiceText,
  validProductIds,
  type ProductChoice,
} from "../../shared/product-choice";
import { productPagePath } from "../../shared/product-path";
import { isCatalogTool, parseCatalogCall } from "../../shared/catalog-tools";
import {
  parseViewCall,
  parseViewResult,
  type ViewResult,
} from "../../shared/assistant-view";
import {
  parseNavigationResult,
  parseNavigationPart,
  type NavigationResult,
} from "../../shared/navigation-tool";
import {
  isCartTool,
  isCartMutation,
  parseCartCall,
  parseCartResult,
  interruptedCartResult,
  type CartToolResult,
} from "../../shared/cart-tools";
import {
  isProductConfigurationTool,
  parseProductConfigurationCall,
  parseProductConfigurationResult,
  type ConfigureProductResult,
  type ProductConfigurationResult,
} from "../../shared/product-configuration";
import {
  parseApplyMeasurementsCall,
  parseApplyMeasurementsCommand,
  parseApplyMeasurementsResult,
  type ApplyMeasurementsResult,
} from "../../shared/measurements";
import { readDraft, writeDraft } from "../measurements/service.server";
import { storefrontPageObservation } from "../../shared/journey";
import {
  MAX_GALLERY_PHOTOS,
  isCustomerMediaIntent,
  parsePhotoPresentation,
  type PhotoPresentation,
} from "../../shared/visualizations";
import { visualizationsEnabled } from "../visualizations/config.server";
import { parseVoiceTurnPart, type VoiceTurnPart } from "../../shared/voice";
import {
  parseProductGuidesCall,
  parseProductGuidesResult,
  type ProductGuidesResult,
} from "../../shared/product-guides";
import {
  closeConversationVoiceSessions,
  expireVoiceSessions,
  expiredVoiceSessionWhere,
  recoverVoiceSessions,
} from "../voice/repository.server";
import prisma from "../db.server";
import { hasStorefrontAccess, installationEnabled, installationScope, OFFLINE_SESSION_ID_PREFIX } from "../storefront-installation.server";
import { admitAdvisorTurn, admitRomanSession, assertTurnQuota, type AdvisorSpendContext } from "../quota/repository.server";
import { getTextSpendSnapshot } from "../quota/text-spend.server";
import { lockSqlResource } from "../sql-lock.server";
import { withConversationWrite } from "./transaction.server";
import {
  latestProductPage,
  scanProductVisit,
} from "../guides/product-page.server";
import { GUIDE_SESSION_TTL_MS } from "../guides/session.server";
import { ConversationError, ServiceUnavailableError, StaleMeasurementGuideError } from "./errors.server";
import { readCurrentEvidence, readPageObservationRows } from "./current-evidence.server";
import { PRIMARY_TEXT_MODEL } from "./availability.server";
import { MAX_TURN_TOOL_CALLS } from "./limits.server";
import type { ModelMessage } from "./history.server";
import { recallConversationHistory } from "./memory-history.server";
import {
  applyMemoryUpdate, boundedHistory, MAX_RECENT_HISTORY_TURNS, memoryMessage, parseMemo, parseCheckpoint,
  parseMemoryUpdate, type MemoryUpdate, type ModelMemory, type ContextCheckpoint,
} from "./memory.server";
import {
  validateProductPresentation,
  type ProductPresentation,
  type QuestionPresentation,
  type CachedGuideSource,
  type WindowPresentation,
} from "./presentation.server";
import { storedBrowserCall, toolSnapshot } from "./browser-tool-record.server";
import {
  conversationEntries,
  conversationTimeline,
  isPageObservation,
  projectPublicEntry,
  projectSnapshot,
  readPhotoPickerOwners,
  readStoredParts,
  storedUuidPattern,
  type StoredConversation,
} from "./transcript.server";

const credentialLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const endedCredentialGraceMs = 15 * 60 * 1000;
// Bound pool admission independently of database transaction execution.
const conversationPoolWaitMs = 10_000;
const shopperChatStartsPerHour = 12;
const shopChatStartsPerHour = 1_200;
const maxJourneyEventsPerChat = 512;
const shopperJourneyEventsPerMinute = 60;
const shopJourneyEventsPerMinute = 4_000;

type StoredActionResult =
  CartToolResult | ApplyMeasurementsResult | ProductConfigurationResult;

function storedActionResult(
  tool: StoredTool,
  input: unknown,
): StoredActionResult {
  if (isCartTool(tool.name)) {
    const result = parseCartResult(tool.name, input);
    if (
      tool.name === "add_to_cart" &&
      "addedProduct" in result &&
      result.addedProduct &&
      result.addedProduct.productPath !==
        parseCartCall(tool.name, JSON.parse(tool.argumentsJson)).arguments
          .productPath
    )
      throw new ConversationError(
        400,
        "The added product does not match the requested product page.",
      );
    if (
      tool.name === "add_sample_to_cart" &&
      "addedSample" in result &&
      result.addedSample &&
      result.addedSample.productPath !==
        parseCartCall(tool.name, JSON.parse(tool.argumentsJson)).arguments
          .productPath
    )
      throw new ConversationError(
        400,
        "The added sample does not match the requested product page.",
      );
    return result;
  }
  if (tool.name === "apply_measurements") {
    const result = parseApplyMeasurementsResult(input);
    const command = parseApplyMeasurementsCommand(
      JSON.parse(tool.argumentsJson),
    );
    if (
      result.productPath !== command.productPath ||
      result.draftUpdatedAt !== command.draft.updatedAt
    )
      throw new ConversationError(
        400,
        "The applied measurements do not match the reviewed draft.",
      );
    return result;
  }
  if (isProductConfigurationTool(tool.name)) {
    const result = parseProductConfigurationResult(tool.name, input);
    const call = parseProductConfigurationCall(
      tool.name,
      JSON.parse(tool.argumentsJson),
    );
    if (result.productPath !== call.arguments.productPath)
      throw new ConversationError(
        400,
        "The product configuration result does not match the requested product page.",
      );
    return result;
  }
  throw new ConversationError(400, "This tool cannot return an action result.");
}

function interruptedActionResult(
  tool: StoredTool,
  claimed: boolean,
): StoredActionResult | undefined {
  if (isCartMutation(tool.name)) return interruptedCartResult(claimed);
  if (tool.name === "apply_measurements") {
    const command = parseApplyMeasurementsCommand(
      JSON.parse(tool.argumentsJson),
    );
    return {
      status: claimed ? "uncertain" : "cancelled",
      productPath: command.productPath,
      draftUpdatedAt: command.draft.updatedAt,
      message: claimed
        ? "The product fields may have changed, but application was not confirmed. Check the form before requesting another change."
        : "This application did not start; Roman did not fill the product form.",
    };
  }
  if (tool.name === "configure_product") {
    const command = parseProductConfigurationCall(
      tool.name,
      JSON.parse(tool.argumentsJson),
    );
    return {
      status: claimed ? "uncertain" : "cancelled",
      productPath: command.arguments.productPath,
      message: claimed
        ? "The product option may have changed, but application was not confirmed. Check the form before requesting another change."
        : "This product option change did not start.",
    } satisfies ConfigureProductResult;
  }
}

const withMessages = {
  messages: { orderBy: { sequence: "asc" as const } },
  toolInvocations: { orderBy: { createdAt: "asc" as const } },
  voiceSessions: {
    orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
  },
};

async function loadConversation(
  transaction: Prisma.TransactionClient,
  id: string,
) {
  const conversation = await transaction.conversation.findUnique({
    where: { id },
    include: withMessages,
  });
  if (!conversation)
    throw new ConversationError(
      404,
      "This chat could not be found. Start a new chat.",
    );
  // Mutations retain every durable message/tool source for exact consent and
  // guide validation. Captions are needed only for the visible tail and the
  // latest customer speech that retires an older question, not a lifetime scan.
  // Query the relation directly: Prisma's nested take may fetch an unbounded
  // relation and trim in memory when it resolves parent rows separately.
  const [voiceTranscripts, customer] = await Promise.all([
    transaction.voiceTranscript.findMany({ where: { conversationId: id }, orderBy: { sequence: "desc" }, take: CONVERSATION_HISTORY_PAGE_SIZE }),
    transaction.voiceTranscript.findFirst({ where: { conversationId: id, role: "user" }, orderBy: { sequence: "desc" } }),
  ]);
  if (customer && !voiceTranscripts.some((row) => row.id === customer.id))
    voiceTranscripts.push(customer);
  voiceTranscripts.sort((left, right) => left.sequence - right.sequence);
  return { ...conversation, voiceTranscripts };
}

function requireActive(conversation: Conversation) {
  if (conversation.status !== "active")
    throw new ConversationError(
      409,
      "This chat has ended. Start a new chat to continue.",
    );
}

function modelHistory(
  conversation: StoredConversation,
  context?: Awaited<ReturnType<typeof getCurrentContext>>,
): ModelMessage[] {
  const timeline = conversationTimeline(conversation);
  const spokenTurn = timeline.find((message) => message.status === "pending")
    ?.parts.find((part) => part.type === "voice_turn");
  const pageEpisodes: ConversationPart[] = [];
  let lastPageKey: string | undefined;
  let backgroundPage: { title: string; path: string } | undefined;
  for (const message of timeline) {
    if (message.status !== "complete") continue;
    for (const part of message.parts) {
      if (part.type !== "page_view" && part.type !== "navigation") continue;
      const key = JSON.stringify([part.path, part.title]);
      if (key !== lastPageKey) pageEpisodes.push(part);
      lastPageKey = key;
      backgroundPage = { title: part.title, path: part.path };
    }
  }
  // The tail state owns the current page; history keeps real prior transitions.
  const historicalPages = new Set(pageEpisodes.slice(0, -1));
  if (context) {
    backgroundPage = undefined;
    for (const message of conversationTimeline({
      ...conversation,
      messages: context.messages,
      voiceTranscripts: context.voiceTranscripts,
    }))
      for (const part of message.parts)
        if (part.type === "page_view" || part.type === "navigation")
          backgroundPage = { title: part.title, path: part.path };
  }
  const pending = context
    ? (context.current.pendingQuestion ?? undefined)
    : latestQuestion(timeline);
  const pendingQuestion: QuestionSelection | undefined = pending
    ? {
        question: pending.question,
        answers: pending.answers,
        ...(pending.navigationActions ? { navigationActions: pending.navigationActions } : {}),
        ...(pending.measurement ? { measurement: pending.measurement } : {}),
      }
    : undefined;
  const actionResults = conversation.toolInvocations
    .filter(
      (tool) =>
        (isCartTool(tool.name) ||
          tool.name === "apply_measurements" ||
          isProductConfigurationTool(tool.name)) &&
        (tool.status === "complete" || tool.status === "failed"),
    );
  // Completed native work can outlive a failed/cancelled reply. Keep every
  // unreviewed receipt until a later successful memo checkpoint covers it.
  const unreviewedOwners = new Set(conversation.messages
    .filter((message) => message.sequence > conversation.memoThroughSequence)
    .map((message) => message.id));
  const recentCartResults = actionResults.filter((tool, index) =>
    index >= actionResults.length - 8 || unreviewedOwners.has(tool.assistantId));
  const history: ModelMessage[] = timeline.flatMap((message) => {
    if (message.status === "pending") return [];
    const content = message.parts;
    const spokenAnswer = spokenTurn && message.role === "user" &&
      message.sourceEndSequence === spokenTurn.throughSequence
      ? content.find((part) => part.type === "voice")
      : undefined;
    // Audio intervals can overlap even when the assistant bubble appears
    // first. Only this delegated answer needs that uncertainty in its context.
    const overlappingWords = spokenAnswer
      ? conversation.voiceTranscripts.filter((fragment) =>
          fragment.voiceId === spokenAnswer.voiceId && fragment.role === "assistant" &&
          (fragment.startMs === spokenAnswer.startMs ||
            (fragment.startMs < spokenAnswer.startMs && fragment.endMs > spokenAnswer.startMs)),
        ).map((fragment) => fragment.text).join("")
      : "";
    const text = (message.status === "complete" ? content : [])
      .filter((part) => part.type === "text" || part.type === "voice")
      .map((part) => part.text)
      .join("\n");
    const observations = content.filter(
      // Cart outcomes already enter history through the bounded action results.
      (part) =>
        part.type !== "text" &&
        part.type !== "voice" &&
        part.type !== "voice_event" &&
        part.type !== "voice_turn" &&
        part.type !== "question" &&
        part.type !== "cart_added" &&
        part.type !== "cart_sample_added" &&
        part.type !== "media" &&
        ((part.type !== "page_view" && part.type !== "navigation") ||
          historicalPages.has(part)),
    );
    const entries: ModelMessage[] = [
      ...(overlappingWords.trim() ? [{
        role: "user" as const,
        text: `Caption timing: Roman was still saying ${JSON.stringify(overlappingWords.trim())} as the customer began this answer. Those words may not have been heard before the answer.`,
      }] : []),
      ...content
        .filter((part) => part.type === "media")
        .map((part) => ({
          role: "user" as const,
          text: `${part.kind === "visualization" ? "Application media outcome: visualization request already accepted (not a new request)" : "Application media event"}: ${JSON.stringify(part)}`,
        })),
      ...(text
        ? [
            {
              role:
                message.role === "assistant"
                  ? ("assistant" as const)
                  : ("user" as const),
              text: message.role === "user" && content.every((part) => part.type === "voice")
                ? `Customer audio transcript (may include incidental speech; not every caption is a new request): ${text}`
                : text,
            },
          ]
        : []),
      ...(message.status === "complete" && message.role === "user"
        ? content.flatMap((part) =>
            part.type === "text" && part.productChoice
              ? [
                  {
                    role: "user" as const,
                    text: `Carousel choice: ${JSON.stringify({ productId: part.productChoice.productId, title: part.productChoice.title, productPath: part.productChoice.productPath })}`,
                  },
                ]
              : [],
          )
        : []),
      ...(observations.length
        ? [
            {
              role: "user" as const,
              text: `Storefront history: ${JSON.stringify(observations)}`,
            },
          ]
        : []),
      ...(message.status === "complete"
        ? content.flatMap((part) =>
            part.type === "question" &&
            part.invocationId !== pending?.invocationId
              ? [
                  {
                    // Widgets are application context, not examples of prose
                    // for either model to imitate. Keep their reply provenance.
                    role: "user" as const,
                    source: "roman_question" as const,
                    text: `Roman question: ${JSON.stringify({
                      question: part.question,
                      answers: part.answers,
                      ...(part.navigationActions ? { navigationActions: part.navigationActions } : {}),
                      ...(part.measurement
                        ? { measurement: part.measurement }
                        : {}),
                    })}`,
                  },
                ]
              : [],
          )
        : []),
      ...recentCartResults
        .filter((tool) => tool.assistantId === message.id)
        .map((tool) => ({
          role: "user" as const,
          text: `Storefront action: ${JSON.stringify({
            name: tool.name,
            arguments: storedBrowserCall(
              tool.name,
              JSON.parse(tool.argumentsJson),
            ).arguments,
            outcome: tool.resultJson
              ? storedActionResult(tool, JSON.parse(tool.resultJson))
              : {
                  error: tool.error ?? "The action result was not confirmed.",
                },
            occurredAt: tool.completedAt?.toISOString(),
          })}`,
        })),
    ];
    return entries.map((entry) => ({
      ...entry,
      sequence: message.sourceSequence,
      endSequence: message.sourceEndSequence,
    }));
  });
  const memo = memoryMessage(parseMemo(JSON.parse(conversation.memoJson)));
  if (memo) history.push(memo);
  const activeBlind = context
    ? (context.current.activeProduct ?? undefined)
    : activeProduct({
        status: conversation.status === "active" ? "active" : "ended",
        messages: timeline,
      });
  if (backgroundPage || activeBlind || pendingQuestion || context?.galleryFacts)
    history.push({
      role: "user",
      source: "application_state",
      ...(backgroundPage ? { backgroundPath: backgroundPage.path } : {}),
      ...(activeBlind ? { activeProductPath: activeBlind.path } : {}),
      ...(pendingQuestion ? { pendingQuestion } : {}),
      text: `Application state: ${JSON.stringify({
        activeBlind: activeBlind ?? null,
        backgroundPage: backgroundPage ?? null,
        pendingQuestion: pendingQuestion ?? null,
        ...(context?.galleryFacts ? { gallery: context.galleryFacts } : {}),
      })}`,
    });
  return history;
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function unauthorized(): never {
  throw new ConversationError(
    401,
    "This chat has expired. Start a new chat to continue.",
  );
}

export function conversationApiBaseUrl(): string {
  const configuredUrl = process.env.SHOPIFY_APP_URL;
  if (!configuredUrl)
    throw new Error("SHOPIFY_APP_URL is required for storefront chat.");
  const url = new URL(configuredUrl);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Storefront chat requires a public HTTPS SHOPIFY_APP_URL.");
  }
  return `${url.origin}/api/conversations`;
}

export async function createConversation(
  shop: string,
  origin: string,
  sessionToken: string,
  galleryOwnerId?: string,
  startRequestId?: string,
): Promise<ConversationBootstrap> {
  const apiBaseUrl = conversationApiBaseUrl();
  if (!/^[A-Za-z0-9_-]{43}$/.test(sessionToken))
    throw new ConversationError(401, "Roman session authorization failed.");
  if (startRequestId !== undefined && !storedUuidPattern.test(startRequestId))
    throw new ConversationError(400, "Send a valid chat start request ID.");
  // The secret shopper token and a unique browser request recover the same
  // conversation bearer after an interrupted response, without storing it.
  const token = startRequestId
    ? createHmac("sha256", sessionToken)
      .update(`roman-chat-start:${startRequestId.toLowerCase()}`)
      .digest("base64url")
    : randomBytes(32).toString("base64url");
  const credentialHash = tokenHash(token);
  function findReplay(tx: Prisma.TransactionClient) {
    return startRequestId
      ? tx.conversation.findUnique({ where: { credentialHash } })
      : null;
  }
  const { conversation, replay } = await prisma.$transaction(async (tx) => {
    const previous = await findReplay(tx);
    if (previous) return { conversation: previous, replay: true };
    const { profileId } = await admitRomanSession(tx, shop, origin, sessionToken);
    const concurrent = await findReplay(tx);
    if (concurrent) return { conversation: concurrent, replay: true };
    await lockSqlResource(tx, `RomanChatStarts:${shop}`);
    const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT SYSUTCDATETIME() AS [now]`;
    const createdAt = { gt: new Date(now.getTime() - 60 * 60 * 1_000) };
    const profileStarts = await tx.conversation.count({
      where: { romanProfileId: profileId, createdAt },
    });
    if (profileStarts >= shopperChatStartsPerHour)
      throw new ConversationError(429, "You have started too many chats. Please try again later.");
    const shopStarts = await tx.conversation.count({ where: { shop, createdAt } });
    if (shopStarts >= shopChatStartsPerHour)
      throw new ConversationError(429, "Roman is busy. Please try again later.");
    const created = await tx.conversation.create({
      data: {
        id: randomUUID(),
        shop,
        origin,
        romanProfileId: profileId,
        ...(galleryOwnerId ? { galleryOwnerId } : {}),
        credentialHash,
        createdAt: now,
        credentialExpiresAt: new Date(now.getTime() + credentialLifetimeMs),
      },
    });
    return { conversation: created, replay: false };
  }, { isolationLevel: "ReadCommitted", maxWait: conversationPoolWaitMs });
  if (replay && (conversation.shop !== shop || conversation.origin !== origin)) unauthorized();
  if (replay && (conversation.status !== "active" ||
      (galleryOwnerId !== undefined && conversation.galleryOwnerId !== galleryOwnerId)))
    throw new ConversationError(409, "This chat start is no longer available. Start a new chat.");
  const expiresAt = replay
    ? (await authorizeCredential(conversation.id, token)).expiresAt
    : conversation.credentialExpiresAt;
  const galleryEnabled = visualizationsEnabled(shop);
  return {
    conversationId: conversation.id,
    token,
    expiresAt: expiresAt.toISOString(),
    apiBaseUrl,
    conversation: replay ? await getSnapshot(conversation.id) : projectSnapshot({
      ...conversation,
      messages: [],
      toolInvocations: [],
      voiceSessions: [],
      voiceTranscripts: [],
    }, galleryOwnerId || galleryEnabled ? {
      activeProduct: null,
      pendingQuestion: null,
      hasCustomerReply: false,
      ...(galleryOwnerId ? { selectedWindow: null } : {}),
      galleryEnabled,
    } : undefined),
  };
}

type CredentialAuthorizationRow = Pick<
  Conversation,
  "id" | "shop" | "origin" | "status" | "galleryOwnerId" | "romanProfileId" | "credentialHash" | "credentialExpiresAt" | "createdAt"
> & { hasAccessToken: boolean | null; scope: string | null };

type ConversationAuthorization = Pick<CredentialAuthorizationRow,
  "id" | "shop" | "origin" | "status" | "galleryOwnerId" | "romanProfileId"
> & { expiresAt: Date };

export function authorizeCredential(id: string, token: string) {
  return checkCredential(id, token, true);
}

async function checkCredential(id: string, token: string, renew: boolean): Promise<ConversationAuthorization> {
  if (!storedUuidPattern.test(id) || !/^[A-Za-z0-9_-]{43}$/.test(token))
    unauthorized();
  const [conversation] = await prisma.$queryRaw<CredentialAuthorizationRow[]>`
    SELECT c.[id], c.[shop], c.[origin], c.[status], c.[galleryOwnerId], c.[romanProfileId],
      c.[credentialHash], c.[credentialExpiresAt], c.[createdAt],
      CAST(CASE WHEN DATALENGTH(installation.[accessToken]) > 0 AND (${installationEnabled})
        AND (lifecycle.[uninstalledAt] IS NULL OR c.[createdAt] > lifecycle.[uninstalledAt])
        THEN 1 ELSE 0 END AS bit) AS [hasAccessToken],
      ${installationScope} AS [scope]
    FROM [dbo].[Conversation] AS c
    LEFT JOIN [dbo].[Session] AS installation
      ON installation.[id] = ${OFFLINE_SESSION_ID_PREFIX} + c.[shop]
      AND installation.[shop] = c.[shop] AND installation.[isOnline] = 0
    LEFT JOIN [dbo].[ShopifyInstallationState] lifecycle ON lifecycle.[shop] = c.[shop]
    WHERE c.[id] = ${id}
  `;
  const suppliedHash = Buffer.from(tokenHash(token), "hex");
  const expectedHash = Buffer.from(
    conversation?.credentialHash ?? "0".repeat(64),
    "hex",
  );
  const now = new Date();
  if (
    expectedHash.length !== suppliedHash.length ||
    !timingSafeEqual(expectedHash, suppliedHash) ||
    !conversation ||
    conversation.credentialExpiresAt <= now ||
    conversation.createdAt <= customerContentCutoff(now)
  )
    unauthorized();
  if (!hasStorefrontAccess(conversation.hasAccessToken, conversation.scope)) unauthorized();
  const absoluteExpiry = customerContentExpiresAt(conversation.createdAt).getTime();
  let expiresAt = new Date(Math.min(conversation.credentialExpiresAt.getTime(), absoluteExpiry));
  if (renew && conversation.status === "active" && expiresAt.getTime() < now.getTime() + 86_400_000) {
    const renewedExpiry = new Date(Math.min(now.getTime() + credentialLifetimeMs, absoluteExpiry));
    if (renewedExpiry > expiresAt) {
      const renewed = await prisma.conversation.updateMany({
        where: {
          id,
          status: "active",
          credentialHash: conversation.credentialHash,
          credentialExpiresAt: { gt: now, lt: renewedExpiry },
        },
        data: { credentialExpiresAt: renewedExpiry },
      });
      // A concurrent renewal, end or revocation may have changed this record.
      if (!renewed.count) return checkCredential(id, token, false);
      expiresAt = renewedExpiry;
    }
  }
  return {
    id: conversation.id,
    shop: conversation.shop,
    origin: conversation.origin,
    status: conversation.status,
    galleryOwnerId: conversation.galleryOwnerId,
    romanProfileId: conversation.romanProfileId,
    expiresAt,
  };
}

async function readSnapshot(
  transaction: Prisma.TransactionClient,
  conversation: Conversation,
  currentContext?: Awaited<ReturnType<typeof getCurrentContext>>,
): Promise<ConversationSnapshot> {
  const { id } = conversation;
  const start = Math.max(0, conversation.nextSequence - CONVERSATION_HISTORY_PAGE_SIZE);
  const [context, messages, recentResults, pending, voiceTranscripts, toolInvocations, voiceSessions] = await Promise.all([
    currentContext ?? getCurrentContext(id, transaction, { conversation, modelGalleryFacts: false }),
    transaction.conversationMessage.findMany({ where: { conversationId: id, sequence: { gte: start } }, orderBy: { sequence: "asc" }, take: CONVERSATION_HISTORY_PAGE_SIZE }),
    start ? transaction.conversationMessage.findMany({ where: { conversationId: id, completedAt: { not: null }, sequence: { lt: start } }, orderBy: [{ completedAt: "desc" }, { sequence: "desc" }], take: 8 }) : [],
    transaction.conversationMessage.findMany({ where: { conversationId: id, status: "pending" }, take: 2 }),
    transaction.voiceTranscript.findMany({ where: { conversationId: id, sequence: { gte: start } }, orderBy: { sequence: "asc" }, take: CONVERSATION_HISTORY_PAGE_SIZE }),
    transaction.toolInvocation.findMany({ where: { conversationId: id, status: { in: ["pending", "running"] } }, orderBy: { createdAt: "asc" }, take: MAX_TURN_TOOL_CALLS }),
    Promise.all([
      transaction.voiceSession.findMany({ where: { conversationId: id, status: { in: ["starting", "active"] } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1 }),
      transaction.voiceSession.findMany({ where: { conversationId: id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1 }),
    ]).then(([active, latest]) => [...new Map([...active, ...latest].map((voice) => [voice.id, voice])).values()]),
  ]);
  const snapshotMessages = [...new Map([...messages, ...recentResults, ...pending, ...context.messages].map((message) => [message.id, message])).values()].sort((left, right) => left.sequence - right.sequence);
  const photoPickerOwners = await readPhotoPickerOwners(id, transaction, snapshotMessages, conversation.origin, context.photoPickerOwners);
  return projectSnapshot({
    ...conversation,
    messages: snapshotMessages,
    voiceTranscripts,
    toolInvocations,
    voiceSessions,
  }, context.current, photoPickerOwners);
}

export async function getSnapshot(id: string): Promise<ConversationSnapshot> {
  await recoverVoiceSessions(id);
  async function readHead(transaction: Prisma.TransactionClient) {
    const conversation = await transaction.conversation.findUnique({ where: { id } });
    if (!conversation) throw new ConversationError(404, "This chat could not be found. Start a new chat.");
    return conversation;
  }

  const conversation = await readHead(prisma);
  // Non-Gallery timeline, browser tool and voice state changes advance the
  // conversation revision atomically. Gallery ownership, photo analysis and
  // internal photo receipts also change independently of that revision.
  if (!conversation.galleryOwnerId && !conversation.selectedWindowPhotoId) {
    const candidate = await readSnapshot(prisma, conversation);
    const unchanged = await prisma.conversation.findFirst({
      where: { id, revision: conversation.revision, galleryOwnerId: null, selectedWindowPhotoId: null },
      select: { id: true },
    });
    if (unchanged) return candidate;
  }

  // Do not repeat optimistic reads under churn or return mixed revisions.
  return prisma.$transaction(async (transaction) =>
    readSnapshot(transaction, await readHead(transaction)),
    { isolationLevel: "Snapshot", maxWait: conversationPoolWaitMs },
  );
}

type FinishedTurnVersion = { revision: number; assistantId: string; requestId: string };
type CurrentContextConversation = Pick<
  Conversation,
  "origin" | "shop" | "status" | "galleryOwnerId" | "selectedWindowPhotoId"
>;

/** Reconcile just the terminal row of an exactly matched, ordinary text turn. */
export async function getFinishedTurn(
  id: string,
  expected: FinishedTurnVersion,
): Promise<ConversationTurnFinished | undefined> {
  const revision = expected.revision + 1;
  if (!Number.isInteger(revision) || revision < 2 || revision > 2_147_483_647) return;
  return prisma.$transaction(async (transaction) => {
    // Any other durable transition, extra row, voice, or externally changing
    // selected photo needs a snapshot. A completed measurement lookup is private,
    // and the completed question's entire public state is in the reply.
    const [row] = await transaction.$queryRaw<Array<StoredMessage & Pick<
      Conversation, "origin" | "shop" | "galleryOwnerId"
    >>>`
      SELECT a.*, c.[origin], c.[shop], c.[galleryOwnerId]
      FROM [dbo].[Conversation] AS c
      JOIN [dbo].[ConversationMessage] AS a
        ON a.[conversationId] = c.[id] AND a.[sequence] = c.[nextSequence] - 1
      JOIN [dbo].[ConversationMessage] AS u
        ON u.[conversationId] = c.[id] AND u.[sequence] = a.[sequence] - 1
          AND u.[requestId] = a.[requestId] AND u.[role] = N'user' AND u.[status] = N'complete'
      WHERE c.[id] = ${id} AND c.[status] = N'active' AND c.[revision] = ${revision}
        AND c.[pendingRequestId] IS NULL AND c.[selectedWindowPhotoId] IS NULL
        AND a.[id] = ${expected.assistantId} AND a.[requestId] = ${expected.requestId}
        AND a.[role] = N'assistant' AND a.[status] = N'complete' AND a.[completedAt] IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM [dbo].[ConversationMessage] AS pending
          WHERE pending.[conversationId] = c.[id] AND pending.[status] = N'pending'
        )
        AND NOT EXISTS (
          SELECT 1 FROM [dbo].[VoiceSession] AS voice WHERE voice.[conversationId] = c.[id]
        )
        AND NOT EXISTS (
          SELECT 1 FROM [dbo].[ToolInvocation] AS tool
          WHERE tool.[conversationId] = c.[id] AND (
            tool.[status] IN (N'pending', N'running')
            OR (tool.[assistantId] = a.[id] AND (
              tool.[name] NOT IN (N'ask_question', N'get_measurements') OR tool.[status] <> N'complete'
            ))
          )
        )
    `;
    if (!row || row.id !== expected.assistantId || row.requestId !== expected.requestId) return;
    const { origin, shop, galleryOwnerId, ...assistant } = row;
    const entry = projectPublicEntry(conversationEntries({
      origin, messages: [assistant], voiceTranscripts: [],
    })[0]);
    if (!("message" in entry) || !entry.message.parts.length ||
      !entry.message.parts.every((part) => part.type === "text" ||
        (part.type === "question" && !part.measurement && !part.voiceReply && !part.navigationActions?.length)))
      return;
    const { current } = await getCurrentContext(id, transaction, {
      conversation: { origin, shop, status: "active", galleryOwnerId, selectedWindowPhotoId: null },
      modelGalleryFacts: false,
    });
    return {
      kind: "turnFinished",
      id,
      requestId: expected.requestId,
      assistantId: expected.assistantId,
      fromRevision: expected.revision,
      revision,
      streamRevision: 0,
      history: { start: entry.sequence, end: entry.sequence + 1, before: entry.sequence || null, entries: [entry] },
      current,
    };
  }, { isolationLevel: "Snapshot", maxWait: conversationPoolWaitMs });
}

// A guide belongs to the uninterrupted product visit, which may start before
// the public history page. Only completed storefront page observations define it.
function pageObservations(conversation: Pick<StoredConversation, "origin" | "messages">) {
  return conversation.messages
    .filter(isPageObservation)
    .map((row) => ({
      id: row.id, role: "context" as const, status: "complete" as const,
      createdAt: row.createdAt,
      parts: readStoredParts(row, conversation.origin),
    }));
}

/** Reuse prior native limits for display, not authorization, on the same observed page. */
async function readMeasurementObservation(
  transaction: Prisma.TransactionClient,
  conversation: Pick<Conversation, "id" | "origin">,
  latestPage: ReturnType<typeof pageObservations>[number] | undefined,
  now: Date,
): Promise<ModelMessage["measurementObservation"]> {
  const pagePart = [...(latestPage?.parts ?? [])].reverse()
    .find((part) => part.type === "page_view" || part.type === "navigation");
  const productPath = pagePart && productPagePath(pagePart.path);
  if (!latestPage || !productPath) return;
  const tool = await transaction.toolInvocation.findFirst({
    where: {
      conversationId: conversation.id,
      createdAt: { gt: latestPage.createdAt },
      name: { in: ["get_product_configuration", "configure_product", "get_product_guides", "apply_measurements"] },
    },
    orderBy: { createdAt: "desc" },
  });
  if (tool?.status !== "complete" || !tool.completedAt || !tool.resultJson ||
    now.getTime() - tool.completedAt.getTime() > GUIDE_SESSION_TTL_MS) return;
  // The newest attempted native read or change supersedes older limits, even
  // when it failed, returned no configuration, or was for a different product.
  try {
    if (storedBrowserCall(tool.name, JSON.parse(tool.argumentsJson)).arguments.productPath !== productPath) return;
    const outcome = JSON.parse(tool.resultJson);
    const result = tool.name === "get_product_guides"
      ? parseProductGuidesResult(outcome, conversation.origin)
      : storedActionResult(tool, outcome);
    const configuration = "controls" in result ? result
      : "configuration" in result && (result.status === "applied" || tool.name === "get_product_guides")
        ? result.configuration : undefined;
    return configuration?.status === "available" && configuration.productPath === productPath
      ? configuration : undefined;
  } catch {
    // An unreadable historical receipt cannot establish display bounds.
    return undefined;
  }
}

async function readGuideProductVisit(
  transaction: Prisma.TransactionClient,
  conversation: Pick<Conversation, "id" | "origin">,
) {
  const batchSize = 32;
  let before: number | undefined;
  let visit: ReturnType<typeof latestProductPage>;
  let latestPage: ReturnType<typeof pageObservations>[number] | undefined;
  for (;;) {
    const messages = await readPageObservationRows(transaction, conversation.id, before, batchSize);
    const pages = pageObservations({ ...conversation, messages: messages.reverse() });
    latestPage ??= pages.at(-1);
    const scan = scanProductVisit(pages, visit);
    if (scan.boundary || messages.length < batchSize) return { page: scan.page, latestPage };
    visit = scan.page;
    before = messages[0].sequence;
  }
}

export async function getGuideProductPage(id: string) {
  return prisma.$transaction(async (transaction) => {
    const conversation = await transaction.conversation.findFirst({
      where: { id, status: "active" }, select: { id: true, origin: true },
    });
    if (!conversation) return undefined;
    return (await readGuideProductVisit(transaction, conversation)).page;
  }, { isolationLevel: "Snapshot" });
}

/** Current facts remain independent of whichever transcript pages are loaded. */
export async function getCurrentContext(
  id: string,
  transaction: Prisma.TransactionClient = prisma,
  options: { conversation?: CurrentContextConversation; modelGalleryFacts?: boolean } = {},
) {
  const conversation = options.conversation ? {
    ...options.conversation,
    galleryOwner: options.conversation.galleryOwnerId
      ? await transaction.galleryOwner.findUnique({
          where: { id: options.conversation.galleryOwnerId },
          select: { revokedAt: true },
        })
      : null,
  } : await transaction.conversation.findUniqueOrThrow({
    where: { id },
    select: {
      origin: true,
      status: true,
      galleryOwnerId: true,
      selectedWindowPhotoId: true,
      shop: true,
      galleryOwner: { select: { revokedAt: true } },
    },
  });
  const ownerId = conversation.galleryOwner && !conversation.galleryOwner.revokedAt ? conversation.galleryOwnerId : null;
  const galleryEnabled = visualizationsEnabled(conversation.shop) && (!conversation.galleryOwnerId || !!ownerId);
  const modelGalleryFacts = (!!ownerId || galleryEnabled) && options.modelGalleryFacts !== false;
  const { navigation, page, question, customer, caption, speech, mediaIntent } =
    await readCurrentEvidence(transaction, id, !!ownerId);
  const [selectedPhoto, windowCount, jobs] = ownerId
    ? await Promise.all([
        conversation.selectedWindowPhotoId
          ? transaction.windowPhoto.findFirst({
              where: {
                ...unexpiredMedia(),
                id: conversation.selectedWindowPhotoId,
                ownerId,
                uploadStatus: "ready",
                deletedAt: null,
              },
            })
          : null,
        modelGalleryFacts ? transaction.windowPhoto.count({
          where: { ownerId, uploadStatus: "ready", deletedAt: null, ...unexpiredMedia() },
        }) : 0,
        modelGalleryFacts ? transaction.visualizationJob.findMany({
          where: { ownerId, deletedAt: null, ...unexpiredPreview() },
          select: {
            id: true,
            windowId: true,
            windowTitle: true,
            productPath: true,
            productTitle: true,
            status: true,
            error: true,
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 3,
        }) : [],
      ])
    : [null, 0, []];
  const selectedWindow = selectedPhoto ? photoDto(selectedPhoto) : null;
  const messages = [
    ...new Map(
      [navigation, page, question, customer, speech]
        .filter((value): value is StoredMessage => value !== null)
        .map((message) => [message.id, message]),
    ).values(),
  ].sort((left, right) => left.sequence - right.sequence);
  const voiceTranscripts = caption ? [caption] : [];
  const photoPickerOwners = await readPhotoPickerOwners(id, transaction, messages, conversation.origin);
  const timeline = conversationTimeline({
    ...conversation,
    messages,
    voiceTranscripts,
    toolInvocations: photoPickerOwners,
  });
  const pendingQuestion = latestQuestion(timeline);
  let catalogueRetry: ConversationCurrentState["catalogueRetry"];
  if (
    question && pendingQuestion &&
    pendingQuestion.answers.includes(CATALOGUE_RETRY_ANSWER) &&
    pendingQuestion.question.startsWith(`${CATALOGUE_RETRY_NOTICE} in `)
  ) {
    const receipts = await transaction.toolInvocation.findMany({
      where: { assistantId: question.id, name: { in: ["search_products", "get_product", "lookup_catalog"] } },
      select: { resultJson: true, completedAt: true },
    });
    let at = 0;
    for (const { resultJson, completedAt } of receipts) {
      if (!resultJson || !completedAt) continue;
      const result = JSON.parse(resultJson);
      const delays = [
        ...(result.queries ?? []).filter((query: CatalogQueryOutcome) => query.error === "rate_limited"),
        ...(result.catalogError === "rate_limited" ? [result] : []),
      ];
      for (const { retryAfterSeconds } of delays) {
        if (!isCatalogRetryAfterSeconds(retryAfterSeconds)) continue;
        const deadline = completedAt.getTime() + retryAfterSeconds * 1000;
        if (deadline <= 8.64e15) at = Math.max(at, deadline);
      }
    }
    if (at) {
      // A single automatic retry per search keeps repeated throttles bounded.
      const retryTurn = customer && readStoredParts(customer, conversation.origin)
        .some((part) => part.type === "text" && part.text === CATALOGUE_RETRY_ANSWER);
      catalogueRetry = { at, automatic: !retryTurn };
    }
  }
  return {
    messages,
    voiceTranscripts,
    photoPickerOwners,
    current: {
      activeProduct:
        activeProduct({
          status: conversation.status === "active" ? "active" : "ended",
          messages: timeline,
        }) ?? null,
      pendingQuestion: pendingQuestion ?? null,
      ...(catalogueRetry ? { catalogueRetry } : {}),
      hasCustomerReply:
        !!customer ||
        !!caption ||
        !!(
          mediaIntent &&
          readStoredParts(mediaIntent, conversation.origin).some(
            (part) => part.type === "media" && isCustomerMediaIntent(part),
          )
        ),
      ...(ownerId ? { selectedWindow } : {}),
      ...(ownerId || galleryEnabled ? { galleryEnabled } : {}),
    } satisfies ConversationCurrentState,
    galleryFacts: modelGalleryFacts
      ? {
          enabled: galleryEnabled,
          selectedWindow,
          selectedWindowAnalysis: selectedPhoto ? photoAnalysisFacts(selectedPhoto) : null,
          uploadSummary: null,
          windowCount,
          recentVisualizations: jobs,
        }
      : undefined,
  };
}

/** Probe only revision/recovery metadata before loading any transcript history. */
export async function getConversationReadHead(id: string, recoverPending: boolean) {
  const current = await prisma.conversation.findUnique({
    where: { id },
    select: {
      revision: true,
      pendingRequestId: true,
      ...(recoverPending ? { messages: {
        where: { role: { in: ["assistant", "context"] }, status: "pending" },
        take: 1,
        select: { id: true },
      } } : {}),
      voiceSessions: {
        where: expiredVoiceSessionWhere(),
        take: 1,
        select: { id: true },
      },
    },
  });
  if (!current)
    throw new ConversationError(
      404,
      "This chat could not be found. Start a new chat.",
    );
  const recoveredReply = !!current.messages?.length && await failPending(id);
  const staleVoice = current.voiceSessions.length > 0;
  if (!recoveredReply && !staleVoice)
    return { revision: current.revision, pendingRequestId: current.pendingRequestId };
  if (staleVoice) await recoverVoiceSessions(id);
  return prisma.conversation.findUniqueOrThrow({
    where: { id }, select: { revision: true, pendingRequestId: true },
  });
}

/** Read original evidence; callers own the reviewed-history boundary. */
async function readModelHistory(
  transaction: Prisma.TransactionClient,
  conversation: Conversation,
  context: Awaited<ReturnType<typeof getCurrentContext>>,
  throughSequence: number,
  afterSequence = -1,
) {
  const sequence = { gt: afterSequence, lte: throughSequence };
  const [messages, voiceTranscripts, toolInvocations] = await Promise.all([
    transaction.conversationMessage.findMany({ where: { conversationId: conversation.id, sequence }, orderBy: { sequence: "asc" } }),
    transaction.voiceTranscript.findMany({ where: { conversationId: conversation.id, sequence }, orderBy: { sequence: "asc" } }),
    transaction.toolInvocation.findMany({ where: { conversationId: conversation.id, assistant: { sequence } }, orderBy: { createdAt: "asc" } }),
  ]);
  return modelHistory({ ...conversation, messages, voiceTranscripts, toolInvocations, voiceSessions: [] }, context);
}

async function readHistoryForModel(
  transaction: Prisma.TransactionClient,
  conversation: Conversation,
  context: Awaited<ReturnType<typeof getCurrentContext>>,
  throughSequence: number,
  checkpoints: ContextCheckpoint[],
  model: string,
) {
  if (conversation.memoThroughSequence >= 0) {
    // Anchor on completed advisor exchanges, never raw caption counts. One
    // extra boundary identifies the start of the oldest retained exchange.
    const turns = await transaction.conversationMessage.findMany({
      where: { conversationId: conversation.id, status: "complete",
        sequence: { lte: conversation.memoThroughSequence },
        OR: [{ role: "assistant" }, { role: "context", partsJson: { contains: '"type":"voice_turn"' } }],
      },
      orderBy: { sequence: "desc" }, take: MAX_RECENT_HISTORY_TURNS + 1,
      select: { sequence: true },
    });
    const boundaries = turns.map((turn) => turn.sequence).reverse();
    const after = boundaries.length > MAX_RECENT_HISTORY_TURNS ? boundaries.shift()! : -1;
    // A delayed ASR caption can straddle an advisor row. Start at the first
    // crossing voice connection's original boundary, then trim whole projected
    // exchanges below; a raw SQL cutoff must never manufacture a partial utterance.
    const firstVoice = after < 0 ? undefined : await transaction.voiceTranscript.findFirst({
      where: { conversationId: conversation.id, sequence: { gt: after, lte: throughSequence } },
      orderBy: { sequence: "asc" }, select: { voiceId: true },
    });
    const voiceStart = firstVoice ? await transaction.voiceTranscript.findFirst({
      where: { conversationId: conversation.id, voiceId: firstVoice.voiceId },
      orderBy: { sequence: "asc" }, select: { sequence: true },
    }) : undefined;
    const readAfter = Math.min(after, (voiceStart?.sequence ?? after + 1) - 1);
    const history = await readModelHistory(transaction, conversation, context, throughSequence, readAfter);
    return boundedHistory(history, conversation.memoThroughSequence, boundaries, after);
  }
  // Legacy conversations use their saved provider context for one memo review.
  // It is retired atomically when that reviewed memo checkpoint is committed.
  const checkpoint = checkpoints.find((item) => item.model === model);
  // A selective legacy memo cannot establish review coverage. Without this
  // model's checkpoint, the first review needs the original evidence.
  return readModelHistory(transaction, conversation, context, throughSequence, checkpoint?.throughSequence ?? -1);
}

export async function getModelHistory(id: string) {
  return prisma.$transaction(async (transaction) => {
    const conversation = await transaction.conversation.findUniqueOrThrow({ where: { id } });
    return readModelHistory(transaction, conversation, await getCurrentContext(id, transaction), conversation.nextSequence - 1);
  }, { isolationLevel: "Snapshot" });
}

/** Read one coherent transcript for voice history and its current UI state. */
export async function getVoiceStartupContext(id: string) {
  await recoverVoiceSessions(id);
  return prisma.$transaction(async (transaction) => {
    const conversation = await transaction.conversation.findUniqueOrThrow({ where: { id } });
    const context = await getCurrentContext(id, transaction);
    const messages: StoredMessage[] = [];
    const voiceTranscripts: VoiceTranscript[] = [];
    const toolInvocations: StoredTool[] = [];
    let before = conversation.nextSequence;
    let history: ModelMessage[] = [];
    // Live accepts a small startup context. Read backwards to that byte budget
    // instead of materializing the entire caption log for every reconnect.
    // Empty lifecycle records also have a bounded read cost.
    let rows = 0;
    do {
      const start = Math.max(0, before - 256);
      const sequence = { gte: start, lt: before };
      const [page, captions, tools] = await Promise.all([
        transaction.conversationMessage.findMany({ where: { conversationId: id, sequence }, orderBy: { sequence: "asc" }, take: 256 }),
        transaction.voiceTranscript.findMany({ where: { conversationId: id, sequence }, orderBy: { sequence: "asc" }, take: 256 }),
        transaction.toolInvocation.findMany({ where: { conversationId: id, assistant: { sequence } }, orderBy: { createdAt: "asc" } }),
      ]);
      messages.unshift(...page);
      voiceTranscripts.unshift(...captions);
      toolInvocations.unshift(...tools);
      rows += page.length + captions.length;
      before = start;
      history = modelHistory({ ...conversation, messages, voiceTranscripts, toolInvocations, voiceSessions: [] }, context);
      const rawHistory = history.filter((item) => item.source !== "memory" && item.source !== "application_state");
      const bytes = rawHistory.reduce((sum, item) => sum + Buffer.byteLength(item.text, "utf8") + 16, 0);
      if (bytes >= 7_500 || rawHistory.length >= 128) break;
    } while (before > 0 && rows < 8_192);
    if (before > 0) {
      // A range can start in the middle of an utterance. Do not present that
      // fragment as a complete historical request; current facts are separate.
      const first = history.find((item) => item.sequence !== undefined);
      if (first && voiceTranscripts.some((caption) => caption.sequence === first.sequence))
        history = history.filter((item) => item !== first);
      history.unshift({ role: "user", text: "Context boundary: earlier conversation is omitted from this voice connection. Private notes and current application state are historical reference; no earlier action or request is newly authorized." });
    }
    const currentTimeline = conversationTimeline({ ...conversation, messages: context.messages, voiceTranscripts: context.voiceTranscripts });
    return {
      history,
      pendingQuestion: context.current.pendingQuestion ?? undefined,
      lastPage: currentTimeline.flatMap((message) => message.parts)
        .filter((part) => part.type === "page_view" || part.type === "navigation").at(-1)?.path,
    };
  }, { isolationLevel: "Snapshot" });
}

type VoiceQuestionAnswerInput = VoiceSelectionInput;

export interface VoiceQuestionAnswerReceipt {
  created: boolean;
  messageId: string;
  sequence: number;
  question: string;
  answer: string;
  productChoice?: ProductChoice;
  customerText?: string;
  measurement?: MeasurementQuestion;
}

function validateVoiceQuestionAnswer(
  id: string,
  voiceId: string,
  input: VoiceQuestionAnswerInput,
) {
  if (
    typeof id !== "string" ||
    !storedUuidPattern.test(id) ||
    typeof voiceId !== "string" ||
    !storedUuidPattern.test(voiceId) ||
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    typeof input.clientId !== "string" ||
    !storedUuidPattern.test(input.clientId) ||
    typeof input.requestId !== "string" ||
    !storedUuidPattern.test(input.requestId)
  )
    throw new ConversationError(
      400,
      "Choose a valid answer to Roman's question.",
    );
  try {
    if ("carouselId" in input) {
      if (Object.keys(input).length !== 6)
        throw new Error("Invalid product selection.");
      parseProductChoice({
        carouselId: input.carouselId,
        productId: input.productId,
        title: input.title,
        productPath: input.productPath,
      });
    } else if ("text" in input) {
      if (
        Object.keys(input).length !== 3 ||
        typeof input.text !== "string" ||
        !input.text.trim() ||
        input.text.length > MAX_MESSAGE_LENGTH
      )
        throw new Error("Invalid customer message.");
    } else if (
      Object.keys(input).length !== 4 ||
      typeof input.questionId !== "string" ||
      !storedUuidPattern.test(input.questionId) ||
      typeof input.answer !== "string" ||
      !input.answer.trim() ||
      input.answer.length > MAX_QUESTION_ANSWER_LENGTH
    )
      throw new Error("Invalid selected answer.");
  } catch {
    throw new ConversationError(
      400,
      "Send a valid message, offered answer or carousel product.",
    );
  }
  return "text" in input ? { ...input, text: input.text.trim() } : input;
}

function selectedCarouselProduct(
  conversation: StoredConversation,
  input: ProductChoice,
): { choice: ProductChoice; chosenProductPath?: string } {
  const { carouselId, productId, title, productPath } = input;
  for (const message of conversation.messages) {
    if (message.status !== "complete" || !["assistant", "context"].includes(message.role)) continue;
    for (const part of readStoredParts(message, conversation.origin)) {
      if (part.type !== "products" || part.invocationId !== carouselId ||
          !part.productIds.includes(productId)) continue;
      const reference = part.productRefs?.find((ref) => ref.id === productId);
      if (reference?.productPath && reference.productPath !== productPath)
        throw new ConversationError(409, "This product card has changed. Refresh the product choices and try again.");
      return {
        choice: { carouselId, productId, title, productPath },
        chosenProductPath: reference?.productPath,
      };
    }
  }
  throw new ConversationError(
    409,
    "Choose a product shown in this conversation's carousel.",
  );
}

async function voiceQuestionAnswerReceipt(
  transaction: Prisma.TransactionClient,
  conversation: StoredConversation,
  voiceId: string,
  input: VoiceQuestionAnswerInput,
): Promise<VoiceQuestionAnswerReceipt | null> {
  if (
    !conversation.voiceSessions.some(
      (session) =>
        session.id === voiceId && session.clientId === input.clientId,
    )
  )
    throw new ConversationError(404, "This voice session could not be found.");
  const existing = await transaction.conversationMessage.findUnique({
    where: { id: input.requestId },
  });
  const sameRequest = conversation.messages.find(
    (message) => message.requestId === input.requestId,
  );
  if (!existing && !sameRequest) return null;
  const saved =
    existing?.conversationId === conversation.id &&
    existing.role === "user" &&
    existing.status === "complete" &&
    existing.requestId === input.requestId
      ? readStoredParts(existing, conversation.origin)
      : [];
  const part = saved[0];
  if ("text" in input) {
    if (
      !existing ||
      saved.length !== 1 ||
      part?.type !== "text" ||
      part.text !== input.text ||
      part.voiceInput?.voiceId !== voiceId
    )
      throw new ConversationError(
        400,
        "This request ID was already used for a different message.",
      );
    return {
      created: false,
      messageId: existing.id,
      sequence: existing.sequence,
      question: "",
      answer: part.text,
      customerText: part.text,
    };
  }
  if ("carouselId" in input) {
    const { choice } = selectedCarouselProduct(conversation, input);
    if (
      !existing ||
      saved.length !== 1 ||
      part?.type !== "text" ||
      JSON.stringify(part.productChoice) !==
        JSON.stringify({ ...choice, voiceId })
    )
      throw new ConversationError(
        400,
        "This request ID was already used for a different selection.",
      );
    return {
      created: false,
      messageId: existing.id,
      sequence: existing.sequence,
      question: "",
      answer: part.text,
      productChoice: choice,
    };
  }
  if (
    !existing ||
    saved.length !== 1 ||
    part?.type !== "text" ||
    part.text !== input.answer ||
    part.questionAnswer?.questionId !== input.questionId ||
    part.questionAnswer.voiceId !== voiceId
  )
    throw new ConversationError(
      400,
      "This request ID was already used for a different answer.",
    );
  const question = conversation.messages
    .flatMap((message) => readStoredParts(message, conversation.origin))
    .find(
      (part) =>
        part.type === "question" && part.invocationId === input.questionId,
    );
  if (
    question?.type !== "question" ||
    !isQuestionAnswer(question, input.answer)
  )
    throw new Error("The saved answer has no matching question.");
  return {
    created: false,
    messageId: existing.id,
    sequence: existing.sequence,
    question: question.question,
    answer: part.text,
    ...(question.measurement ? { measurement: question.measurement } : {}),
  };
}

/** Durable receipts remain readable after voice stops; they never authorize another cue. */
export async function findVoiceQuestionAnswer(
  id: string,
  voiceId: string,
  input: VoiceQuestionAnswerInput,
): Promise<VoiceQuestionAnswerReceipt | null> {
  input = validateVoiceQuestionAnswer(id, voiceId, input);
  return voiceQuestionAnswerReceipt(
    prisma,
    await loadConversation(prisma, id),
    voiceId,
    input,
  );
}

/** Persist voice-connected customer input without creating a Terra reply or caption. */
export async function appendVoiceQuestionAnswer(
  id: string,
  voiceId: string,
  input: VoiceQuestionAnswerInput,
): Promise<VoiceQuestionAnswerReceipt> {
  input = validateVoiceQuestionAnswer(id, voiceId, input);
  return withConversationWrite(id, async (transaction) => {
    const conversation = await loadConversation(transaction, id);
    const receipt = await voiceQuestionAnswerReceipt(
      transaction,
      conversation,
      voiceId,
      input,
    );
    if (receipt) return receipt;
    requireActive(conversation);
    const session = conversation.voiceSessions.find(
      (session) => session.id === voiceId,
    )!;
    const now = new Date();
    if (
      session.status !== "active" ||
      session.leaseExpiresAt <= now
    )
      throw new ConversationError(
        409,
        "Voice has ended. Start voice again before choosing an answer.",
      );
    if (
      conversation.pendingRequestId ||
      conversation.messages.some((message) => message.status === "pending")
    )
      throw new ConversationError(
        409,
        "Wait for Roman's current reply before choosing an answer.",
      );
    const choice =
      "carouselId" in input
        ? selectedCarouselProduct(conversation, input).choice
        : undefined;
    const question = latestQuestion(conversationTimeline(conversation));
    if (
      "questionId" in input &&
      (question?.invocationId !== input.questionId ||
        !isQuestionAnswer(question, input.answer))
    )
      throw new ConversationError(
        409,
        "This question is no longer waiting for that answer.",
      );
    const admittedAt = await assertTurnQuota(transaction, id);
    const selected = await transaction.conversation.updateMany({
      where: {
        id,
        status: "active",
        pendingRequestId: null,
        nextSequence: conversation.nextSequence,
      },
      data: { nextSequence: { increment: 1 }, revision: { increment: 1 } },
    });
    if (!selected.count)
      throw new ConversationError(
        409,
        "This question changed while your answer was being saved. Refresh the chat.",
      );
    await transaction.conversationMessage.create({
      data: {
        id: input.requestId,
        conversationId: id,
        requestId: input.requestId,
        sequence: conversation.nextSequence,
        role: "user",
        status: "complete",
        partsJson: JSON.stringify([
          {
            type: "text",
            text:
              "text" in input
                ? input.text
                : "carouselId" in input
                  ? productChoiceText(input)
                  : input.answer,
            ...("carouselId" in input
              ? { productChoice: { ...choice, voiceId } }
              : "text" in input
                ? { voiceInput: { voiceId } }
                : {
                    questionAnswer: { questionId: input.questionId, voiceId },
                  }),
          },
        ]),
        createdAt: admittedAt,
        completedAt: admittedAt,
      },
    });
    return {
      created: true,
      messageId: input.requestId,
      sequence: conversation.nextSequence,
      question: "questionId" in input ? (question?.question ?? "") : "",
      answer:
        "text" in input
          ? input.text
          : "carouselId" in input
            ? productChoiceText(input)
            : input.answer,
      ...(choice ? { productChoice: choice } : {}),
      ...("text" in input ? { customerText: input.text } : {}),
      ...("questionId" in input && question?.measurement
        ? { measurement: question.measurement }
        : {}),
    };
  });
}

export async function getBrowserToolContext(id: string, invocationId: string, claim?: ToolClaim) {
  if (claim) validateClaim(claim);
  const tool = await prisma.toolInvocation.findFirst({
    where: { id: invocationId, conversationId: id },
    select: {
      name: true, argumentsJson: true, claimClientId: true, claimTokenHash: true,
      conversation: { select: { origin: true } },
    },
  });
  if (!tool) throw new ConversationError(404, "This storefront action could not be found.");
  if (claim && !ownsClaim(tool, claim))
    throw new ConversationError(401, "This storefront result belongs to another executor.");
  if (
    !isCartTool(tool.name) &&
    ![
      "navigate",
      "show_view",
      "open_checkout",
      "search_products",
      "get_product",
      "lookup_catalog",
      "apply_measurements",
      "get_product_configuration",
      "configure_product",
      "get_product_guides",
      "discover_guides",
      "get_store_support",
    ].includes(tool.name)
  )
    throw new ConversationError(400, "This invocation is not a browser tool.");
  const call = storedBrowserCall(tool.name, JSON.parse(tool.argumentsJson));
  return { origin: tool.conversation.origin, ...call };
}

export type TurnWriter = <T>(
  work: () => Promise<T>,
  phase: "admission" | "continuation",
) => Promise<T>;

type StartedTurn = {
  snapshot: ConversationSnapshot;
  history: ModelMessage[];
  memory?: ModelMemory;
  origin: string;
  guidePage?: ReturnType<typeof latestProductPage>;
  chosenProductPath?: string;
} & ({ assistantId: null; spend?: never } | { assistantId: string; spend: AdvisorSpendContext });

type ReplyPreparation = Omit<StartedTurn, "snapshot" | "assistantId"> & {
  assistantId: string;
  current: ConversationCurrentState;
  spend: AdvisorSpendContext;
};

type AcceptedTurn = {
  accepted: ConversationTurnAccepted;
  prepare: () => Promise<ReplyPreparation>;
};

type TurnClaim = {
  conversation: Conversation;
  userId: string | null;
  assistantId: string;
  recallSequence: number;
  now: Date;
  spend: AdvisorSpendContext;
  chosenProductPath?: string;
};

async function prepareAdmittedTurn(
  transaction: Prisma.TransactionClient,
  claim: TurnClaim,
): Promise<ReplyPreparation & StartedTurn>;
async function prepareAdmittedTurn(
  transaction: Prisma.TransactionClient,
  claim: TurnClaim,
  includeSnapshot: false,
): Promise<ReplyPreparation>;
async function prepareAdmittedTurn(
  transaction: Prisma.TransactionClient,
  claim: TurnClaim,
  includeSnapshot = true,
): Promise<ReplyPreparation & { snapshot?: ConversationSnapshot }> {
  const { conversation, assistantId, recallSequence, now, chosenProductPath } = claim;
  const { id, origin } = conversation;
  const throughSequence = conversation.nextSequence - 1;
  const [context, visit, checkpoints] = await Promise.all([
    getCurrentContext(id, transaction, { conversation }),
    readGuideProductVisit(transaction, conversation),
    conversation.memoThroughSequence >= 0 ? [] :
      transaction.conversationContext.findMany({ where: { conversationId: id } }).then((rows) =>
        rows.map((row) => parseCheckpoint({ model: row.model, throughSequence: row.throughSequence, input: JSON.parse(row.inputJson) }))),
  ]);
  const [history, publicSnapshot, observation] = await Promise.all([
    readHistoryForModel(transaction, conversation, context, throughSequence, checkpoints, PRIMARY_TEXT_MODEL),
    includeSnapshot ? readSnapshot(transaction, conversation, context) : undefined,
    readMeasurementObservation(transaction, conversation, visit.latestPage, now),
  ]);
  const applicationState = history.at(-1);
  if (applicationState?.source === "application_state" && observation)
    applicationState.measurementObservation = observation;
  return {
    ...(publicSnapshot && { snapshot: publicSnapshot }),
    current: context.current,
    guidePage: visit.page,
    assistantId,
    spend: claim.spend,
    history,
    ...(chosenProductPath ? { chosenProductPath } : {}),
    memory: {
      recall: (input, signal, includeOpening) => recallConversationHistory(id, input, signal, recallSequence, includeOpening),
      memo: parseMemo(JSON.parse(conversation.memoJson)),
      memoThroughSequence: conversation.memoThroughSequence,
      throughSequence,
      checkpoints,
      historyForModel: (model) => model === PRIMARY_TEXT_MODEL ? Promise.resolve(history) :
        readHistoryForModel(prisma, conversation, context, throughSequence, checkpoints, model),
    },
    origin,
  };
}

/** The owning conversation row is already locked. A guard miss has no side effects. */
async function advanceTurnClaim(
  transaction: Prisma.TransactionClient,
  id: string,
  requestId: string,
  slots: 1 | 2,
  validatedSequence?: number,
): Promise<Conversation | undefined> {
  const guard = validatedSequence === undefined
    ? Prisma.sql`
        NOT EXISTS (
          SELECT 1 FROM [dbo].[ConversationMessage] AS m
          WHERE m.[conversationId] = c.[id] AND m.[status] = N'pending'
        )
        AND NOT EXISTS (
          SELECT 1 FROM [dbo].[ConversationMessage] AS m
          WHERE m.[conversationId] = c.[id] AND m.[requestId] = ${requestId} AND m.[role] = N'user'
        )
        AND NOT EXISTS (
          SELECT 1 FROM [dbo].[VoiceSession] AS v
          WHERE v.[conversationId] = c.[id] AND v.[status] IN (N'starting', N'active')
        )
      `
    : Prisma.sql`c.[nextSequence] = ${validatedSequence}`;
  const [claimed] = await transaction.$queryRaw<Conversation[]>`
    UPDATE c SET
      [pendingRequestId] = ${requestId},
      [pendingTurnExpiresAt] = DATEADD(second, ${TURN_LEASE_SECONDS}, SYSUTCDATETIME()),
      [turnCount] = c.[turnCount] + 1,
      [nextSequence] = c.[nextSequence] + ${slots},
      [revision] = c.[revision] + 1,
      [updatedAt] = ${new Date()}
    OUTPUT INSERTED.*
    FROM [dbo].[Conversation] AS c
    WHERE c.[id] = ${id} AND c.[status] = N'active'
      AND c.[pendingRequestId] IS NULL AND ${guard}
  `;
  return claimed;
}

function assertSameTextRequest(partsJson: string, text: string, choice?: ProductChoice) {
  const productChoice = choice && {
    carouselId: choice.carouselId, productId: choice.productId, title: choice.title, productPath: choice.productPath,
  };
  const part = { type: "text", text, ...(productChoice ? { productChoice } : {}) };
  if (partsJson !== JSON.stringify([part]))
    throw new ConversationError(400, "This request ID was already used for a different message.");
}

/** A saturated or locally busy runner may serve an existing receipt without admitting any work. */
export async function replayTextTurn(id: string, input: SendMessageInput): Promise<ConversationSnapshot | null> {
  return prisma.$transaction(async (transaction) => {
    const existing = await transaction.conversationMessage.findUnique({
      where: { conversationId_requestId_role: { conversationId: id, requestId: input.requestId, role: "user" } },
      select: { partsJson: true },
    });
    if (!existing) return null;
    assertSameTextRequest(existing.partsJson, input.text, input.productChoice);
    const conversation = await transaction.conversation.findUniqueOrThrow({ where: { id } });
    requireActive(conversation);
    return readSnapshot(transaction, conversation);
  }, { isolationLevel: "Snapshot" });
}

export function beginTurn(
  id: string,
  input: SendMessageInput,
  voiceId?: string,
  resumeQuestionId?: string,
  speech?: Pick<VoiceTurnPart, "throughSequence" | "offsetMs">,
  write?: TurnWriter,
): Promise<StartedTurn>;
export function beginTurn(
  id: string,
  input: SendMessageInput,
  voiceId: undefined,
  resumeQuestionId: undefined,
  speech: undefined,
  write: TurnWriter,
  fromRevision: number | undefined,
): Promise<StartedTurn | AcceptedTurn>;
export async function beginTurn(
  id: string,
  input: SendMessageInput,
  voiceId?: string,
  resumeQuestionId?: string,
  speech?: Pick<VoiceTurnPart, "throughSequence" | "offsetMs">,
  write: TurnWriter = (work) => work(),
  fromRevision?: number,
): Promise<StartedTurn | AcceptedTurn> {
  if (
    !storedUuidPattern.test(input.requestId) ||
    (!voiceId && !input.text.trim()) ||
    (voiceId !== undefined && !storedUuidPattern.test(voiceId)) ||
    (resumeQuestionId !== undefined &&
      (!voiceId || !storedUuidPattern.test(resumeQuestionId))) ||
    input.text.length > MAX_MESSAGE_LENGTH
  ) {
    throw new ConversationError(
      400,
      "Send a message of up to 4,000 characters with a valid request ID.",
    );
  }
  let selectedProduct: ProductChoice | undefined;
  let voiceTurn: VoiceTurnPart | undefined;
  if (speech !== undefined) {
    try {
      if (!voiceId || resumeQuestionId) throw new Error();
      voiceTurn = parseVoiceTurnPart({ type: "voice_turn", version: 1, voiceId, ...speech });
    } catch {
      throw new ConversationError(400, "Invalid accepted voice turn.");
    }
  }
  if (input.productChoice !== undefined) {
    try {
      selectedProduct = parseProductChoice(input.productChoice);
      if (voiceId || input.text !== productChoiceText(selectedProduct))
        throw new Error();
    } catch {
      throw new ConversationError(
        400,
        "Send a valid carousel choice and its matching message.",
      );
    }
  }
  const canAcknowledgeCompactly = ({ conversation, userId }: TurnClaim) =>
    fromRevision !== undefined && conversation.revision === fromRevision + 1 &&
    userId !== null && !selectedProduct && !conversation.selectedWindowPhotoId;
  // The first sample can load outside the write transaction. If unavailable,
  // only new work is refused below, after existing request IDs are checked.
  const spendSnapshot = await getTextSpendSnapshot().catch((error: unknown) => {
    if (error instanceof ServiceUnavailableError) return null;
    throw error;
  });
  // Bound the wait for a pooled SQL connection separately from transaction work.
  const admitted = await write(() => withConversationWrite(id, async (transaction): Promise<StartedTurn | TurnClaim> => {
    const slots = voiceId ? 1 : 2;
    const userPart: Extract<ConversationPart, { type: "text" }> = { type: "text", text: input.text };
    let chosenProductPath: string | undefined;
    // Ordinary typed text can claim the head without separately probing for
    // duplicates, pending rows or voice. Guard misses retain the exact checks.
    let updated = !voiceId && !selectedProduct
      ? await advanceTurnClaim(transaction, id, input.requestId, slots)
      : undefined;
    if (!updated) {
      await expireVoiceSessions(transaction, id);
      // Voice and explicit card selections can refer to older source rows.
      const detailed = voiceId || selectedProduct ? await loadConversation(transaction, id) : undefined;
      const conversation = detailed ?? await transaction.conversation.findUnique({ where: { id } });
      if (!conversation)
        throw new ConversationError(404, "This chat could not be found. Start a new chat.");
      requireActive(conversation);
      const selection = selectedProduct && detailed
        ? selectedCarouselProduct(detailed, selectedProduct)
        : undefined;
      if (selection) userPart.productChoice = selection.choice;
      if (
        resumeQuestionId !== undefined && detailed &&
        latestQuestion(conversationTimeline(detailed))?.invocationId !==
          resumeQuestionId
      )
        return {
          snapshot: projectSnapshot(detailed),
          assistantId: null,
          history: [],
          origin: conversation.origin,
        };
      const role = voiceId ? "context" : "user";
      const existing = await transaction.conversationMessage.findUnique({
        where: { conversationId_requestId_role: { conversationId: id, requestId: input.requestId, role } },
      });
      if (existing) {
        if (!voiceId) assertSameTextRequest(existing.partsJson, input.text, userPart.productChoice);
        if (voiceId && JSON.stringify(readStoredParts(existing, conversation.origin).find((part) => part.type === "voice_turn")) !== JSON.stringify(voiceTurn))
          throw new ConversationError(400, "This request ID was already used for a different voice turn.");
        return {
          snapshot: detailed ? projectSnapshot(detailed) : await readSnapshot(transaction, conversation),
          assistantId: null,
          history: [],
          origin: conversation.origin,
        };
      }
      if (
        conversation.pendingRequestId ||
        await transaction.conversationMessage.findFirst({
          where: { conversationId: id, status: "pending" },
          select: { id: true },
        })
      ) {
        throw new ConversationError(
          409,
          "Roman is still replying. Wait for that reply before sending another message.",
        );
      }
      const voice = await transaction.voiceSession.findFirst({
        where: { conversationId: id, status: { in: ["starting", "active"] } },
        select: { id: true },
      });
      if (voiceId ? voice?.id !== voiceId : !!voice)
        throw new ConversationError(
          409,
          voiceId
            ? "This voice session has ended."
            : "Switch to text before sending a typed message.",
        );
      chosenProductPath = selection?.chosenProductPath;
      if (voiceId && detailed && !voiceTurn && !resumeQuestionId) {
        // Voice choices are accepted before the advisor starts. Bind only the
        // stored input that owns this exact request and voice session.
        const accepted = detailed.messages.find((message) =>
          message.id === input.requestId &&
          message.requestId === input.requestId &&
          message.role === "user" &&
          message.status === "complete",
        );
        const part = accepted && readStoredParts(accepted, conversation.origin)[0];
        if (part?.type === "text" && part.productChoice?.voiceId === voiceId)
          chosenProductPath = selectedCarouselProduct(detailed, part.productChoice).chosenProductPath;
      }
      if (voiceTurn && detailed) {
        const caption = await transaction.voiceTranscript.findFirst({
          where: { conversationId: id, voiceId, sequence: voiceTurn.throughSequence, role: "user" },
        });
        const previous = detailed.messages.flatMap((message) => readStoredParts(message, conversation.origin))
          .filter((part): part is VoiceTurnPart => part.type === "voice_turn" && part.voiceId === voiceId).at(-1);
        if (!caption || !caption.text.trim() || caption.startMs > voiceTurn.offsetMs ||
          (previous && (voiceTurn.offsetMs <= previous.offsetMs || voiceTurn.throughSequence <= previous.throughSequence)))
          throw new ConversationError(409, "This voice turn has no fresh matching speech.");
      }
      updated = await advanceTurnClaim(transaction, id, input.requestId, slots, conversation.nextSequence);
      if (!updated)
        throw new ConversationError(
          409,
          "Roman is still replying. Wait for that reply before sending another message.",
        );
    }
    const firstSequence = updated.nextSequence - slots;
    const userId = voiceId ? null : randomUUID();
    const assistantId = randomUUID();
    // A replay returns above. A refusal rolls back this new turn claim.
    const { admittedAt: now, ...spend } = await admitAdvisorTurn(transaction, updated.romanProfileId, spendSnapshot);
    await transaction.conversationMessage.createMany({
      data: [
        ...(userId
          ? [
              {
                id: userId,
                conversationId: id,
                requestId: input.requestId,
                sequence: firstSequence,
                role: "user",
                status: "complete",
                partsJson: JSON.stringify([userPart]),
                createdAt: now,
                completedAt: now,
              },
            ]
          : []),
        {
          id: assistantId,
          conversationId: id,
          requestId: input.requestId,
          sequence: updated.nextSequence - 1,
          role: voiceId ? "context" : "assistant",
          status: "pending",
          partsJson: JSON.stringify(
            voiceId ? (voiceTurn ? [voiceTurn] : []) : [{ type: "text", text: "" }],
          ),
          createdAt: now,
        },
      ],
    });
    const claim = {
      conversation: updated,
      userId,
      assistantId,
      recallSequence: voiceTurn?.throughSequence ?? firstSequence,
      now,
      spend,
      chosenProductPath,
    };
    // Gallery and voice evidence also changes independently of the text revision.
    if (voiceId || updated.selectedWindowPhotoId ||
      (updated.galleryOwnerId && !canAcknowledgeCompactly(claim)))
      return prepareAdmittedTurn(transaction, claim);
    return claim;
  }, { maxWait: conversationPoolWaitMs }), "admission");
  if (!("conversation" in admitted)) return admitted;

  const claim = admitted;
  async function prepare<T>(read: (db: Prisma.TransactionClient, claim: TurnClaim) => Promise<T>) {
    const ownsClaim = { id, status: "active", pendingRequestId: input.requestId };
    const prepareCoherently = () => write(() => prisma.$transaction(async (transaction) => {
      const conversation = await transaction.conversation.findFirst({ where: ownsClaim });
      if (!conversation) throw new ConversationError(409, "This reply is no longer pending.");
      return read(transaction, { ...claim, conversation });
    }, { isolationLevel: "Snapshot", maxWait: conversationPoolWaitMs }), "continuation");
    try {
      // Gallery state can change without advancing the durable chat revision.
      if (claim.conversation.galleryOwnerId) return await prepareCoherently();
      const prepared = await read(prisma, claim);
      const unchanged = await prisma.conversation.findFirst({
        where: { ...ownsClaim, revision: claim.conversation.revision },
        select: { id: true },
      });
      if (unchanged) return prepared;

      // Rebuild from a coherent head once if the optimistic read overlapped a write.
      return await prepareCoherently();
    } catch (error) {
      // Never retry the committed claim. Close out this exact undispatched reply.
      await write(() => finishTurn(id, claim.assistantId, {
        text: "",
        status: "failed",
        error: "Roman could not finish this reply. Please send another message to continue.",
      }), "continuation");
      throw error;
    }
  }

  const { conversation, userId, assistantId, now } = claim;
  if (fromRevision === undefined || !userId || !canAcknowledgeCompactly(claim))
    return prepare((db, claim) => prepareAdmittedTurn(db, claim));

  // Append the exact committed receipts. Older or complex clients still get
  // the authoritative snapshot and do not need to interpret partial state.
  const end = conversation.nextSequence;
  const start = end - 2;
  const createdAt = now.toISOString();
  return {
    accepted: {
      kind: "turnAccepted", id, requestId: input.requestId, assistantId,
      fromRevision, revision: conversation.revision, streamRevision: 0,
      history: { start, end, before: start || null, entries: [
        { sequence: start, message: { id: userId, requestId: input.requestId,
          role: "user", status: "complete", parts: [{ type: "text", text: input.text }], createdAt } },
        { sequence: start + 1, message: { id: assistantId,
          role: "assistant", status: "pending", parts: [{ type: "text", text: "" }], createdAt } },
      ] },
    },
    prepare: () => prepare((db, claim) => prepareAdmittedTurn(db, claim, false)),
  };
}

function validateLibraryMeasurementSource(
  conversation: StoredConversation,
  assistantId: string,
  sourceCallId: string | undefined,
  productPath: string,
  bound: BoundLibrarySource,
): void {
  const source = parseLibrarySourceReceipt(bound.source);
  const page = latestProductPage(pageObservations(conversation));
  const cached = readBoundLibrarySource(
    conversation.id,
    conversation.origin,
    page,
  );
  if (
    Object.keys(bound).length !== 3 ||
    bound.productPath !== productPath ||
    sourceCallId !== source.sourceCallId
  )
    throw new ConversationError(
      400,
      "The library measurement source is no longer valid for this product.",
    );
  if (!page || page.productPath !== productPath || page.pageId !== bound.pageId)
    throw new StaleMeasurementGuideError("product_visit_changed", "The library measurement source is no longer valid for this product.");
  if (!cached)
    throw new StaleMeasurementGuideError("guide_unavailable", "The bound measuring guide is no longer available.");
  if (JSON.stringify(cached) !== JSON.stringify(bound))
    throw new ConversationError(400, "The library measurement source is no longer valid for this product.");
  verifiedLibrarySource(conversation, assistantId, source);
}

function verifiedLibrarySource(
  conversation: StoredConversation,
  assistantId: string,
  source: LibrarySourceReceipt,
): GuideLibraryResult {
  const original = conversation.messages.find(
    (message) => message.id === source.sourceAssistantId,
  );
  const tool = conversation.toolInvocations.find(
    (entry) =>
      entry.assistantId === source.sourceAssistantId &&
      entry.providerCallId === source.sourceCallId &&
      entry.name === "discover_guides" &&
      entry.status === "complete" &&
      !entry.error &&
      entry.resultJson,
  );
  if (
    !tool?.resultJson ||
    !original ||
    (original.id !== assistantId && original.status !== "complete") ||
    !["assistant", "context"].includes(original.role)
  )
    throw new ConversationError(400, "A verified library source is required.");
  const found = parseGuideLibraryResult(
    JSON.parse(tool.resultJson),
    conversation.origin,
  );
  if (
    found.library !== source.library ||
    found.pagePath !== source.pagePath ||
    parseGuideLibraryCall(JSON.parse(tool.argumentsJson)).library !==
      source.library ||
    source.guideIds.some((id) => !found.guides.some((guide) => guide.id === id))
  )
    throw new ConversationError(
      400,
      "The library source belongs to another discovery.",
    );
  return found;
}

function guideSourceResult(
  conversation: StoredConversation,
  assistantId: string,
  sourceCallId: string | undefined,
  productPath: string,
  cached?: CachedGuideSource,
): ProductGuidesResult {
  const eligible = (tool: StoredTool) =>
    tool.providerCallId === sourceCallId &&
    tool.name === "get_product_guides" &&
    tool.status === "complete" &&
    !tool.error &&
    !!tool.resultJson;
  let source = conversation.toolInvocations.find(
    (tool) => tool.assistantId === assistantId && eligible(tool),
  );
  let cachedKinds: CachedGuideSource["kinds"] | undefined;
  if (!source && cached) {
    const original = conversation.messages.find(
      (message) => message.id === cached.sourceAssistantId,
    );
    if (
      cached.sourceCallId !== sourceCallId ||
      cached.productPath !== productPath ||
      !Number.isFinite(cached.expiresAt) ||
      !Array.isArray(cached.kinds) ||
      !cached.kinds.length ||
      cached.kinds.length > 2 ||
      new Set(cached.kinds).size !== cached.kinds.length ||
      cached.kinds.some((kind) => kind !== "measuring" && kind !== "fitting") ||
      !original ||
      original.status !== "complete" ||
      !["assistant", "context"].includes(original.role)
    )
      throw new ConversationError(400, "The cached guide source is no longer valid for this product.");
    if (cached.expiresAt <= Date.now())
      throw new StaleMeasurementGuideError("guide_unavailable", "The cached measuring guide has expired.");
    if (
      latestProductPage(pageObservations(conversation))?.productPath !==
        productPath ||
      conversation.messages.some(
        (message) =>
          message.sequence > original.sequence &&
          message.role === "context" &&
          message.status === "complete" &&
          readStoredParts(message, conversation.origin).some(
            (part) =>
              (part.type === "page_view" || part.type === "navigation") &&
              productPagePath(part.path) !== productPath,
          ),
      )
    )
      throw new StaleMeasurementGuideError(
        "product_visit_changed",
        "The cached guide source is no longer valid for this product.",
      );
    source = conversation.toolInvocations.find(
      (tool) => tool.assistantId === cached.sourceAssistantId && eligible(tool),
    );
    cachedKinds = cached.kinds;
  }
  if (!source?.resultJson)
    throw new ConversationError(
      400,
      "A verified product-guide source is required.",
    );
  const found = parseProductGuidesResult(
    JSON.parse(source.resultJson),
    conversation.origin,
  );
  if (
    found.status !== "found" ||
    found.productPath !== productPath ||
    parseProductGuidesCall(JSON.parse(source.argumentsJson)).productPath !==
      productPath ||
    cachedKinds?.some(
      (kind) => !found.guides.some((guide) => guide.kind === kind),
    )
  )
    throw new ConversationError(
      400,
      "The guide source belongs to another product or guide kind.",
    );
  return cachedKinds
    ? {
        ...found,
        guides: found.guides.filter((guide) =>
          cachedKinds.includes(guide.kind),
        ),
      }
    : found;
}

export async function finishTurn(
  id: string,
  assistantId: string,
  result: {
    requestId?: string;
    text: string;
    status: "complete" | "failed" | "cancelled";
    error?: string;
    model?: string;
    serviceTier?: string;
    voiceId?: string;
    presentation?: ProductPresentation;
    questionPresentation?: QuestionPresentation;
    photoPresentation?: WindowPresentation;
    cachedGuideSource?: CachedGuideSource;
    memoryUpdate?: MemoryUpdate;
    memoCheckpoint?: number;
    contextCheckpoint?: ContextCheckpoint;
    requestedModel?: string;
    resumeQuestionId?: string;
  },
): Promise<boolean> {
  return withConversationWrite(id, async (transaction, liveTurn) => {
    const conversation = await transaction.conversation.findUnique({ where: { id } });
    if (!conversation)
      throw new ConversationError(404, "This chat could not be found. Start a new chat.");
    if (conversation.status !== "active" || !liveTurn) return false;
    const message = await transaction.conversationMessage.findFirst({
      where: {
        id: assistantId,
        conversationId: id,
        ...(result.requestId === undefined ? {} : { requestId: result.requestId }),
        role: { in: ["assistant", "context"] },
        status: "pending",
      },
    });
    if (!message) return false;
    if (message.requestId !== conversation.pendingRequestId) return false;
    // Only a resumed voice question or a numeric guide needs historical evidence.
    const resumeConversation = result.resumeQuestionId !== undefined
      ? await loadConversation(transaction, id)
      : undefined;
    const staleResume =
      resumeConversation !== undefined &&
      (latestQuestion(conversationTimeline(resumeConversation))?.invocationId !==
        result.resumeQuestionId ||
        !resumeConversation.voiceSessions.some(
          (session) =>
            session.id === result.voiceId &&
            ["starting", "active"].includes(session.status) &&
            session.leaseExpiresAt > new Date(),
        ));
    // A customer answer or departure while guides are being read wins over a
    // startup refresh. Retire its pending row without reviving the old input.
    if (staleResume)
      result = { text: "", status: "cancelled", model: result.model };
    if (result.status === "cancelled" && message.role !== "context")
      throw new ConversationError(400, "Only voice work can be cancelled.");
    // Cancelling ordinary voice work is expected bookkeeping, not a failed
    // spoken reply. Retain a warning only when a claimed action has no confirmed
    // outcome, including tools already failed by the browser waiter's abort.
    const interruptedAction =
      result.status === "cancelled" &&
      (await transaction.toolInvocation.findMany({
        where: { conversationId: id, assistantId, claimTokenHash: { not: null }, status: { in: ["running", "failed"] } },
        select: { name: true },
      })).some((tool) => tool.name === "navigate" || requiresDurableReceipt(tool.name));
    const status =
      result.status === "cancelled"
        ? interruptedAction
          ? "failed"
          : "complete"
        : result.status;
    const error =
      result.status === "cancelled"
        ? interruptedAction
          ? "The storefront action was not confirmed. Check the page or cart before repeating it."
          : null
        : (result.error ?? null);
    const content: ConversationPart[] =
      message.role === "context"
        ? readStoredParts(message, conversation.origin).filter((part) => part.type === "voice_turn")
        : !result.text ? []
        : [{ type: "text", text: result.text }];
    if (
      result.voiceId !== undefined &&
      (message.role !== "context" ||
        !await transaction.voiceSession.findFirst({
          where: { id: result.voiceId, conversationId: id },
          select: { id: true },
        }))
    )
      throw new ConversationError(400, "Invalid voice presentation owner.");
    let selectedQuestion: QuestionSelection | undefined;
    let selectedPhotos: PhotoPresentation | null = null;
    let uploadPhotoIds: string[] | undefined;
    const selectedProducts = result.status === "complete" && result.presentation
      ? await validateProductPresentation(transaction, {
          conversationId: id,
          assistantId,
          presentation: result.presentation,
          questionCallId: result.questionPresentation?.callId,
        })
      : undefined;
    if (result.status === "complete" && result.questionPresentation) {
      const selected = result.questionPresentation;
      let selection;
      try {
        selection = parseQuestionSelection({
          question: selected.question,
          answers: selected.answers,
          ...(selected.navigationActions ? { navigationActions: selected.navigationActions } : {}),
          ...(selected.measurement !== undefined
            ? { measurement: selected.measurement }
            : {}),
        });
      } catch {
        throw new ConversationError(400, "Invalid question selection.");
      }
      if (
        typeof selected.callId !== "string" ||
        !selected.callId ||
        selected.callId.length > 200
      )
        throw new ConversationError(
          400,
          "Invalid question presentation call ID.",
        );
      if (selection.measurement) {
        const guideConversation = resumeConversation ?? await loadConversation(transaction, id);
        if (selected.librarySource)
          validateLibraryMeasurementSource(
            guideConversation,
            assistantId,
            selected.sourceCallId,
            selection.measurement.productPath,
            selected.librarySource,
          );
        else {
          const source = guideSourceResult(
            guideConversation,
            assistantId,
            selected.sourceCallId,
            selection.measurement.productPath,
            result.cachedGuideSource,
          );
          if (!source.guides.some((guide) => guide.kind === "measuring"))
            throw new ConversationError(
              400,
              "A numeric measurement needs a verified measuring guide.",
            );
        }
      } else if (
        selected.sourceCallId !== undefined ||
        selected.librarySource !== undefined
      )
        throw new ConversationError(400, "Unexpected question source.");
      selectedQuestion = selection;
    }
    if (result.status === "complete" && result.photoPresentation) {
      const { callId, ...selection } = result.photoPresentation;
      if (
        !visualizationsEnabled(conversation.shop) ||
        typeof callId !== "string" ||
        !callId ||
        callId.length > 200 ||
        result.presentation ||
        result.resumeQuestionId
      )
        throw new ConversationError(400, "Invalid photo presentation owner.");
      try {
        selectedPhotos = parsePhotoPresentation(selection);
      } catch {
        throw new ConversationError(400, "Invalid photo presentation.");
      }
      if (result.questionPresentation && (
        selectedPhotos?.kind !== "windows" ||
        selectedPhotos.purpose !== "reference" ||
        !selectedQuestion ||
        selectedQuestion.measurement ||
        result.questionPresentation.callId !== callId
      ))
        throw new ConversationError(400, "Only reference photos may share a clarification question from the same terminal call.");
      if (selectedPhotos?.kind === "upload") {
        // A persisted picker shows the uploads available when it was offered,
        // rather than acquiring later additions each time history is rendered.
        const photos = conversation.galleryOwnerId ? await transaction.windowPhoto.findMany({
          where: { ownerId: conversation.galleryOwnerId, uploadStatus: "ready", deletedAt: null, ...unexpiredMedia() },
          select: { id: true },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: MAX_GALLERY_PHOTOS,
        }) : [];
        uploadPhotoIds = photos.map((photo) => photo.id);
      }
      if (selectedPhotos?.kind === "windows") {
        if (!conversation.galleryOwnerId)
          throw new ConversationError(400, "A linked Gallery is required to display saved photos.");
        const verified = new Set<string>(
          conversation.selectedWindowPhotoId
            ? [conversation.selectedWindowPhotoId]
            : [],
        );
        const receipts = await transaction.toolInvocation.findMany({
          where: { conversationId: id, assistantId, name: "list_windows", status: "complete" },
          select: { resultJson: true },
        });
        for (const tool of receipts) {
          if (!tool.resultJson) continue;
          const output = JSON.parse(tool.resultJson) as {
            windows?: { id: string }[];
          };
          for (const photo of output.windows ?? []) verified.add(photo.id);
        }
        if (selectedPhotos.windowIds.some((id) => !verified.has(id)))
          throw new ConversationError(
            400,
            "Photo choices need current-turn saved-window evidence.",
          );
        const count = await transaction.windowPhoto.count({
          where: {
            id: { in: selectedPhotos.windowIds },
            ownerId: conversation.galleryOwnerId,
            uploadStatus: "ready",
            deletedAt: null,
          },
        });
        if (count !== selectedPhotos.windowIds.length)
          throw new ConversationError(
            400,
            "A selected window photo is no longer available.",
          );
      }
    }
    // Validate every response part before writing any projection. They share
    // a provider call, but retain the historical separate durable widget records.
    if (selectedProducts) {
      const childCallId = `roman:products:${createHash("sha256")
        .update(JSON.stringify([assistantId, selectedProducts.callId]))
        .digest("hex")}`;
      const presentation = await transaction.toolInvocation.create({
        data: {
          id: randomUUID(),
          conversationId: id,
          assistantId,
          providerCallId: childCallId,
          name: "show_products",
          argumentsJson: JSON.stringify({
            productIds: selectedProducts.productIds,
          }),
          productIdsJson: JSON.stringify(selectedProducts.productIds),
          status: "complete",
          completedAt: new Date(),
        },
      });
      content.push({
        type: "products",
        version: 1,
        invocationId: presentation.id,
        productIds: selectedProducts.productIds,
        productRefs: selectedProducts.productRefs,
        ...(message.role === "context" && result.voiceId
          ? {
              voiceReply: {
                voiceId: result.voiceId,
                afterSequence: conversation.nextSequence,
              },
            }
          : {}),
      });
    }
    if (selectedQuestion && result.questionPresentation) {
      const selection = selectedQuestion;
      const selected = result.questionPresentation;
      const presentation = await transaction.toolInvocation.create({
        data: {
          id: randomUUID(),
          conversationId: id,
          assistantId,
          providerCallId: selected.callId,
          name: selection.measurement ? "ask_measurement" : "ask_question",
          argumentsJson: JSON.stringify({
            ...selection,
            ...(selection.measurement
              ? {
                  sourceCallId: selected.sourceCallId,
                  ...(selected.librarySource
                    ? { librarySource: selected.librarySource }
                    : {}),
                }
              : {}),
          }),
          status: "complete",
          completedAt: new Date(),
        },
      });
      content.push(
        parseQuestionPart({
          type: "question",
          version: 1,
          invocationId: presentation.id,
          ...selection,
          ...(message.role === "context" && result.voiceId
            ? {
                voiceReply: {
                  voiceId: result.voiceId,
                  afterSequence: conversation.nextSequence,
                },
              }
            : {}),
        }),
      );
    }
    if (selectedPhotos && result.photoPresentation) {
      const childCallId = `roman:photos:${createHash("sha256")
        .update(JSON.stringify([assistantId, result.photoPresentation.callId]))
        .digest("hex")}`;
      await transaction.toolInvocation.create({
        data: {
          id: randomUUID(),
          conversationId: id,
          assistantId,
          providerCallId: childCallId,
          name:
            selectedPhotos.kind === "windows"
              ? "show_windows"
              : "request_photo",
          argumentsJson: JSON.stringify(selectedPhotos),
          status: "complete",
          completedAt: new Date(),
        },
      });
      content.push({
        type: "media", version: 1, ...selectedPhotos,
        ...(selectedPhotos.kind === "upload" ? { windowIds: uploadPhotoIds } : {}),
        ...(message.role === "context" && result.voiceId
          ? {
              voiceReply: {
                voiceId: result.voiceId,
                afterSequence: conversation.nextSequence,
              },
            }
          : {}),
      });
    }
    const finished = await transaction.conversationMessage.updateMany({
      where: { id: assistantId, conversationId: id, status: "pending" },
      data: {
        status,
        streamStateJson: null,
        partsJson: JSON.stringify(content),
        model: result.model,
        serviceTier: result.serviceTier,
        error,
        completedAt: new Date(),
      },
    });
    if (finished.count) {
      const nextMemo =
        result.status === "complete"
          ? applyMemoryUpdate(
              parseMemo(JSON.parse(conversation.memoJson)),
              parseMemoryUpdate(result.memoryUpdate),
            )
          : undefined;
      const memoCheckpoint = result.status === "complete" && result.resumeQuestionId === undefined
        ? result.memoCheckpoint : undefined;
      if (memoCheckpoint !== undefined &&
          (!Number.isSafeInteger(memoCheckpoint) || memoCheckpoint !== message.sequence ||
            conversation.pendingRequestId !== message.requestId))
        throw new ConversationError(400, "Invalid reviewed memory checkpoint.");
      if (memoCheckpoint !== undefined) {
        await transaction.conversationContext.deleteMany({ where: { conversationId: id } });
      } else if (result.status === "complete" && result.contextCheckpoint) {
        const checkpoint = parseCheckpoint(result.contextCheckpoint);
        if (
          checkpoint.model !== (result.requestedModel ?? result.model) ||
          checkpoint.throughSequence >= conversation.nextSequence
        )
          throw new ConversationError(400, "Invalid context checkpoint owner.");
        const existing = await transaction.conversationContext.findUnique({
          where: {
            conversationId_model: {
              conversationId: id,
              model: checkpoint.model,
            },
          },
        });
        if (!existing || existing.throughSequence <= checkpoint.throughSequence)
          await transaction.conversationContext.upsert({
            where: {
              conversationId_model: {
                conversationId: id,
                model: checkpoint.model,
              },
            },
            create: {
              conversationId: id,
              model: checkpoint.model,
              throughSequence: checkpoint.throughSequence,
              inputJson: JSON.stringify(checkpoint.input),
            },
            update: {
              throughSequence: checkpoint.throughSequence,
              inputJson: JSON.stringify(checkpoint.input),
            },
          });
      }
      await transaction.conversation.updateMany({
        where: { id, pendingRequestId: message.requestId },
        data: {
          pendingRequestId: null,
          pendingTurnExpiresAt: null,
          revision: { increment: 1 },
          ...(nextMemo ? { memoJson: JSON.stringify(nextMemo) } : {}),
          ...(memoCheckpoint !== undefined ? { memoThroughSequence: memoCheckpoint } : {}),
        },
      });
      await failToolInvocations(
        transaction,
        { conversationId: id, assistantId },
        "The reply ended before this storefront action completed.",
      );
    }
    return !!finished.count && !staleResume;
  });
}

export const TURN_LEASE_SECONDS = 30;

/** An admitted request has one owner for its lifetime and is never restarted. */
export async function renewTurnLease(id: string, requestId: string): Promise<boolean> {
  const updated = await prisma.$executeRaw`
    UPDATE [dbo].[Conversation]
    SET [pendingTurnExpiresAt] = DATEADD(second, ${TURN_LEASE_SECONDS}, SYSUTCDATETIME())
    WHERE [id] = ${id} AND [status] = N'active' AND [pendingRequestId] = ${requestId}
      AND [pendingTurnExpiresAt] > SYSUTCDATETIME()
  `;
  return updated === 1;
}

function abandonedReplies(transaction: Pick<Prisma.TransactionClient, "$queryRaw">, id: string) {
  return transaction.$queryRaw<{ id: string; requestId: string }[]>`SELECT m.[id], m.[requestId]
    FROM [dbo].[ConversationMessage] AS m
    JOIN [dbo].[Conversation] AS c ON c.[id] = m.[conversationId]
    WHERE c.[id] = ${id} AND m.[role] IN (N'assistant', N'context') AND m.[status] = N'pending'
      AND (c.[pendingRequestId] IS NULL OR c.[pendingRequestId] <> m.[requestId]
        OR c.[pendingTurnExpiresAt] IS NULL OR c.[pendingTurnExpiresAt] <= SYSUTCDATETIME())
  `;
}

export async function failPending(id: string): Promise<boolean> {
  if (!(await abandonedReplies(prisma, id)).length) return false;
  return withConversationWrite(id, async (transaction) => {
    const abandoned = await abandonedReplies(transaction, id);
    if (!abandoned.length) return false;
    await transaction.conversationMessage.updateMany({
      where: {
        conversationId: id,
        id: { in: abandoned.map((message) => message.id) }, status: "pending",
      },
      data: {
        status: "failed",
        streamStateJson: null,
        error:
          "The server restarted before this reply finished. Please send your message again.",
        completedAt: new Date(),
      },
    });
    await transaction.conversation.updateMany({
      where: {
        id,
        pendingRequestId: { in: abandoned.map((message) => message.requestId) },
      },
      data: { pendingRequestId: null, pendingTurnExpiresAt: null },
    });
    // Recovered historical rows still change the displayed snapshot when a
    // newer request owns pendingRequestId (or a prior shutdown cleared it).
    await transaction.conversation.update({
      where: { id },
      data: { revision: { increment: 1 } },
    });
    await failToolInvocations(
      transaction,
      {
        conversationId: id,
        assistantId: { in: abandoned.map((message) => message.id) },
      },
      "The server restarted before this storefront action completed.",
    );
    return true;
  });
}

export async function appendJourney(
  id: string,
  input: JourneyInput,
): Promise<{ snapshot: ConversationSnapshot; observation: JourneyInput | null }> {
  const occurredAt = Date.parse(input.occurredAt);
  if (
    !storedUuidPattern.test(input.requestId) || typeof input.title !== "string" ||
    !input.title.trim() || input.title.length > 200 || !Number.isFinite(occurredAt) ||
    occurredAt > Date.now() + 5 * 60 * 1000 || occurredAt < Date.now() - credentialLifetimeMs
  ) throw new ConversationError(400, "Send a valid recent page view with a title of up to 200 characters.");
  const page = storefrontPageObservation(input.path);
  if (!page)
    throw new ConversationError(400, "This page is not a safe storefront destination.");
  const observation: JourneyInput = {
    ...page,
    requestId: input.requestId,
    occurredAt: new Date(occurredAt).toISOString(),
  };
  const partsJson = JSON.stringify([{
    type: "page_view",
    version: 1,
    title: observation.title,
    path: observation.path,
    occurredAt: observation.occurredAt,
  }]);
  const recorded = await withConversationWrite(id, async (tx) => {
    const conversation = await tx.conversation.findUnique({ where: { id } });
    if (!conversation)
      throw new ConversationError(404, "This chat could not be found. Start a new chat.");
    requireActive(conversation);
    const existing = await tx.conversationMessage.findUnique({
      where: { conversationId_requestId_role: { conversationId: id, requestId: input.requestId, role: "context" } },
      select: { partsJson: true },
    });
    if (existing) {
      const [previous] = JSON.parse(existing.partsJson) as ConversationPart[];
      // Old rows used caller-supplied titles. Path and time still identify the same observation.
      if (previous?.type !== "page_view" || previous.path !== observation.path ||
          previous.occurredAt !== observation.occurredAt)
        throw new ConversationError(400, "This journey request ID already has different data.");
      return false;
    }
    if (conversation.journeyEventCount >= maxJourneyEventsPerChat)
      throw new ConversationError(429, "This chat has reached its page-history limit.");

    await lockSqlResource(tx, `RomanJourney:${conversation.shop}`);
    const shopperScope = `profile:${conversation.romanProfileId ?? id}`;
    const shopScope = `shop:${conversation.shop}`;
    // Hold the shop lock while reserving both short rate windows and inserting the event.
    const budgets = await tx.$queryRaw<{ scope: string; events: number }[]>`
      DECLARE @now DATETIME2 = SYSUTCDATETIME();
      DECLARE @scopes TABLE ([scope] NVARCHAR(300) PRIMARY KEY);
      INSERT INTO @scopes ([scope]) VALUES (${shopperScope}), (${shopScope});
      INSERT INTO [dbo].[ConversationJourneyBudget] ([scope], [windowStartedAt], [events])
        SELECT s.[scope], @now, 0 FROM @scopes AS s WHERE NOT EXISTS (
          SELECT 1 FROM [dbo].[ConversationJourneyBudget] AS b WHERE b.[scope] = s.[scope]
        );
      UPDATE b SET
        [events] = CASE WHEN b.[windowStartedAt] <= DATEADD(minute, -1, @now) THEN 1 ELSE b.[events] + 1 END,
        [windowStartedAt] = CASE WHEN b.[windowStartedAt] <= DATEADD(minute, -1, @now) THEN @now ELSE b.[windowStartedAt] END
      OUTPUT inserted.[scope], inserted.[events]
      FROM [dbo].[ConversationJourneyBudget] AS b JOIN @scopes AS s ON s.[scope] = b.[scope];
    `;
    if (budgets.length !== 2) throw new Error("Could not reserve storefront page history capacity.");
    if (budgets.some(({ scope, events }) => events > (scope === shopperScope
      ? shopperJourneyEventsPerMinute : shopJourneyEventsPerMinute)))
      throw new ConversationError(429, "Roman has reached its page-history rate limit.");

    await tx.conversation.update({
      where: { id },
      data: {
        nextSequence: { increment: 1 },
        revision: { increment: 1 },
        journeyEventCount: { increment: 1 },
      },
    });
    await tx.conversationMessage.create({
      data: {
        id: randomUUID(),
        conversationId: id,
        requestId: input.requestId,
        sequence: conversation.nextSequence,
        role: "context",
        status: "complete",
        partsJson,
        completedAt: new Date(),
      },
    });
    return true;
  });
  return { snapshot: await getSnapshot(id), observation: recorded ? observation : null };
}

export async function endConversation(
  id: string,
): Promise<ConversationSnapshot> {
  await withConversationWrite(id, async (transaction) => {
    const conversation = await transaction.conversation.findUnique({
      where: { id },
      select: { status: true, credentialExpiresAt: true },
    });
    if (!conversation) throw new ConversationError(404, "This conversation could not be found.");
    if (conversation.status === "ended") return;
    const expiresAt = new Date(Math.min(conversation.credentialExpiresAt.getTime(), Date.now() + endedCredentialGraceMs));
    await transaction.conversation.update({
      where: { id },
      data: {
        status: "ended",
        credentialExpiresAt: expiresAt,
        pendingRequestId: null,
        pendingTurnExpiresAt: null,
        revision: { increment: 1 },
      },
    });
    await transaction.conversationMessage.updateMany({
      where: { conversationId: id, status: "pending" },
      data: {
        status: "failed",
        streamStateJson: null,
        error: "The conversation ended before this reply completed.",
        completedAt: new Date(),
      },
    });
    await failToolInvocations(
      transaction,
      { conversationId: id },
      "The conversation ended before this storefront action completed.",
    );
    await closeConversationVoiceSessions(transaction, id);
  });
  return getSnapshot(id);
}

function pendingAssistant(
  conversation: Conversation & Pick<StoredConversation, "messages">,
  assistantId: string,
  liveTurn: boolean,
): StoredMessage {
  requireActive(conversation);
  const assistant = conversation.messages.find(
    (message) =>
      message.id === assistantId &&
      ["assistant", "context"].includes(message.role) &&
      message.status === "pending" &&
      message.requestId === conversation.pendingRequestId,
  );
  if (!assistant || !liveTurn)
    throw new ConversationError(
      409,
      "This reply is no longer waiting for a catalog result.",
    );
  return assistant;
}

function invocation(
  conversation: StoredConversation,
  invocationId: string,
): StoredTool {
  const tool = conversation.toolInvocations.find(
    (entry) => entry.id === invocationId,
  );
  if (!tool)
    throw new ConversationError(
      404,
      "This storefront action could not be found.",
    );
  return tool;
}

function validateClaim(claim: ToolClaim) {
  if (
    Object.keys(claim).length !== 2 ||
    !storedUuidPattern.test(claim.clientId) ||
    !/^[A-Za-z0-9_-]{43}$/.test(claim.claimToken)
  )
    throw new ConversationError(400, "Send a valid catalog executor claim.");
}

function ownsClaim(tool: Pick<StoredTool, "claimClientId" | "claimTokenHash">, claim: ToolClaim): boolean {
  const expected = Buffer.from(tool.claimTokenHash ?? "0".repeat(64), "hex");
  const supplied = Buffer.from(tokenHash(claim.claimToken), "hex");
  return (
    tool.claimClientId === claim.clientId &&
    expected.length === supplied.length &&
    timingSafeEqual(expected, supplied)
  );
}

export async function createToolInvocation(
  id: string,
  assistantId: string,
  input: {
    providerCallId: string;
    name: BrowserToolName;
    arguments: Record<string, unknown>;
  },
): Promise<BrowserToolInvocation> {
  if (!input.providerCallId || input.providerCallId.length > 200)
    throw new ConversationError(400, "Invalid storefront call ID.");
  let call: ReturnType<typeof storedBrowserCall> | undefined;
  let measurements: ReturnType<typeof parseApplyMeasurementsCall> | undefined;
  try {
    if (input.name === "apply_measurements" && !("draft" in input.arguments))
      measurements = parseApplyMeasurementsCall(input.arguments);
    else
      call = storedBrowserCall(input.name, input.arguments);
  } catch {
    throw new ConversationError(400, "Invalid storefront tool arguments.");
  }
  return withConversationWrite(id, async (transaction, liveTurn) => {
    const conversation = await transaction.conversation.findUnique({
      where: { id },
      include: { messages: { where: { id: assistantId } } },
    });
    if (!conversation)
      throw new ConversationError(404, "This chat could not be found. Start a new chat.");
    pendingAssistant(conversation, assistantId, liveTurn);
    const existing = await transaction.toolInvocation.findUnique({
      where: { conversationId_providerCallId: { conversationId: id, providerCallId: input.providerCallId } },
    });
    if (existing) {
      if (existing.assistantId !== assistantId || existing.name !== input.name)
        throw new ConversationError(400, "This storefront call ID already has a different request.");
      let matches = existing.argumentsJson === JSON.stringify(call?.arguments);
      if (measurements) {
        const { productPath, readings } = measurements;
        const saved = parseApplyMeasurementsCommand(JSON.parse(existing.argumentsJson));
        matches = saved.productPath === productPath && (readings
          ? readings.width === saved.draft.width &&
            readings.height === saved.draft.height &&
            readings.unit === saved.draft.unit &&
            readings.mount === saved.draft.mount
          : (await readDraft(transaction, id, productPath))?.updatedAt === saved.draft.updatedAt);
      }
      if (!matches)
        throw new ConversationError(
          400,
          "This storefront call ID already has different arguments.",
        );
      if (existing.status !== "pending" && existing.status !== "running")
        throw new ConversationError(
          409,
          "This storefront action has already finished.",
        );
      return toolSnapshot(existing);
    }
    if (
      await transaction.toolInvocation.count({ where: { conversationId: id, assistantId } }) >= MAX_TURN_TOOL_CALLS
    )
      throw new ConversationError(
        429,
        "This reply has reached its storefront action limit.",
      );
    // Save and reserve the exact browser command together. Native entry follows
    // later, and the claim verifies the draft has not changed in the meantime.
    if (measurements) {
      const { productPath, readings } = measurements;
      const draft = readings
        ? await writeDraft(transaction, id, { productPath, kind: "order", ...readings })
        : await readDraft(transaction, id, productPath);
      if (!draft || draft.kind !== "order")
        throw new ConversationError(409, "Save explicit order dimensions before applying measurements.");
      call = { name: "apply_measurements", arguments: { productPath, draft } };
    }
    if (!call) throw new ConversationError(400, "Invalid storefront tool arguments.");
    const tool = await transaction.toolInvocation.create({
      data: {
        id: randomUUID(),
        conversationId: id,
        assistantId,
        providerCallId: input.providerCallId,
        name: call.name,
        argumentsJson: JSON.stringify(call.arguments),
      },
    });
    await transaction.conversation.update({
      where: { id },
      data: { revision: { increment: 1 } },
    });
    return toolSnapshot(tool);
  });
}

export async function claimToolInvocation(
  id: string,
  invocationId: string,
  claim: ToolClaim,
): Promise<{ claimed: boolean }> {
  validateClaim(claim);
  return withConversationWrite(id, async (transaction, liveTurn) => {
    const conversation = await loadConversation(transaction, id);
    requireActive(conversation);
    const tool = invocation(conversation, invocationId);
    if (tool.status !== "pending" && tool.status !== "running")
      return { claimed: false };
    pendingAssistant(conversation, tool.assistantId, liveTurn);
    if (tool.status === "running") {
      if (!ownsClaim(tool, claim)) return { claimed: false };
    }
    if (tool.name === "apply_measurements") {
      const command = parseApplyMeasurementsCommand(
        JSON.parse(tool.argumentsJson),
      );
      const draft = await transaction.measurementDraft.findUnique({
        where: {
          conversationId_productPath: {
            conversationId: id,
            productPath: command.productPath,
          },
        },
      });
      if (
        !draft ||
        draft.updatedAt.toISOString() !== command.draft.updatedAt ||
        draft.width !== command.draft.width ||
        draft.height !== command.draft.height ||
        draft.unit !== command.draft.unit ||
        draft.kind !== "order" ||
        draft.mount !== command.draft.mount
      )
        throw new ConversationError(
          409,
          "The saved measurements changed. Review the latest draft before applying it.",
        );
    }
    if (tool.status === "running") return { claimed: true };
    const claimed = await transaction.toolInvocation.updateMany({
      where: { id: invocationId, conversationId: id, status: "pending" },
      data: {
        status: "running",
        claimClientId: claim.clientId,
        claimTokenHash: tokenHash(claim.claimToken),
      },
    });
    if (!claimed.count) return { claimed: false };
    await transaction.conversation.update({
      where: { id },
      data: { revision: { increment: 1 } },
    });
    return { claimed: true };
  });
}

/** Read the exact result committed by the browser handler on any replica. */
export async function takeBrowserToolDelivery(
  id: string,
  invocationId: string,
): Promise<BrowserToolOutcome | undefined> {
  const row = await prisma.toolInvocation.findFirst({
    where: { id: invocationId, conversationId: id },
    select: { name: true, status: true, deliveryJson: true, catalogSourceVerified: true },
  });
  if (row?.status === "pending" || row?.status === "running") return undefined;
  if (row?.deliveryJson) {
    const consumed = await prisma.toolInvocation.updateMany({
      where: { id: invocationId, conversationId: id, deliveryJson: { not: null } },
      data: { deliveryJson: null },
    });
    if (consumed.count) {
      const outcome = JSON.parse(row.deliveryJson) as BrowserToolOutcome;
      if ((row.name === "get_product_guides" || row.name === "discover_guides") &&
        !row.catalogSourceVerified && !("error" in outcome))
        return { error: "The storefront guide lookup needs fresh verification." };
      return outcome;
    }
  }
  throw new Error("This storefront action is no longer waiting for delivery.");
}

export async function completeToolInvocation(
  id: string,
  invocationId: string,
  claim: ToolClaim,
  result: {
    productIds: string[];
    catalogQueries?: CatalogQueryOutcome[];
    catalogError?: CatalogQueryError;
    retryAfterSeconds?: number;
    catalogSourceVerified?: boolean;
    error?: string;
    outcome?:
      | StoredActionResult
      | ProductGuidesResult
      | NavigationResult
      | ViewResult
      | CheckoutResult
      | GuideLibraryResult
      | StoreSupportResult;
  },
  delivery: BrowserToolOutcome,
): Promise<void> {
  validateClaim(claim);
  if (
    !validProductIds(result.productIds, MAX_CATALOG_CANDIDATES) ||
    (result.error !== undefined &&
      (typeof result.error !== "string" ||
        !result.error.trim() ||
        result.error.length > 500 ||
        result.productIds.length > 0))
  )
    throw new ConversationError(400, "Invalid storefront completion.");
  const productIdsJson = JSON.stringify(result.productIds);
  const error = result.error ?? null;
  await withConversationWrite(id, async (transaction, liveTurn) => {
    const conversation = await loadConversation(transaction, id);
    requireActive(conversation);
    const tool = invocation(conversation, invocationId);
    if (!ownsClaim(tool, claim))
      throw new ConversationError(
        401,
        "This storefront result belongs to another executor.",
      );
    if (
      (result.catalogError !== undefined &&
        (!error || !isCatalogTool(tool.name) || !isCatalogQueryError(result.catalogError))) ||
      (result.retryAfterSeconds !== undefined &&
        (result.catalogError !== "rate_limited" || !isCatalogRetryAfterSeconds(result.retryAfterSeconds)))
    )
      throw new ConversationError(400, "Invalid storefront catalog error.");
    let catalogQueries: CatalogQueryOutcome[] | undefined;
    try {
      if (tool.name === "search_products" && !error) {
        catalogQueries = parseCatalogQueryOutcomes(result.catalogQueries, result.productIds);
        const call = parseCatalogCall(tool.name, JSON.parse(tool.argumentsJson));
        if (call.name !== "search_products")
          throw new Error("Query provenance requires a search invocation.");
        assertCatalogQueryProvenance({ queries: catalogQueries }, call.arguments.queries);
      } else if (result.catalogQueries !== undefined) {
        throw new Error("Query provenance belongs only to a successful catalog search.");
      }
      if (tool.name !== "search_products" && result.productIds.length > MAX_PRODUCT_CARDS)
        throw new Error("A product lookup returns at most ten candidates.");
    } catch {
      throw new ConversationError(400, "Invalid catalog query provenance.");
    }
    const persistsOutcome =
      isCartTool(tool.name) ||
      tool.name === "navigate" ||
      tool.name === "show_view" ||
      tool.name === "open_checkout" ||
      tool.name === "apply_measurements" ||
      tool.name === "get_product_guides" ||
      tool.name === "discover_guides" ||
      tool.name === "get_store_support" ||
      isProductConfigurationTool(tool.name);
    const outcome = persistsOutcome
      ? result.outcome === undefined
        ? requiresDurableReceipt(tool.name) && error
          ? interruptedActionResult(tool, true)
          : undefined
        : tool.name === "open_checkout"
          ? parseCheckoutResult(result.outcome)
        : tool.name === "show_view"
          ? parseViewResult(result.outcome)
          : tool.name === "discover_guides"
            ? parseGuideLibraryResult(result.outcome, conversation.origin)
            : tool.name === "get_store_support"
              ? parseStoreSupportResult(result.outcome, conversation.origin)
              : tool.name === "get_product_guides"
                ? parseProductGuidesResult(result.outcome, conversation.origin)
                : tool.name === "navigate"
                  ? parseNavigationResult(result.outcome)
                  : storedActionResult(tool, result.outcome)
      : undefined;
    if (
      tool.name === "show_view" &&
      outcome &&
      "view" in outcome &&
      outcome.view !== parseViewCall(JSON.parse(tool.argumentsJson)).view
    )
      throw new ConversationError(
        400,
        "The browser showed a different Roman view.",
      );
    if (
      tool.name === "get_product_guides" &&
      outcome &&
      "productPath" in outcome &&
      outcome.productPath !==
        parseProductGuidesCall(JSON.parse(tool.argumentsJson)).productPath
    )
      throw new ConversationError(
        400,
        "The guide links belong to another product.",
      );
    if (
      tool.name === "discover_guides" &&
      outcome &&
      "library" in outcome &&
      outcome.library !==
        parseGuideLibraryCall(JSON.parse(tool.argumentsJson)).library
    )
      throw new ConversationError(
        400,
        "The guide library belongs to another page.",
      );
    if (
      (result.outcome !== undefined && !persistsOutcome) ||
      (persistsOutcome && (result.productIds.length || (!error && !outcome)))
    )
      throw new ConversationError(400, "Invalid storefront completion.");
    const resultJson = catalogQueries
      ? JSON.stringify({ queries: catalogQueries })
      : result.catalogError !== undefined
        ? JSON.stringify({ catalogError: result.catalogError, retryAfterSeconds: result.retryAfterSeconds })
        : outcome === undefined ? null : JSON.stringify(outcome);
    if (tool.status === "complete" || tool.status === "failed") {
      if (
        tool.productIdsJson === productIdsJson &&
        tool.error === error &&
        tool.resultJson === resultJson
      )
        return;
      throw new ConversationError(
        409,
        "This storefront action has already finished.",
      );
    }
    if (tool.status !== "running")
      throw new ConversationError(
        409,
        "Claim this storefront action before completing it.",
      );
    if (tool.name === "navigate" && result.productIds.length)
      throw new ConversationError(
        400,
        "Navigation cannot return product references.",
      );
    pendingAssistant(conversation, tool.assistantId, liveTurn);
    const completedAt = new Date();
    const addedProduct =
      !error &&
      tool.name === "add_to_cart" &&
      outcome &&
      "status" in outcome &&
      outcome.status === "added"
        ? outcome.addedProduct
        : undefined;
    const addedSample =
      !error &&
      tool.name === "add_sample_to_cart" &&
      outcome &&
      "status" in outcome &&
      outcome.status === "added"
        ? outcome.addedSample
        : undefined;
    const navigation =
      !error &&
      tool.name === "navigate" &&
      outcome &&
      "status" in outcome &&
      outcome.status === "navigated"
        ? outcome
        : undefined;
    const notification: ConversationPart | undefined = addedProduct
      ? { type: "cart_added", version: 1, invocationId, product: addedProduct }
      : addedSample
        ? {
            type: "cart_sample_added",
            version: 1,
            invocationId,
            sample: addedSample,
          }
        : navigation
          ? parseNavigationPart({
              type: "navigation",
              version: 1,
              invocationId,
              path: navigation.path.split(/[?#]/, 1)[0],
              title:
                navigation.title ??
                navigation.path.split(/[?#]/, 1)[0].slice(0, 200),
            })
          : undefined;
    await transaction.toolInvocation.update({
      where: { id: invocationId },
      data: {
        status:
          error ||
          (outcome &&
            "status" in outcome &&
            ["handed_off", "uncertain"].includes(outcome.status))
            ? "failed"
            : "complete",
        productIdsJson,
        error,
        resultJson,
        deliveryJson: JSON.stringify(delivery),
        catalogSourceVerified: result.catalogSourceVerified === true &&
          (tool.name === "get_product_guides" || tool.name === "discover_guides"),
        completedAt,
      },
    });
    if (notification) {
      await transaction.conversationMessage.create({
        data: {
          id: randomUUID(),
          conversationId: id,
          requestId: randomUUID(),
          sequence: conversation.nextSequence,
          role: "context",
          status: "complete",
          partsJson: JSON.stringify([notification]),
          createdAt: completedAt,
          completedAt,
        },
      });
    }
    await transaction.conversation.update({
      where: { id },
      data: {
        revision: { increment: 1 },
        ...(notification ? { nextSequence: { increment: 1 } } : {}),
      },
    });
  });
}

export async function failToolInvocation(
  id: string,
  invocationId: string,
  reason: string,
) {
  if (!reason.trim() || reason.length > 500)
    throw new ConversationError(400, "Invalid storefront failure reason.");
  return withConversationWrite(id, async (transaction) => {
    const [settled] = await failToolInvocations(
      transaction,
      { id: invocationId, conversationId: id },
      reason,
    );
    // A remote completion can commit just as the owner's deadline fires.
    if (settled?.deliveryJson) return JSON.parse(settled.deliveryJson) as BrowserToolOutcome;
    if (settled)
      await transaction.conversation.update({
        where: { id },
        data: { revision: { increment: 1 } },
      });
    const tool = await transaction.toolInvocation.findFirst({
      where: { id: invocationId, conversationId: id },
    });
    return tool &&
      (isCartTool(tool.name) ||
        tool.name === "apply_measurements" ||
        isProductConfigurationTool(tool.name)) &&
      tool.resultJson
      ? storedActionResult(tool, JSON.parse(tool.resultJson))
      : undefined;
  });
}

/** Keep uncertain writes durable when their reply, process or browser goes away. */
async function failToolInvocations(
  transaction: Prisma.TransactionClient,
  where: Prisma.ToolInvocationWhereInput,
  reason: string,
) {
  const unsettled = await transaction.toolInvocation.findMany({
    where: { ...where, OR: [
      { status: { in: ["pending", "running"] } },
      { deliveryJson: { not: null } },
    ] },
  });
  for (const tool of unsettled) {
    if (tool.deliveryJson) {
      // The owner stopped before consuming a result another replica saved.
      await transaction.toolInvocation.update({
        where: { id: tool.id }, data: { deliveryJson: null },
      });
      continue;
    }
    const outcome = interruptedActionResult(tool, tool.status === "running");
    await transaction.toolInvocation.update({
      where: { id: tool.id },
      data: {
        status: "failed",
        error: reason,
        completedAt: new Date(),
        ...(outcome ? { resultJson: JSON.stringify(outcome) } : {}),
      },
    });
  }
  return unsettled;
}
