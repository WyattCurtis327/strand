import assert from "node:assert/strict";
import test from "node:test";
import { edgesFromRows, isColumnLineageParquet } from "./column-lineage-file.ts";
import { columnLineage } from "./columns.ts";
import { DEFAULT_SETTINGS, sampleProject } from "./sample.ts";

test("the fusion column_lineage parquet path is recognized", () => {
  assert.equal(
    isColumnLineageParquet("dbt/target/metadata/private/metadata/compile/column_lineage/v1_0.parquet"),
    true,
  );
  assert.equal(isColumnLineageParquet("dbt/target/metadata/private/metadata/compile/columns/v1_0.parquet"), false);
  assert.equal(isColumnLineageParquet("dbt/target/compiled/model.sql"), false);
});

test("dbt column_lineage rows use to_ and from_ columns", () => {
  const { edges, mapped } = edgesFromRows([
    {
      to_node_unique_id: "model.dbt_prism_pilot.slv_conf_lead_transaction_association_hb",
      to_column_name: "lead_guid",
      from_node_unique_id: "model.dbt_prism_pilot.slv_conf_lead",
      from_column_name: "lead_guid",
      lineage_kind: "passthrough",
      ingested_at: "2026-12-22T00:00:00Z",
    },
    {
      to_node_unique_id: "model.dbt_prism_pilot.slv_conf_lead",
      to_column_name: "lead_guid",
      from_node_unique_id: "source.dbt_prism_pilot.raw.leads",
      from_column_name: "lead_id",
      lineage_kind: "renamed",
    },
  ]);
  assert.equal(mapped, true);
  assert.equal(edges[0]?.node, "slv_conf_lead_transaction_association_hb");
  assert.equal(edges[0]?.column, "lead_guid");
  assert.equal(edges[0]?.parent, "slv_conf_lead");
  assert.equal(edges[0]?.parentColumn, "lead_guid");
  assert.equal(edges[0]?.via, "direct");
  assert.equal(edges[1]?.parent, "source:raw.leads");
  assert.equal(edges[1]?.parentKind, "source");
  assert.equal(edges[1]?.parentColumn, "lead_id");
  assert.equal(edges[1]?.via, "rename");
});

test("versioned model ids and the info-schema parent/child columns resolve", () => {
  const versioned = edgesFromRows([
    {
      to_node_unique_id: "model.dbt_prism_pilot.slv_conf_lead.v2",
      to_column_name: "lead_guid",
      from_node_unique_id: "source.raw.leads",
      from_column_name: "lead_guid",
      lineage_kind: "identity",
    },
  ]);
  assert.equal(versioned.edges[0]?.node, "slv_conf_lead");
  assert.equal(versioned.edges[0]?.parent, "source:raw.leads");
  assert.equal(versioned.edges[0]?.via, "direct");

  const info = edgesFromRows([
    {
      child_node_unique_id: "model.prism.fct_orders",
      child_column_name: "amount",
      parent_node_unique_id: "model.prism.stg_orders",
      parent_column_name: "order_amount",
      evolution: "renamed",
    },
  ]);
  assert.equal(info.mapped, true);
  assert.equal(info.edges[0]?.node, "fct_orders");
  assert.equal(info.edges[0]?.parent, "stg_orders");
  assert.equal(info.edges[0]?.parentColumn, "order_amount");
  assert.equal(info.edges[0]?.via, "rename");
});

test("flat dbt column lineage rows become edges", () => {
  const { edges, mapped } = edgesFromRows([
    {
      unique_id: "model.prism.slv_conf_lead",
      column_name: "lead_guid",
      parent_unique_id: "model.prism.stg_conf_lead",
      parent_column_name: "lead_guid",
      relationship: "passthrough",
    },
    {
      unique_id: "model.prism.stg_conf_lead",
      column_name: "lead_guid",
      parent_unique_id: "source.prism.raw.leads",
      parent_column_name: "lead_guid",
      relationship: "passthrough",
    },
  ]);
  assert.equal(mapped, true);
  assert.equal(edges[0]?.node, "slv_conf_lead");
  assert.equal(edges[0]?.parent, "stg_conf_lead");
  assert.equal(edges[0]?.via, "direct");
  assert.equal(edges[1]?.parent, "source:raw.leads");
  assert.equal(edges[1]?.parentKind, "source");
});

test("recorded edges are followed instead of parsing SQL", () => {
  const project = sampleProject();
  project.columnEdges = [
    {
      node: "fct_order_lines",
      column: "order_status",
      parent: "stg_orders",
      parentColumn: "status",
      via: "rename",
      parentKind: "model",
    },
    {
      node: "stg_orders",
      column: "status",
      parent: "source:erp.orders",
      parentColumn: "status",
      via: "direct",
      parentKind: "source",
    },
  ];
  const trace = columnLineage(project, DEFAULT_SETTINGS, "fct_order_lines", "order_status");
  assert.deepEqual(
    trace.paths[0]?.map((step) => step.column),
    ["status", "status", "order_status"],
  );
  assert.equal(trace.paths[0]?.[0]?.id, "source:erp.orders");
  assert.equal(trace.paths[0]?.at(-1)?.via, "rename");
  assert.equal(trace.paths[0]?.at(-1)?.from, "status");
});
