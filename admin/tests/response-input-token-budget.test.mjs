import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { responseInputTokenBudget, TEXT_MODEL_CONTEXT_TOKENS } from "../usage/response.server.ts";

const call = {
  type: "function_call",
  call_id: "read-1",
  name: "search_products",
  arguments: JSON.stringify({ query: "motorised blinds" }),
};

function output(value) {
  return { type: "function_call_output", call_id: call.call_id, output: value };
}

test("ordinary tool rounds estimate their serialized text and retain a separate billing ceiling", () => {
  const request = {
    input: [
      { role: "user", content: "Show me alternatives." },
      call,
      output(JSON.stringify({ title: "Écru" })),
      output([{ type: "input_text", text: "Second result" }]),
    ],
    instructions: "Compare the available products.",
  };
  const bytes = Buffer.byteLength(JSON.stringify(request), "utf8");
  assert.deepEqual(responseInputTokenBudget(request), {
    maxInputTokens: 2 * bytes + 8_192,
    estimatedInputTokens: Math.ceil(bytes / 3) + 8_192,
  });
  assert.deepEqual(responseInputTokenBudget({ input: "Hello" }), {
    maxInputTokens: 8_226, estimatedInputTokens: 8_198,
  });
  assert.equal(
    responseInputTokenBudget({ input: [call, output("x".repeat(TEXT_MODEL_CONTEXT_TOKENS))] }).maxInputTokens,
    TEXT_MODEL_CONTEXT_TOKENS,
  );
});

test("provider-owned context and media use the ceiling, not the plain-text estimate", () => {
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
    assert.deepEqual(responseInputTokenBudget({ input: [call, item] }), { maxInputTokens: TEXT_MODEL_CONTEXT_TOKENS });
  }
  assert.deepEqual(
    responseInputTokenBudget({ input: "Hello", context_management: [{ type: "compaction" }] }),
    { maxInputTokens: TEXT_MODEL_CONTEXT_TOKENS },
  );
});
