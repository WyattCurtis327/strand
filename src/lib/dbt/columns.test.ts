import assert from "node:assert/strict";
import test from "node:test";
import { columnLineage, searchFields } from "./columns.ts";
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

test("a column used only in a join or filter is still downstream", () => {
  const project = sampleProject();
  project.models.push({
    name: "orders_keyed",
    description: "",
    sql: `select order_id
from {{ ref('stg_orders') }} orders
join {{ ref('stg_customers') }} customers on orders.customer_id = customers.customer_id
where orders.status = 'paid'
`,
  });
  const joined = columnLineage(project, DEFAULT_SETTINGS, "stg_orders", "customer_id");
  assert.equal(joined.downstream.find((step) => step.id === "orders_keyed")?.via, "join");
  const filtered = columnLineage(project, DEFAULT_SETTINGS, "stg_orders", "status");
  assert.equal(filtered.downstream.find((step) => step.id === "orders_keyed")?.via, "filter");
});

test("a rename keeps the upstream description and a calculation does not", () => {
  const project = sampleProject();
  const staging = project.models.find((model) => model.name === "stg_orders");
  assert.ok(staging);
  staging.columns = [{ name: "status", description: "Order state from the source system." }];
  const trace = columnLineage(project, DEFAULT_SETTINGS, "fct_order_lines", "order_status");
  assert.equal(trace.paths[0]?.at(-1)?.description, "Order state from the source system.");
  const amount = columnLineage(project, DEFAULT_SETTINGS, "int_order_payments", "captured_amount");
  assert.equal(amount.paths[0]?.at(-1)?.description ?? "", "");
});

test("the trail says when a star or a raw table cannot be followed", () => {
  const project = sampleProject();
  const orders = project.sources.find((source) => source.table === "orders");
  if (orders) orders.columns = [];
  project.models.push({
    name: "raw_passthrough",
    description: "",
    sql: "select * from {{ source('erp', 'orders') }}\n",
  });
  project.models.push({
    name: "hardcoded",
    description: "",
    sql: "select status from raw_orders\n",
  });
  project.models.push({
    name: "py_orders",
    description: "",
    sql: "def model(dbt, session):\n    return session.table('orders')\n",
  });
  const star = columnLineage(project, DEFAULT_SETTINGS, "raw_passthrough", "status");
  assert.match(star.paths[0]?.at(-1)?.note ?? "", /select \*/);
  const raw = columnLineage(project, DEFAULT_SETTINGS, "hardcoded", "status");
  assert.match(raw.paths[0]?.[0]?.note ?? "", /table name/);
  const python = columnLineage(project, DEFAULT_SETTINGS, "py_orders", "status");
  assert.match(python.paths[0]?.[0]?.note ?? "", /Python/);
});

test("a field search lists the model and the name it came in as", () => {
  const hits = searchFields(sampleProject(), "order_status");
  const found = hits.find((hit) => hit.model === "fct_order_lines" && hit.column === "order_status");
  assert.ok(found);
  assert.equal(found?.from, "status");
});
