import type { ActionFunctionArgs } from "react-router";
import { handleInstallationWebhook } from "../webhooks/installation.server";

export function action({ request }: ActionFunctionArgs) {
  return handleInstallationWebhook(request, "APP_SCOPES_UPDATE");
}
