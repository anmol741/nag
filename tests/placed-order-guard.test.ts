import { test } from "node:test";
import assert from "node:assert/strict";

const { rejectPlacedOrder } = await import("../lib/server/checkout");

const KEY = "3f2b8c1e-4a5d-4e6f-8a9b-0c1d2e3f4a5b";
const req = { idempotencyKey: KEY, expectedTotal: "32.42" };
const good = { orderId: 21400, orderNumber: "21400", total: "32.42", status: "on-hold", duplicate: false, idempotencyKey: KEY };

test("accepts the order created by this submit", () => {
  assert.equal(rejectPlacedOrder(good, req), null);
});

test("rejects an order whose idempotency key is missing", () => {
  const noKey: Partial<typeof good> = { ...good };
  delete noKey.idempotencyKey;
  assert.notEqual(rejectPlacedOrder(noKey, req), null);
});

test("matches idempotency keys case-insensitively", () => {
  assert.equal(rejectPlacedOrder({ ...good, idempotencyKey: KEY.toUpperCase() }, req), null);
});

test("rejects a stale previous order (cancelled, different total)", () => {
  const stale = { orderId: 21338, orderNumber: "21338", total: "10.02", status: "cancelled", duplicate: true };
  assert.notEqual(rejectPlacedOrder(stale, req), null);
});

test("rejects a different total even when the status looks fine", () => {
  assert.notEqual(rejectPlacedOrder({ ...good, total: "10.02" }, req), null);
});

test("rejects an order created with another idempotency key", () => {
  assert.notEqual(rejectPlacedOrder({ ...good, idempotencyKey: "00000000-0000-4000-8000-000000000000" }, req), null);
});

test("rejects missing or invalid order IDs", () => {
  assert.notEqual(rejectPlacedOrder(null, req), null);
  assert.notEqual(rejectPlacedOrder({ ...good, orderId: 0 }, req), null);
  assert.notEqual(rejectPlacedOrder({ ...good, orderId: "21400" }, req), null);
});
