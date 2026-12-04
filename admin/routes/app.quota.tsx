import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { data, useFetcher, useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { ConversationError } from "../conversations/errors.server";
import { estimatedUsd } from "../insights/format";
import { authenticateMerchantAdmin } from "../auth.server";
import { readQuotaForm } from "../quota/admin.server";
import {
  readQuotaDashboard,
  updateQuotaSettings,
} from "../quota/repository.server";

const noStore = { "Cache-Control": "no-store" };

export async function loader({ request }: LoaderFunctionArgs) {
  await authenticateMerchantAdmin(request);
  return data(await readQuotaDashboard(), { headers: noStore });
}

export async function action({ request }: ActionFunctionArgs) {
  await authenticateMerchantAdmin(request);
  if (request.method !== "POST") {
    throw new Response("Use POST to change quota settings.", {
      status: 405,
      headers: { ...noStore, Allow: "POST" },
    });
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return data(
      { saved: false, message: "Submit the quota settings as a form." },
      { status: 400, headers: noStore },
    );
  }
  try {
    await updateQuotaSettings(readQuotaForm(form));
    return data(
      { saved: true, message: "Quota limits saved." },
      { headers: noStore },
    );
  } catch (error) {
    if (
      !(error instanceof ConversationError) ||
      ![400, 409].includes(error.status)
    )
      throw error;
    return data(
      { saved: false, message: error.message },
      { status: error.status, headers: noStore },
    );
  }
}

export default function QuotaPage() {
  const {
    settings,
    sessionsLastHour,
    spendLast24HoursUsd,
    reservedLast24HoursUsd,
    unpricedLast24Hours,
  } = useLoaderData<typeof loader>();
  const form = useFetcher<typeof action>();
  const revalidator = useRevalidator();
  return (
    <s-page heading="Quota">
      <s-button slot="secondary-actions" href="/app">
        Overview
      </s-button>
      <s-button
        slot="secondary-actions"
        onClick={() => void revalidator.revalidate()}
        loading={revalidator.state === "idle" ? undefined : true}
      >
        Refresh
      </s-button>
      <s-section heading="Current usage across both stores">
        <s-stack gap="base">
          <s-paragraph>
            New sessions in the last 60 minutes:{" "}
            <strong>
              {sessionsLastHour} of {settings.sessionsPerHour}
            </strong>
          </s-paragraph>
          <s-paragraph>
            Estimated spend:{" "}
            <strong>{estimatedUsd(spendLast24HoursUsd, "cents")}</strong>
            {" · "}Soft limit {estimatedUsd(settings.softSpendUsd, "cents")}
            {" · "}Hard limit {estimatedUsd(settings.hardSpendUsd, "cents")}
          </s-paragraph>
          <s-paragraph>
            Reserved provider spend{" "}
            <strong>{estimatedUsd(reservedLast24HoursUsd, "cents")}</strong>
          </s-paragraph>
          <s-paragraph color="subdued">
            Admission uses a trailing 24-hour window. Text estimates help enforce
            the limits before they appear here as recorded spend. Other provider
            work can hold a reservation until settlement or expiry.
          </s-paragraph>
          {unpricedLast24Hours > 0 && (
            <s-paragraph>
              Usage records without a price estimate: {unpricedLast24Hours}.
              Unconfirmed work can count against the backstop as an estimate or reservation.
            </s-paragraph>
          )}
        </s-stack>
      </s-section>
      <s-section heading="Service-wide limits">
        <form.Form method="post" key={settings.revision}>
          <input type="hidden" name="revision" value={settings.revision} />
          <s-stack gap="base">
            <s-paragraph>
              Set a limit to zero to pause the activity it controls. Text spend
              changes can take a few seconds to reach every replica.
            </s-paragraph>
            <s-number-field
              label="New sessions per 60 minutes"
              name="sessionsPerHour"
              value={String(settings.sessionsPerHour)}
              min={0}
              step={1}
              required
              details="After 30 minutes without engagement, the shopper's next engagement starts a new session."
            />
            <s-number-field
              label="Soft spend limit (USD)"
              name="softSpendUsd"
              value={settings.softSpendUsd.toFixed(2)}
              min={0}
              step={0.01}
              required
              details="Pauses new sessions when estimated service-wide spend reaches this amount."
            />
            <s-number-field
              label="Hard spend limit (USD)"
              name="hardSpendUsd"
              value={settings.hardSpendUsd.toFixed(2)}
              min={0}
              step={0.01}
              required
              details="Pauses additional paid work for all sessions when estimated service-wide spend reaches this amount."
            />
            <s-number-field
              label="Spend limit per session (USD)"
              name="sessionSpendUsd"
              value={settings.sessionSpendUsd.toFixed(2)}
              min={0}
              step={0.01}
              required
              details="Pauses additional paid work for this shopper's session across chats and tabs on the same storefront."
            />
            {form.data && (
              <s-banner tone={form.data.saved ? "success" : "critical"}>
                {form.data.message}
              </s-banner>
            )}
            <s-button
              type="submit"
              variant="primary"
              loading={form.state === "idle" ? undefined : true}
            >
              Save limits
            </s-button>
          </s-stack>
        </form.Form>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (args) => boundary.headers(args);
