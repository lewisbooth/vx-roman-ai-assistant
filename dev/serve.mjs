import { randomUUID } from "node:crypto";
import { posix, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequestHandler } from "@react-router/express";
import compression from "compression";
import express from "express";

const adminRoot = fileURLToPath(new URL("../admin/", import.meta.url));

function routeCategory(path) {
  if (path === "/health/live" || path === "/health/ready") return "health";
  const prefix = path.split("/", 2)[1];
  switch (prefix) {
    case "app": return "merchant";
    case "auth": return "auth";
    case "api": return "shopper-api";
    case "webhooks": return "webhook";
    default: return "document";
  }
}

export function createRomanServer(build, {
  accessLog = (record) => console.log(JSON.stringify(record)),
  serverError = (record) => console.error(JSON.stringify(record)),
} = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.use(compression());
  const clientRoot = resolve(adminRoot, build.assetsBuildDirectory);
  app.use(
    posix.join(build.publicPath, "assets"),
    express.static(resolve(clientRoot, "assets"), { immutable: true, maxAge: "1y" }),
  );
  app.use(build.publicPath, express.static(clientRoot));
  app.use(express.static("public", { maxAge: "1h" }));
  app.use((request, response, next) => {
    const start = performance.now();
    const requestId = randomUUID();
    const route = routeCategory(request.path);
    request.headers["x-request-id"] = requestId;
    response.setHeader("X-Request-Id", requestId);
    response.once("close", () => accessLog({
      event: "http_request",
      requestId,
      method: request.method,
      route,
      status: response.headersSent ? response.statusCode : null,
      durationMs: Math.round(performance.now() - start),
      complete: response.writableFinished,
    }));
    next();
  });
  app.use(createRequestHandler({ build, mode: process.env.NODE_ENV }));
  app.use((_error, _request, response, _next) => {
    // Do not serialize the adapter error. It can contain the full request URL.
    serverError({ event: "http_adapter_error", requestId: response.getHeader("X-Request-Id") });
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.setHeader("Cache-Control", "no-store");
    response.status(500).type("text/plain").send("Internal Server Error");
  });
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.env.NODE_ENV ??= "production";
  const buildPath = resolve(process.argv[2] ?? "build/server/index.js");
  const port = Number(process.env.PORT || 3000);
  const build = await import(pathToFileURL(buildPath).href);
  try {
    await build.entry.module.initializeRomanRuntime();
  } catch {
    console.error("[Roman] Could not prepare the quota spend ledger. Check migrations and SQL access before retrying.");
    process.exit(1);
  }
  const app = createRomanServer(build);
  const server = app.listen(port, process.env.HOST || undefined, () => {
    console.log(`[Roman] HTTP server listening on port ${server.address().port}`);
  });
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => server.close());
  }
}
