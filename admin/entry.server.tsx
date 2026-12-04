import { PassThrough } from "stream";
import process from "node:process";
import { renderToPipeableStream } from "react-dom/server";
import { ServerRouter } from "react-router";
import { createReadableStreamFromReadable } from "@react-router/node";
import { type EntryContext } from "react-router";
import { isbot } from "isbot";
import { addDocumentResponseHeaders } from "./shopify.server";
import { startAvailabilityProbes } from "./conversations/availability.server";
import { startRoomAnalysisWorker } from "./visualizations/analysis.server";
import { startGalleryMaintenance } from "./visualizations/jobs.server";
import { startVoiceMaintenance } from "./voice/maintenance.server";
import { startCustomerRetention } from "./retention/retention.server";
import prisma from "./db.server";
import { seedLegacyQuotaLedger } from "./quota/seed.server";
import { startTextSpendSnapshots } from "./quota/text-spend.server";

let startup: Promise<void> | undefined;

export function initializeRomanRuntime() {
  return startup ??= seedLegacyQuotaLedger(prisma).then(async () => {
    await startTextSpendSnapshots();
    startAvailabilityProbes();
    startRoomAnalysisWorker();
    startGalleryMaintenance();
    startVoiceMaintenance();
    startCustomerRetention();
  });
}

// Vite serves the development handler directly. The production adapter awaits this
// same hook before it opens the port, so importing its build does not start work.
if (import.meta.env.DEV) await initializeRomanRuntime();

export const streamTimeout = 5000;

export function handleError(error: unknown, { request }: { request: Request }) {
  if (request.signal.aborted) return;
  if (process.env.NODE_ENV === "development") {
    console.error(error);
    return;
  }
  const requestId = request.headers.get("X-Request-Id");
  console.error(JSON.stringify({
    event: "http_router_error",
    requestId: requestId && /^[a-f0-9-]{36}$/.test(requestId) ? requestId : null,
  }));
}

export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  reactRouterContext: EntryContext
) {
  addDocumentResponseHeaders(request, responseHeaders);
  const userAgent = request.headers.get("user-agent");
  const callbackName = isbot(userAgent ?? '')
    ? "onAllReady"
    : "onShellReady";

  return new Promise((resolve, reject) => {
    const { pipe, abort } = renderToPipeableStream(
      <ServerRouter
        context={reactRouterContext}
        url={request.url}
      />,
      {
        [callbackName]: () => {
          const body = new PassThrough();
          const stream = createReadableStreamFromReadable(body);

          responseHeaders.set("Content-Type", "text/html");
          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            })
          );
          pipe(body);
        },
        onShellError(error) {
          reject(error);
        },
        onError(error) {
          responseStatusCode = 500;
          handleError(error, { request });
        },
      }
    );

    // Automatically timeout the React renderer after 6 seconds, which ensures
    // React has enough time to flush down the rejected boundary contents
    setTimeout(abort, streamTimeout + 1000);
  });
}
