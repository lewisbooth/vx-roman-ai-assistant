import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["shared/reply-stream.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const { parseReplyStreamEvent } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("reply stream permits only public draft fields and authoritative refresh signals", () => {
  const draft = { productIds: [], question: "Which room?", answers: ["Bedroom", "Kitchen"], text: "For your " };
  const event = { type: "draft", assistantId: "assistant-1", attempt: 1, draft };
  for (const valid of [event, { ...event, draft: null }, { type: "refresh" }])
    assert.deepEqual(parseReplyStreamEvent(valid), valid);
  for (const invalid of [
    { ...event, attempt: -1 },
    { ...event, attempt: 0.5 },
    { ...event, draft: { ...draft, memoryUpdate: {} } },
    { ...event, draft: { ...draft, productIds: ["unverified-url"] } },
    { ...event, draft: { ...draft, answers: ["Bedroom", "bedroom"] } },
    { ...event, draft: { ...draft, text: "Which room?" } },
    { ...event, draft: { ...draft, text: "Bedroom\u0000window" } },
    { ...event, draft: { ...draft, text: "x".repeat(2001) } },
    { type: "refresh", arguments: { private: true } },
  ]) assert.throws(() => parseReplyStreamEvent(invalid));
});
