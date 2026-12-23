import assert from "node:assert/strict";
import test from "node:test";
import { columnLineage } from "./columns.ts";
import { DEFAULT_SETTINGS, sampleProject } from "./sample.ts";

test("a model missing from the column_lineage file still uses the SQL path", () => {
  const project = sampleProject();
  project.columnEdges = [
    {
      node: "other_model",
      column: "lead_guid",
      parent: "stg_orders",
      parentColumn: "status",
      via: "direct",
      parentKind: "model",
    },
  ];
  const trace = columnLineage(project, DEFAULT_SETTINGS, "fct_order_lines", "order_status");
  assert.deepEqual(
    trace.paths[0]?.map((step) => `${step.label}.${step.column}`),
    ["erp.orders.status", "stg_orders.status", "int_order_payments.status", "fct_order_lines.order_status"],
  );
});

test("a renamed column follows the source through staging", () => {
  const trace = columnLineage(sampleProject(), DEFAULT_SETTINGS, "fct_order_lines", "order_status");
  const path = trace.paths[0]?.map((step) => `${step.label}.${step.column}`);
  assert.deepEqual(path, ["erp.orders.status", "stg_orders.status", "int_order_payments.status", "fct_order_lines.order_status"]);
  assert.equal(trace.paths[0]?.at(-1)?.via, "rename");
  assert.equal(trace.paths[0]?.at(-1)?.from, "status");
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

test("select * passes through columns known upstream", () => {
  const project = sampleProject();
  project.models.push({
    name: "orders_latest",
    description: "",
    sql: "select * from {{ ref('stg_orders') }}\n",
  });
  const trace = columnLineage(project, DEFAULT_SETTINGS, "orders_latest", "status");
  assert.deepEqual(
    trace.paths[0]?.map((step) => `${step.label}.${step.column}`),
    ["erp.orders.status", "stg_orders.status", "orders_latest.status"],
  );
  assert.equal(trace.paths[0]?.at(-1)?.via, "direct");
  assert.ok(trace.columns.includes("order_id"));
  assert.ok(trace.columns.includes("subtotal"));
  const fromStaging = columnLineage(project, DEFAULT_SETTINGS, "stg_orders", "status");
  assert.ok(fromStaging.downstream.some((step) => step.label === "orders_latest" && step.column === "status"));
});

test("select * except drops the excluded column", () => {
  const project = sampleProject();
  project.models.push({
    name: "orders_public",
    description: "",
    sql: "select * except (status) from {{ ref('stg_orders') }}\n",
  });
  const trace = columnLineage(project, DEFAULT_SETTINGS, "orders_public", "order_id");
  assert.equal(trace.paths[0]?.at(-1)?.via, "direct");
  assert.equal(trace.columns.includes("status"), false);
  assert.ok(trace.columns.includes("order_id"));
  const excluded = columnLineage(project, DEFAULT_SETTINGS, "orders_public", "status");
  assert.equal(excluded.paths[0]?.some((step) => step.column === "status" && step.id === "stg_orders"), false);
});

test("a source column list resolves select *", () => {
  const project = sampleProject();
  const orders = project.sources.find((source) => source.table === "orders");
  if (orders) orders.columns = [{ name: "status", description: "" }, { name: "order_id", description: "" }];
  project.models.push({
    name: "raw_orders",
    description: "",
    sql: "select * exclude (order_id) from {{ source('erp', 'orders') }}\n",
  });
  const trace = columnLineage(project, DEFAULT_SETTINGS, "raw_orders", "status");
  assert.equal(trace.paths[0]?.at(-1)?.via, "direct");
  assert.equal(trace.paths[0]?.[0]?.label, "erp.orders");
  assert.equal(trace.columns.includes("order_id"), false);
});

test("an unqualified column is carried from the input that has it", () => {
  const project = sampleProject();
  project.models.push({
    name: "stg_leads",
    description: "",
    sql: "select lead_guid, customer_id from {{ source('erp', 'customers') }}\n",
  });
  project.models.push({
    name: "lead_orders",
    description: "",
    sql: `select lead_guid
from {{ ref('stg_leads') }} leads
join {{ ref('stg_orders') }} orders on leads.customer_id = orders.customer_id
`,
  });
  const trace = columnLineage(project, DEFAULT_SETTINGS, "lead_orders", "lead_guid");
  assert.ok(trace.paths[0]?.some((step) => step.id === "stg_leads" && step.column === "lead_guid"));
  assert.notEqual(trace.paths[0]?.at(-1)?.via, "here");
});

test("a star macro carries a documented column through", () => {
  const project = sampleProject();
  project.models.push({
    name: "orders_passthrough",
    description: "",
    columns: [{ name: "status", description: "Carried through from staging." }],
    sql: "select {{ dbt_utils.star(from=ref('stg_orders')) }} from {{ ref('stg_orders') }}\n",
  });
  const trace = columnLineage(project, DEFAULT_SETTINGS, "orders_passthrough", "status");
  assert.equal(trace.paths[0]?.at(-1)?.via, "direct");
  assert.ok(trace.paths[0]?.some((step) => step.id === "stg_orders" && step.column === "status"));
});

test("a configured alias still resolves the model", () => {
  const project = sampleProject();
  project.models.push({
    name: "orders_latest",
    description: "",
    sql: "{{ config(alias='orders_slim') }}\nselect status from {{ ref('stg_orders') }}\n",
  });
  project.models.push({
    name: "orders_mart",
    description: "",
    sql: "select status from {{ ref('orders_latest') }}\n",
  });
  const trace = columnLineage(project, DEFAULT_SETTINGS, "orders_mart", "status");
  assert.ok(trace.paths[0]?.some((step) => step.id === "orders_latest"));
  assert.ok(trace.paths[0]?.some((step) => step.id === "stg_orders"));
});

test("a star call next to an audit column still carries the upstream column", () => {
  const project = sampleProject();
  project.models.push({
    name: "orders_open",
    description: "",
    columns: [{ name: "status", description: "Carried through from staging." }],
    sql: "select {{ dbt_utils.star(from=ref('stg_orders')) }}, current_timestamp() as load_dts from {{ ref('stg_orders') }}\n",
  });
  const trace = columnLineage(project, DEFAULT_SETTINGS, "orders_open", "status");
  assert.equal(trace.paths[0]?.at(-1)?.via, "direct");
  assert.ok(trace.paths[0]?.some((step) => step.id === "stg_orders" && step.column === "status"));
});

test("downstream ref with a version argument is still followed", () => {
  const project = sampleProject();
  project.models.push({
    name: "orders_v",
    description: "",
    sql: "select status from {{ ref('stg_orders', version=1) }}\n",
  });
  const trace = columnLineage(project, DEFAULT_SETTINGS, "stg_orders", "status");
  assert.ok(trace.downstream.some((step) => step.id === "orders_v" && step.column === "status"));
});
