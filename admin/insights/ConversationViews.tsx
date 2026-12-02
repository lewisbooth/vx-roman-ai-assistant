import { useMemo } from "react";
import Markdown, { type Components } from "react-markdown";
import type { ConversationMessage, GuidePart } from "../../shared/conversation";
import { VOICE_EVENT_LABELS } from "../../shared/voice";
import { voiceCaptionText } from "../../shared/voice-transcript";
import { InspectedMedia } from "./MediaViews";
import {
  parseGuidePart,
  PRODUCT_GUIDE_LABELS,
} from "../../shared/product-guides";
import type {
  ConversationInspection,
  ConversationOverview,
  UsageSummary,
} from "./contracts";
import { CostValue, ImageCostDetails } from "../pricing/PricingViews";
import type { SpendRange } from "./spend";
import {
  estimatedUsd,
  recordedDate,
  recordedNumber,
  serviceTierLabel,
  storefrontHref,
} from "./format";

export function RecordedUsage({ usage }: { usage: UsageSummary }) {
  return (
    <s-stack gap="base">
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        {[
          ["Input tokens", recordedNumber(usage.inputTokens)],
          ["Cached input tokens", recordedNumber(usage.cachedInputTokens)],
          [
            "Cache-write input tokens",
            recordedNumber(usage.cacheWriteInputTokens),
          ],
          ["Output tokens", recordedNumber(usage.outputTokens)],
          ["Reasoning tokens", recordedNumber(usage.reasoningTokens)],
          ["Total tokens", recordedNumber(usage.totalTokens)],
          ["Voice seconds", recordedNumber(usage.voiceSeconds)],
        ].map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className="mt-1 font-semibold">{value}</dd>
          </div>
        ))}
      </dl>
      <s-paragraph color="subdued">
        Backend models report tokens for text and delegated work; GPT-Live
        reports audio seconds. Usage reported for {usage.reportedModelCalls} of{" "}
        {usage.modelCalls} backend calls and {usage.reportedVoiceSessions} of{" "}
        {usage.voiceSessions} GPT-Live sessions. Totals include recorded usage
        only. Older or unfinished activity may have no usage report. Cached and
        cache-write input tokens are subsets of input; reasoning tokens are
        included in output. These recorded counts are the basis for the separate
        cost estimates.
      </s-paragraph>
    </s-stack>
  );
}

