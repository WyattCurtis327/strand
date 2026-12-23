import assert from "node:assert/strict";
import test from "node:test";
import { columnLineage } from "./columns.ts";
import { DEFAULT_SETTINGS, sampleProject } from "./sample.ts";

test("a renamed column follows the source through staging", () => {
  const trace = columnLineage(sampleProject(), DEFAULT_SETTINGS, "fct_order_lines", "order_status");
  const path = trace.paths[0]?.map((step) => `${step.label}.${step.column}`);
  assert.deepEqual(path, ["erp.orders.status", "stg_orders.status", "int_order_payments.status", "fct_order_lines.order_status"]);
  assert.equal(trace.paths[0]?.at(-1)?.via, "rename");
});

test("an aggregate column names the source column it sums", () => {
  const trace = columnLineage(sampleProject(), DEFAULT_SETTINGS, "int_order_payments", "captured_amount");
  const path = trace.paths[0]?.map((step) => `${step.label}.${step.column}`);
  assert.deepEqual(path, ["payments.charges.amount", "stg_charges.amount", "int_order_payments.captured_amount"]);
  assert.equal(trace.paths[0]?.at(-1)?.via, "expression");
  assert.match(trace.paths[0]?.at(-1)?.expression ?? "", /sum\s*\(\s*amount\s*\)/i);
});

test("downstream models that still carry the column are listed", () => {
  const trace = columnLineage(sampleProject(), DEFAULT_SETTINGS, "stg_orders", "status");
  const names = trace.downstream.map((step) => `${step.label}.${step.column}`);
  assert.ok(names.includes("int_order_payments.status"));
  assert.ok(names.includes("fct_order_lines.order_status"));
});
