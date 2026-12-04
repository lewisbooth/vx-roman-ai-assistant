import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { responseInputTokenCeiling, TEXT_MODEL_CONTEXT_TOKENS } from "../usage/response.server.ts";

const call = {
  type: "function_call",
  call_id: "read-1",
  name: "search_products",
  arguments: JSON.stringify({ query: "motorised blinds" }),
};

function output(value) {
  return { type: "function_call_output", call_id: call.call_id, output: value };
}

test("ordinary tool rounds reserve for their serialized text including tool outputs", () => {
  const request = {
    input: [
      { role: "user", content: "Show me alternatives." },
      call,
      output(JSON.stringify({ title: "Écru" })),
      output([{ type: "input_text", text: "Second result" }]),
    ],
    instructions: "Compare the available products.",
  };
  assert.equal(
    responseInputTokenCeiling(request),
    2 * Buffer.byteLength(JSON.stringify(request), "utf8") + 8_192,
  );
  assert.equal(responseInputTokenCeiling({ input: "Hello" }), 8_226);
  assert.equal(
    responseInputTokenCeiling({ input: [call, output("x".repeat(TEXT_MODEL_CONTEXT_TOKENS))] }),
    TEXT_MODEL_CONTEXT_TOKENS,
  );
});

test("provider-owned context and media retain the full reservation", () => {
  const image = { type: "input_image", image_url: "https://fixture.invalid/blind.jpg", detail: "high" };
  const pdf = { type: "input_file", file_id: "file-fixture" };
  for (const item of [
    { type: "reasoning", id: "reasoning-1", summary: [], encrypted_content: "opaque" },
    { type: "compaction", encrypted_content: "opaque" },
    { type: "item_reference", id: "previous-item" },
    { role: "user", content: [image] },
    { role: "user", content: [pdf] },
    output([image]),
    output([{ type: "input_text", text: "The guide" }, pdf]),
  ]) {
    assert.equal(responseInputTokenCeiling({ input: [call, item] }), TEXT_MODEL_CONTEXT_TOKENS);
  }
  assert.equal(
    responseInputTokenCeiling({ input: "Hello", context_management: [{ type: "compaction" }] }),
    TEXT_MODEL_CONTEXT_TOKENS,
  );
});
