import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import {
  data,
  Link,
  useFetcher,
  useLoaderData,
  useRevalidator,
  useSearchParams,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticateMerchantAdmin } from "../auth.server";
import prisma from "../db.server";
import { getConversationInspection } from "../insights/repository.server";
import {
  eraseGalleryMedia,
  inspectGalleryMediaErasure,
} from "../visualizations/repository.server";
import {
  ConversationTimeline,
  ModelActivity,
  RecordedUsage,
  ToolActivity,
  VoiceActivity,
  ImageActivity,
} from "../insights/ConversationViews";
import { recordedDate } from "../insights/format";
import { EstimatedCosts } from "../pricing/PricingViews";
import {
  inspectionSections,
  maxInspectionPage,
  type InspectionPages,
  type InspectionSection,
} from "../insights/contracts";

const noStore = { "Cache-Control": "no-store" };

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session } = await authenticateMerchantAdmin(request);
  const query = new URL(request.url).searchParams;
  const pages: InspectionPages = {};
  for (const section of inspectionSections) {
    const values = query.getAll(section);
    if (!values.length) continue;
    if (
      values.length !== 1 ||
      !/^[1-9]\d*$/.test(values[0]) ||
      Number(values[0]) > maxInspectionPage
    )
      throw new Response("Invalid inspection page.", {
        status: 400,
        headers: { "Cache-Control": "no-store" },
      });
    pages[section] = Number(values[0]);
  }
  const inspection = params.id
    ? await getConversationInspection(session.shop, params.id, pages)
    : null;
  if (!inspection) {
    throw new Response("Conversation not found.", {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return data({ inspection }, { headers: { "Cache-Control": "no-store" } });
};

export async function action({ request, params }: ActionFunctionArgs) {
  const { session } = await authenticateMerchantAdmin(request);
  if (request.method !== "POST") {
    throw new Response("Method not allowed.", {
      status: 405,
      headers: { ...noStore, Allow: "POST" },
    });
  }
  const form = await request.formData().catch((error: unknown) => {
    if (!(error instanceof TypeError)) throw error;
    throw new Response("Invalid Gallery media request.", { status: 400, headers: noStore });
  });
  const intents = form.getAll("intent");
  const intent = intents[0];
  if (
    intents.length !== 1 ||
    (intent !== "review-gallery-media" && intent !== "delete-gallery-media") ||
    (intent === "delete-gallery-media" &&
      (form.getAll("confirmation").length !== 1 || form.get("confirmation") !== "delete-all"))
  ) {
    throw new Response("Confirm Gallery media removal before deleting.", {
      status: 400,
      headers: noStore,
    });
  }
  const conversation = params.id
    ? await prisma.conversation.findFirst({
        where: { id: params.id, shop: session.shop, galleryOwner: { shop: session.shop } },
        select: { galleryOwnerId: true },
      })
    : null;
  if (!conversation?.galleryOwnerId) {
    throw new Response("Gallery not found.", { status: 404, headers: noStore });
  }
  const reviewing = intent === "review-gallery-media";
  const counts = reviewing
    ? await inspectGalleryMediaErasure(conversation.galleryOwnerId)
    : await eraseGalleryMedia(conversation.galleryOwnerId);
  return data({ reviewing, ...counts }, { headers: noStore });
}

function GalleryMediaRemoval() {
  const form = useFetcher<typeof action>();
  const busy = form.state !== "idle";
  const result = form.data;
  const reviewing = result?.reviewing;
  const pending = result && (result.uploads > 0 || result.previews > 0);
  return (
    <s-section heading="Gallery media removal">
      <s-stack gap="base">
        <s-paragraph>
          This permanently removes originals and previews across all conversations
          in this Gallery and closes shopper access to it. The shopper can start a
          fresh Gallery. Roman keeps conversation metadata and cost records.
        </s-paragraph>
        {result && (
          <s-banner tone={reviewing && pending ? "warning" : "info"}>
            {pending
              ? `${result.uploads} uploads and ${result.previews} previews remain to be removed.`
              : "No Gallery media remains to be removed."}
            {!reviewing && pending && " Review again to check the pending deletion."}
          </s-banner>
        )}
        {reviewing ? (
          <form.Form method="post">
            <input type="hidden" name="intent" value="delete-gallery-media" />
            <input type="hidden" name="confirmation" value="delete-all" />
            <s-button type="submit" tone="critical" loading={busy || undefined}>
              Delete all Gallery media
            </s-button>
          </form.Form>
        ) : (
          <form.Form method="post">
            <input type="hidden" name="intent" value="review-gallery-media" />
            <s-button type="submit" loading={busy || undefined}>
              Review Gallery media
            </s-button>
          </form.Form>
        )}
      </s-stack>
    </s-section>
  );
}

function PageLinks({
  section,
  label,
  page,
  next,
}: {
  section: InspectionSection;
  label: string;
  page: number;
  next: number | null;
}) {
  const [search] = useSearchParams();
  if (page === 1 && !next) return null;
  function destination(target: number) {
    const params = new URLSearchParams(search);
    if (target === 1) params.delete(section);
    else params.set(section, String(target));
    return { search: params.toString(), hash: "#" + section };
  }
  return (
    <nav aria-label={label + " pages"} className="flex items-center gap-3">
      {page > 1 && (
        <Link className="underline" to={destination(page - 1)}>
          Previous
        </Link>
      )}
      <span>Page {page}</span>
      {next && (
        <Link className="underline" to={destination(next)}>
          Next
        </Link>
      )}
    </nav>
  );
}

export default function ConversationDetail() {
  const { inspection } = useLoaderData<typeof loader>();
  const { conversation } = inspection;
  const revalidator = useRevalidator();

  return (
    <s-page heading={`Conversation ${conversation.id.slice(0, 8)}`}>
      <s-link slot="breadcrumb-actions" href="/app">
        Conversations
      </s-link>
      <s-button
        slot="secondary-actions"
        onClick={() => void revalidator.revalidate()}
        loading={revalidator.state === "idle" ? undefined : true}
      >
        Refresh
      </s-button>
      <s-section heading="Session">
        <s-stack gap="base">
          <s-paragraph>
            {conversation.status} · {conversation.turnCount} turns ·{" "}
            {conversation.voiceSessions} voice sessions
          </s-paragraph>
          <s-paragraph>
            Started {recordedDate(conversation.createdAt)}. Updated{" "}
            {recordedDate(conversation.updatedAt)}.
          </s-paragraph>
          <s-paragraph color="subdued">{conversation.origin}</s-paragraph>
        </s-stack>
      </s-section>
      {inspection.galleryLinked && <GalleryMediaRemoval key={conversation.id} />}
      <s-section heading="Recorded usage">
        <RecordedUsage usage={inspection.usage} />
      </s-section>
      <s-section heading="Estimated costs">
        <EstimatedCosts cost={inspection.cost} />
      </s-section>
      <s-section id="transcript" heading="Transcript">
        {inspection.contentExpired ? (
          <s-paragraph>
            Conversation content has reached its 90-day retention limit.
          </s-paragraph>
        ) : (
          <s-stack gap="base">
            <s-paragraph color="subdued">
              Text, voice captions, page visits and product references in their
              saved order. Voice captions do not confirm which audio the customer
              heard.
            </s-paragraph>
            <ConversationTimeline
              messages={inspection.messages}
              origin={conversation.origin}
              conversationId={conversation.id}
              media={inspection}
              onMediaRemoved={() => {
                void revalidator.revalidate();
              }}
            />
          </s-stack>
        )}
        <PageLinks
          section="transcript"
          label="Transcript"
          {...inspection.pages.transcript}
        />
      </s-section>
      <s-section id="tools" heading="Tool activity">
        <ToolActivity tools={inspection.tools} />
        <PageLinks
          section="tools"
          label="Tool activity"
          {...inspection.pages.tools}
        />
      </s-section>
      <s-section id="model" heading="Model calls">
        <ModelActivity usage={inspection.modelUsage} />
        <PageLinks
          section="model"
          label="Model calls"
          {...inspection.pages.model}
        />
      </s-section>
      <s-section id="voice" heading="Voice sessions">
        <VoiceActivity sessions={inspection.voiceSessions} />
        <PageLinks
          section="voice"
          label="Voice sessions"
          {...inspection.pages.voice}
        />
      </s-section>
      <s-section id="images" heading="Image generation attempts">
        <ImageActivity attempts={inspection.imageAttempts} />
        <PageLinks
          section="images"
          label="Image generation attempts"
          {...inspection.pages.images}
        />
      </s-section>
    </s-page>
  );
}
export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
