import { index, route, type RouteConfig } from "@react-router/dev/routes";

export default [
  index("routes/_index/route.tsx", { id: "routes/_index" }),
  route("app", "routes/app.tsx", [
    index("routes/app._index.tsx"),
    route("api-errors", "routes/app.api-errors.tsx"),
    route("quota", "routes/app.quota.tsx"),
    route("conversations/:id", "routes/app.conversations.$id.tsx", [
      route("media/:assetType/:assetId", "routes/app.conversations.$id.media.$assetType.$assetId.tsx"),
    ]),
  ]),
  route("auth/login", "routes/auth.login/route.tsx", { id: "routes/auth.login" }),
  route("auth/*", "routes/auth.$.tsx"),
  route("api/conversations/:id", "routes/api.conversations.$id.ts", [
    route("end", "routes/api.conversations.$id.end.ts"),
    route("events", "routes/api.conversations.$id.events.ts"),
    route("history", "routes/api.conversations.$id.history.ts"),
    route("journey", "routes/api.conversations.$id.journey.ts"),
    route("measurements", "routes/api.conversations.$id.measurements.ts"),
    route("messages", "routes/api.conversations.$id.messages.ts"),
    route("tools/:invocationId/claim", "routes/api.conversations.$id.tools.$invocationId.claim.ts"),
    route("tools/:invocationId/result", "routes/api.conversations.$id.tools.$invocationId.result.ts"),
    route("voice", "routes/api.conversations.$id.voice.ts", [
      route(":voiceId/answers", "routes/api.conversations.$id.voice.$voiceId.answers.ts"),
      route(":voiceId/heartbeat", "routes/api.conversations.$id.voice.$voiceId.heartbeat.ts"),
      route(":voiceId/media-activity", "routes/api.conversations.$id.voice.$voiceId.media-activity.ts"),
      route(":voiceId/ready", "routes/api.conversations.$id.voice.$voiceId.ready.ts"),
      route(":voiceId/stop", "routes/api.conversations.$id.voice.$voiceId.stop.ts"),
    ]),
  ]),
  route("api/gallery/:ownerId/:operation", "routes/api.gallery.$ownerId.$operation.ts"),
  route("api/gallery/:ownerId/media/:assetType/:assetId", "routes/api.gallery.$ownerId.media.$assetType.$assetId.ts"),
  route("api/storefront/availability", "routes/api.storefront.availability.ts"),
  route("api/storefront/bootstrap", "routes/api.storefront.bootstrap.ts"),
  route("api/storefront/gallery", "routes/api.storefront.gallery.ts"),
  route("health/live", "routes/health.live.ts"),
  route("health/ready", "routes/health.ready.ts"),
  route("webhooks/app/scopes_update", "routes/webhooks.app.scopes_update.tsx"),
  route("webhooks/app/uninstalled", "routes/webhooks.app.uninstalled.tsx"),
] satisfies RouteConfig;
