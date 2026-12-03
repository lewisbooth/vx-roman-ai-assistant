import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { data, useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { APP_NAME } from "../../shared/brand";
import { authenticateMerchantAdmin } from "../auth.server";
import { getChatVolume } from "../insights/chat-volume.server";
import { ChatVolumeView } from "../insights/ChatVolumeView";
import { getConversationOverview } from "../insights/repository.server";
import { getDailySpendReport } from "../insights/spend.server";
import { readSpendRange } from "../insights/spend";
import { DailySpend } from "../insights/SpendViews";
import { getSessionMetrics } from "../insights/session-metrics.server";
import { SessionMetricsView } from "../insights/SessionMetricsView";
import { ConversationList, RecordedUsage } from "../insights/ConversationViews";
import { EstimatedCosts, PricingHistory } from "../pricing/PricingViews";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticateMerchantAdmin(request);
  const params = new URL(request.url).searchParams;
  const pages = params.getAll("page");
  const page = pages.length === 0 ? 1 : Number(pages[0]);
  if (
    pages.length > 1 ||
    (pages.length === 1 && !/^[1-9]\d*$/.test(pages[0])) ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 10_000
  ) {
    throw new Response("Invalid conversation page.", {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }
  let range;
  try {
    range = readSpendRange(params);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new Response(error.message, {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }
  const [overview, spend, metrics, chatVolume] = await Promise.all([
    getConversationOverview(session.shop, page),
    getDailySpendReport(session.shop, range),
    getSessionMetrics(session.shop, range),
    getChatVolume(session.shop),
  ]);
  const themeEditorUrl = new URL(
    `https://${session.shop}/admin/themes/current/editor`,
  );
  themeEditorUrl.searchParams.set("context", "apps");
  themeEditorUrl.searchParams.set(
    "activateAppId",
    `${process.env.SHOPIFY_API_KEY}/roman-assistant`,
  );

  return data(
    {
      overview,
      spend,
      metrics,
      chatVolume,
      themeEditorUrl: themeEditorUrl.toString(),
    },
    {
      headers: { "Cache-Control": "no-store" },
    },
  );
};

export default function Home() {
  const { overview, spend, metrics, chatVolume, themeEditorUrl } =
    useLoaderData<typeof loader>();
  const revalidator = useRevalidator();

  return (
    <s-page heading={APP_NAME}>
      <s-button
        slot="secondary-actions"
        onClick={() => void revalidator.revalidate()}
        loading={revalidator.state === "idle" ? undefined : true}
      >
        Refresh
      </s-button>
      <DailySpend report={spend} page={overview.page} />
      <SessionMetricsView metrics={metrics} range={spend} />
      <ChatVolumeView report={chatVolume} />
      <s-section heading="Quota">
        <s-paragraph>Review shared session and spend limits for both stores.</s-paragraph>
        <s-button href="/app/quota">Manage quota</s-button>
      </s-section>
      <s-section heading="Conversations">
        <s-stack gap="base">
          <s-paragraph>
            {overview.summary.conversations} conversations ·{" "}
            {overview.summary.endedConversations} ended ·{" "}
            {overview.summary.failedReplies} failed replies
          </s-paragraph>
          <ConversationList overview={overview} range={spend} />
          <s-paragraph color="subdued">
            Showing this store only, newest first. Active means the conversation
            has not been ended, not that a customer is online.
          </s-paragraph>
        </s-stack>
      </s-section>
      <s-section heading="Recorded usage — this store">
        <RecordedUsage usage={overview.summary.usage} />
      </s-section>
      <s-section heading="Estimated costs — this store">
        <EstimatedCosts cost={overview.summary.cost} />
      </s-section>
      <s-section heading="API Errors">
        <s-paragraph>
          View fallback-model periods, complete outages and recovery history for
          the Roman service.
        </s-paragraph>
        <s-button href="/app/api-errors">Open API Errors</s-button>
      </s-section>
      <s-section heading="Pricing history">
        <PricingHistory prices={overview.prices} />
      </s-section>
      <s-section heading="Storefront assistant">
        <s-paragraph>
          Enable the Assistant icon app embed in your theme and save your
          changes to show Ask Roman beside the header search on supported themes.
        </s-paragraph>
        <s-button href={themeEditorUrl} target="_blank">
          Open theme editor
        </s-button>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) =>
  boundary.headers(headersArgs);
