import assert from "node:assert/strict";
import test from "node:test";
import { compileModel } from "./compile.ts";
import { parseProjectLocator, projectFromFiles } from "./project-import.ts";
import { DEFAULT_SETTINGS } from "./sample.ts";

test("parseProjectLocator accepts owner/repo and github tree urls", () => {
  assert.deepEqual(parseProjectLocator("dbt-labs/jaffle_shop.git"), {
    owner: "dbt-labs",
    repo: "jaffle_shop",
    ref: "",
    subdir: "",
  });
  assert.deepEqual(parseProjectLocator("https://github.com/acme/warehouse/tree/main/transform", "dev"), {
    owner: "acme",
    repo: "warehouse",
    ref: "dev",
    subdir: "transform",
  });
  assert.deepEqual(parseProjectLocator("https://github.com/acme/warehouse/blob/main/models/stg_orders.sql"), {
    owner: "acme",
    repo: "warehouse",
    ref: "main",
    subdir: "models",
  });
  const bad = parseProjectLocator("not a repo");
  assert.ok("error" in bad);
});

test("projectFromFiles reads models, sources, vars, and package notes", () => {
  const loaded = projectFromFiles(
    [
      {
        path: "warehouse/dbt_project.yml",
        text: `name: northline
model-paths: ["models"]
vars:
  cost_center: wholesale
models:
  northline:
    +schema: marts
`,
      },
      {
        path: "warehouse/packages.yml",
        text: `packages:
  - package: dbt-labs/dbt_utils
    version: 1.1.1
`,
      },
      {
        path: "warehouse/models/sources.yml",
        text: `sources:
  - name: erp
    database: northline
    schema: bronze
    tables:
      - name: orders
        identifier: raw_orders
        description: Order headers
`,
      },
      {
        path: "warehouse/models/a/stg_orders.sql",
        text: "select order_id from {{ source('erp', 'orders') }}\n",
      },
      {
        path: "warehouse/models/b/stg_orders.sql",
        text: "select 2 as order_id\n",
      },
      {
        path: "warehouse/models/schema.yml",
        text: `models:
  - name: stg_orders
    description: Staging orders.
    columns:
      - name: order_id
        description: Primary key.
`,
      },
      {
        path: "warehouse/target/compiled/skip.sql",
        text: "select 9",
      },
    ],
    { kind: "folder", label: "warehouse" },
    "warehouse",
  );

  assert.equal(loaded.project.name, "northline");
  assert.equal(loaded.schema, "marts");
  assert.equal(loaded.database, "northline");
  assert.deepEqual(loaded.project.vars, [{ key: "cost_center", value: "wholesale" }]);
  assert.ok(loaded.issues.some((issue) => issue.includes("dbt-labs/dbt_utils")));
  const staging = loaded.project.models.find((model) => model.name === "stg_orders");
  assert.equal(staging?.description, "Staging orders.");
  assert.equal(staging?.folder, "a");
  assert.equal(staging?.columns?.[0]?.description, "Primary key.");
  const extra = loaded.project.models.find((model) => model.name === "stg_orders_2");
  assert.equal(extra?.folder, "b");
  assert.equal(loaded.project.sources[0]?.table, "orders");
  assert.equal(loaded.project.sources[0]?.identifier, "raw_orders");
  assert.ok(loaded.project.models.every((model) => !model.sql.includes("select 9")));

  const compiled = compileModel("stg_orders", loaded.project, {
    ...DEFAULT_SETTINGS,
    database: loaded.database,
    schema: loaded.schema,
  });
  assert.match(compiled.sql, /`northline`\.`bronze`\.`raw_orders`/);
});
