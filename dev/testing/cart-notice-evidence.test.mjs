import assert from "node:assert/strict";
import { test } from "node:test";
import { CART_NOTICE_OBSERVATION_MS, cartNoticeStatus } from "./cart-notice-evidence.mjs";

test("the sample notice grade keeps an inclusive 4.5–7 second window", () => {
  const complete = { appearedUtc: "present", dismissedUtc: "present" };
  assert.equal(cartNoticeStatus({ ...complete, durationMs: 4_499 }), "FAIL");
  assert.equal(cartNoticeStatus({ ...complete, durationMs: 4_500 }), "PASS");
  assert.equal(cartNoticeStatus({ ...complete, durationMs: 7_000 }), "PASS");
  assert.equal(cartNoticeStatus({ ...complete, durationMs: 7_001 }), "FAIL");
  assert.equal(cartNoticeStatus({ appearedUtc: "present", dismissedUtc: null }), "BLOCKED");
  assert.ok(CART_NOTICE_OBSERVATION_MS > 7_000);
});
