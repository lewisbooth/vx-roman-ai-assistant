import type { LoaderFunctionArgs } from "react-router";
import { authenticateBootstrap } from "../conversations/auth.server";
import { getAvailabilityStatus } from "../conversations/availability.server";
import { handleJsonRequest } from "../conversations/http.server";
import { visualizationsEnabled } from "../visualizations/config.server";

function handle({ request }: LoaderFunctionArgs) {
  return handleJsonRequest(request, "GET", async () => {
    const { shop } = await authenticateBootstrap(request);
    // This status describes the text advisor. Voice has its own admission and lifecycle.
    return { status: await getAvailabilityStatus(), galleryEnabled: visualizationsEnabled(shop) };
  });
}

export { handle as loader, handle as action };