export function ConversationList({
  overview,
  range,
}: {
  overview: ConversationOverview;
  range?: SpendRange;
}) {
  function pageHref(page: number): string {
    const params = new URLSearchParams({ page: String(page) });
    if (range) {
      params.set("from", range.from);
      params.set("to", range.to);
    }
    return `/app?${params.toString()}`;
  }
  return (
    <s-stack gap="base">
      {overview.conversations.length === 0 ? (
        <s-paragraph>
          {overview.page === 1
            ? "No conversations yet. Start a chat with Roman on this store to see it here."
            : "No conversations on this page."}
        </s-paragraph>
      ) : (
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Conversation</s-table-header>
            <s-table-header listSlot="inline">Status</s-table-header>
            <s-table-header>Last updated</s-table-header>
            <s-table-header format="numeric">Turns</s-table-header>
            <s-table-header format="numeric">Voice sessions</s-table-header>
            <s-table-header format="currency">Total cost</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {overview.conversations.map((conversation) => (
              <s-table-row key={conversation.id}>
                <s-table-cell>
                  <s-link href={`/app/conversations/${conversation.id}`}>
                    {recordedDate(conversation.createdAt)}
                  </s-link>
                  <div className="text-xs text-gray-600">
                    {conversation.id.slice(0, 8)}
                  </div>
                </s-table-cell>
                <s-table-cell>{conversation.status}</s-table-cell>
                <s-table-cell>
                  {recordedDate(conversation.updatedAt)}
                </s-table-cell>
                <s-table-cell>{conversation.turnCount}</s-table-cell>
                <s-table-cell>{conversation.voiceSessions}</s-table-cell>
                <s-table-cell>
                  <div>{estimatedUsd(conversation.cost.totalUsd, "cents")}</div>
                  {conversation.cost.totalUsd !== null &&
                    conversation.cost.unpricedModelCalls +
                      conversation.cost.unpricedVoiceSessions +
                      conversation.cost.unpricedImageAttempts >
                      0 && (
                      <div className="text-xs text-gray-600">
                        Partial estimate
                      </div>
                    )}
                </s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      )}
      {overview.conversations.length > 0 && (
        <s-paragraph color="subdued">
          Estimated USD totals include model calls, voice and image generation.
          Partial totals exclude activity without recorded usage or rates. Open
          a conversation for the breakdown.
        </s-paragraph>
      )}
      <s-stack direction="inline" gap="base" alignItems="center">
        {overview.page > 1 && (
          <s-button href={pageHref(overview.page - 1)}>Previous</s-button>
        )}
        <s-text>Page {overview.page}</s-text>
        {overview.hasNextPage && (
          <s-button href={pageHref(overview.page + 1)}>Next</s-button>
        )}
      </s-stack>
    </s-stack>
  );
}

function TranscriptLink({
  value,
  origin,
  children,
}: {
  value: string;
  origin: string;
  children: React.ReactNode;
}) {
  const href = storefrontHref(value, origin);
  return href ? (
    <a
      className="underline"
      href={href}
      target="_blank"
      rel="noreferrer noopener"
    >
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );
}

export function ConversationTimeline({
  messages,
  origin,
  media,
  conversationId,
  onMediaRemoved,
}: {
  messages: ConversationMessage[];
  origin: string;
  media?: Pick<ConversationInspection, "windows" | "visualizations">;
  conversationId?: string;
  onMediaRemoved?: () => void;
}) {
  const markdownComponents = useMemo<Components>(
    () => ({
      a: ({ href, children }) => (
        <TranscriptLink value={href || ""} origin={origin}>
          {children}
        </TranscriptLink>
      ),
    }),
    [origin],
  );

  const visibleMessages = messages.filter(
    (message) =>
      message.status !== "complete" ||
      message.error ||
      message.parts.length === 0 ||
      message.parts.some(
        (part) => part.type !== "voice_turn" &&
          (part.type !== "voice" || voiceCaptionText(part.text)),
      ),
  );

  if (visibleMessages.length === 0)
    return (
      <s-paragraph>No messages recorded in this conversation.</s-paragraph>
    );

  return (
    <ol className="space-y-4" aria-label="Conversation transcript">
      {visibleMessages.map((message) => (
        <li key={message.id} className="rounded border border-gray-200 p-4">
          <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
            <strong>
              {message.role === "user"
                ? "Customer"
                : message.role === "assistant"
                  ? "Roman"
                  : "Activity"}
            </strong>
            <time dateTime={message.createdAt} className="text-gray-600">
              {recordedDate(message.createdAt)}
            </time>
            {message.status !== "complete" && <span>{message.status}</span>}
          </div>
          <div className="space-y-3 break-words">
            {message.parts.map((part, index) => {
              if (part.type === "voice_turn") return null;
              if (part.type === "media")
                return (
                  <InspectedMedia
                    key={index}
                    part={part}
                    media={media ?? { windows: [], visualizations: [] }}
                    conversationId={conversationId ?? ""}
                    onRemoved={onMediaRemoved}
                  />
                );
              if (part.type === "voice_event")
                return <p key={index}>{VOICE_EVENT_LABELS[part.event]}</p>;
              if (part.type === "navigation")
                return (
                  <p key={index}>
                    Roman navigated to{" "}
                    <TranscriptLink value={part.path} origin={origin}>
                      {part.title}
                    </TranscriptLink>
                  </p>
                );
              if (part.type === "page_view")
                return (
                  <p key={index}>
                    Viewed{" "}
                    <TranscriptLink value={part.path} origin={origin}>
                      {part.title || part.path}
                    </TranscriptLink>
                  </p>
                );
              if (part.type === "products")
                return (
                  <div key={index}>
                    <p className="text-sm font-semibold">Product carousel</p>
                    <ul className="list-inside list-disc text-sm">
                      {part.productIds.map((id) => (
                        <li key={id}>{id}</li>
                      ))}
                    </ul>
                    <p className="text-xs text-gray-600">
                      Saved product references; current catalog details are not
                      loaded in this view.
                    </p>
                  </div>
                );
              if (part.type === "guides")
                return (
                  <InspectedGuides key={index} part={part} origin={origin} />
                );
              if (part.type === "question")
                return (
                  <div key={index}>
                    {part.voiceReply && (
                      <p className="text-xs font-semibold text-gray-600">
                        Offered question
                      </p>
                    )}
                    <p className="whitespace-pre-wrap">{part.question}</p>
                    {part.measurement ? (
                      <>
                        <p className="whitespace-pre-wrap text-sm">
                          {part.measurement.instructions}
                        </p>
                        <p className="mt-1 text-xs text-gray-600">
                          Measurement input: {part.measurement.label}
                          {part.measurement.unit
                            ? ` (${part.measurement.unit})`
                            : " (units not yet established)"}
                          {" · "}
                          <TranscriptLink
                            value={part.measurement.productPath}
                            origin={origin}
                          >
                            {part.measurement.productPath}
                          </TranscriptLink>
                        </p>
                      </>
                    ) : (
                      <>
                        <p className="mt-1 text-xs text-gray-600">
                          Offered answers
                        </p>
                        <ul className="list-inside list-disc text-sm">
                          {part.answers.map((answer) => (
                            <li key={answer}>{answer}</li>
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                );
              if (part.type === "cart_added")
                return (
                  <div key={index}>
                    <p>
                      Added to cart:{" "}
                      <TranscriptLink
                        value={part.product.productPath}
                        origin={origin}
                      >
                        {part.product.title}
                      </TranscriptLink>
                    </p>
                    {part.product.measurements && (
                      <p className="text-sm text-gray-600">
                        Width {part.product.measurements.width}{" "}
                        {part.product.measurements.unit}
                        {" · "}Drop {part.product.measurements.height}{" "}
                        {part.product.measurements.unit}
                      </p>
                    )}
                  </div>
                );
              if (part.type === "cart_sample_added")
                return (
                  <div key={index}>
                    <p>
                      Sample added to cart:{" "}
                      <TranscriptLink
                        value={part.sample.productPath}
                        origin={origin}
                      >
                        {part.sample.title}
                      </TranscriptLink>
                    </p>
                  </div>
                );
              if (part.type === "voice") {
                const text = voiceCaptionText(part.text);
                if (!text) return null;
                return (
                  <div key={index}>
                    <span className="text-xs font-semibold text-gray-600">
                      Voice
                    </span>
                    <p className="whitespace-pre-wrap">{text}</p>
                  </div>
                );
              }
              return message.role === "assistant" ? (
                <div
                  key={index}
                  className="space-y-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_strong]:font-bold [&_pre]:whitespace-pre-wrap"
                >
                  <Markdown
                    skipHtml
                    allowedElements={[
                      "p",
                      "br",
                      "strong",
                      "em",
                      "ul",
                      "ol",
                      "li",
                      "a",
                      "blockquote",
                      "pre",
                      "code",
                      "hr",
                    ]}
                    unwrapDisallowed
                    components={markdownComponents}
                  >
                    {part.text}
                  </Markdown>
                </div>
              ) : (
                <p key={index} className="whitespace-pre-wrap">
                  {part.text}
                </p>
              );
            })}
            {message.error && <p className="text-red-700">{message.error}</p>}
          </div>
        </li>
      ))}
    </ol>
  );
}

function InspectedGuides({
  part,
  origin,
}: {
  part: GuidePart;
  origin: string;
}) {
  let guides: GuidePart["guides"];
  try {
    guides = parseGuidePart(part, origin).guides;
  } catch {
    return (
      <p className="text-sm text-gray-600">
        These saved {part.version === 2 ? "library" : "product"} guides are
        unavailable.
      </p>
    );
  }
  return (
    <div>
      <p className="text-sm font-semibold">
        {part.version === 2 ? "Library guide" : "Product guides"}
      </p>
      <ul className="list-inside list-disc text-sm">
        {guides.map((guide) => (
          <li key={guide.kind}>
            <a
              className="underline"
              href={guide.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              {PRODUCT_GUIDE_LABELS[guide.kind]}
            </a>{" "}
            <span className="text-gray-600">(PDF, opens in a new tab)</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ToolActivity({
  tools,
}: {
  tools: ConversationInspection["tools"];
}) {
  if (tools.length === 0)
    return <s-paragraph>No tool activity recorded.</s-paragraph>;
  return (
    <s-table>
      <s-table-header-row>
        <s-table-header listSlot="primary">Tool</s-table-header>
        <s-table-header listSlot="inline">Status</s-table-header>
        <s-table-header>Started</s-table-header>
        <s-table-header>Completed</s-table-header>
        <s-table-header>Failure</s-table-header>
      </s-table-header-row>
      <s-table-body>
        {tools.map((tool) => (
          <s-table-row key={tool.id}>
            <s-table-cell>{tool.name}</s-table-cell>
            <s-table-cell>{tool.status}</s-table-cell>
            <s-table-cell>{recordedDate(tool.createdAt)}</s-table-cell>
            <s-table-cell>{recordedDate(tool.completedAt)}</s-table-cell>
            <s-table-cell>{tool.error || "—"}</s-table-cell>
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
  );
}

export function ModelActivity({
  usage,
}: {
  usage: ConversationInspection["modelUsage"];
}) {
  if (usage.length === 0)
    return <s-paragraph>No model call records available.</s-paragraph>;
  return (
    <s-table>
      <s-table-header-row>
        <s-table-header listSlot="primary">Model / service tier</s-table-header>
        <s-table-header listSlot="inline">Status</s-table-header>
        <s-table-header>Started</s-table-header>
        <s-table-header format="numeric">
          Input / cached / cache-write
        </s-table-header>
        <s-table-header format="numeric">Output / reasoning</s-table-header>
        <s-table-header format="numeric">Total tokens</s-table-header>
        <s-table-header>Estimated cost</s-table-header>
      </s-table-header-row>
      <s-table-body>
        {usage.map((call) => (
          <s-table-row key={call.id}>
            <s-table-cell>
              {call.model} / {serviceTierLabel(call.serviceTier)}
            </s-table-cell>
            <s-table-cell>{call.status}</s-table-cell>
            <s-table-cell>{recordedDate(call.createdAt)}</s-table-cell>
            <s-table-cell>
              {recordedNumber(call.inputTokens)} /{" "}
              {recordedNumber(call.cachedInputTokens)} /{" "}
              {recordedNumber(call.cacheWriteInputTokens)}
            </s-table-cell>
            <s-table-cell>
              {recordedNumber(call.outputTokens)} /{" "}
              {recordedNumber(call.reasoningTokens)}
            </s-table-cell>
            <s-table-cell>{recordedNumber(call.totalTokens)}</s-table-cell>
            <s-table-cell>
              <CostValue cost={call.cost} />
            </s-table-cell>
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
  );
}

export function VoiceActivity({
  sessions,
}: {
  sessions: ConversationInspection["voiceSessions"];
}) {
  if (sessions.length === 0)
    return <s-paragraph>No voice sessions recorded.</s-paragraph>;
  return (
    <s-table>
      <s-table-header-row>
        <s-table-header listSlot="primary">Model</s-table-header>
        <s-table-header listSlot="inline">Status</s-table-header>
        <s-table-header>Started</s-table-header>
        <s-table-header>Closed</s-table-header>
        <s-table-header format="numeric">Reported seconds</s-table-header>
        <s-table-header>Estimated cost</s-table-header>
        <s-table-header>Failure</s-table-header>
      </s-table-header-row>
      <s-table-body>
        {sessions.map((session) => (
          <s-table-row key={session.id}>
            <s-table-cell>{session.model || "Not recorded"}</s-table-cell>
            <s-table-cell>{session.status}</s-table-cell>
            <s-table-cell>{recordedDate(session.createdAt)}</s-table-cell>
            <s-table-cell>{recordedDate(session.closedAt)}</s-table-cell>
            <s-table-cell>
              {recordedNumber(session.usageSeconds)}
              {session.usageActiveSeconds != null &&
              session.usagePausedSeconds != null ? (
                <div>
                  {recordedNumber(session.usageActiveSeconds)} active /{" "}
                  {recordedNumber(session.usagePausedSeconds)} standby
                </div>
              ) : null}
            </s-table-cell>
            <s-table-cell>
              <CostValue cost={session.cost} />
            </s-table-cell>
            <s-table-cell>{session.error || "—"}</s-table-cell>
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
  );
}

export function ImageActivity({
  attempts,
}: {
  attempts: ConversationInspection["imageAttempts"];
}) {
  if (attempts.length === 0)
    return <s-paragraph>No image generation attempts recorded.</s-paragraph>;
  return (
    <s-table>
      <s-table-header-row>
        <s-table-header listSlot="primary">Model / attempt</s-table-header>
        <s-table-header>Status / timing</s-table-header>
        <s-table-header>Estimated cost and usage</s-table-header>
        <s-table-header>Failure</s-table-header>
      </s-table-header-row>
      <s-table-body>
        {attempts.map((attempt) => (
          <s-table-row key={attempt.id}>
            <s-table-cell>
              {attempt.model}
              <div className="text-xs text-gray-600">
                Attempt {attempt.ordinal} · {attempt.jobId.slice(0, 8)}
              </div>
            </s-table-cell>
            <s-table-cell>
              {attempt.status}
              <div>{recordedDate(attempt.createdAt)}</div>
              <div>
                {attempt.completedAt
                  ? `${Math.max(0, (Date.parse(attempt.completedAt) - Date.parse(attempt.createdAt)) / 1000).toFixed(1)}s`
                  : "Pending"}
              </div>
            </s-table-cell>
            <s-table-cell>
              <ImageCostDetails cost={attempt.cost} />
            </s-table-cell>
            <s-table-cell>{attempt.errorCode || "—"}</s-table-cell>
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
  );
}
