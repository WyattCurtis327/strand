import assert from "node:assert/strict";
import test from "node:test";
import { compileModel } from "./compile.ts";
import { parseProjectLocator, pickSqlFiles, projectFromFiles, readDirectory, type DirectoryEntry } from "./project-import.ts";
import { describeTest } from "./test-doc.ts";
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
    a:
      +schema: staging_a
    b:
      +database: bronze_cat
      +schema: staging_b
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
    description: Operational system.
    database: northline
    schema: bronze
    loaded_at_field: _loaded_at
    freshness:
      warn_after: {count: 12, period: hour}
    tables:
      - name: orders
        identifier: raw_orders
        description: Order headers
        columns:
          - name: order_id
            description: Primary key.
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
  assert.equal(staging?.schema, "staging_a");
  assert.equal(staging?.columns?.[0]?.description, "Primary key.");
  const extra = loaded.project.models.find((model) => model.name === "stg_orders_2");
  assert.equal(extra?.folder, "b");
  assert.equal(extra?.schema, "staging_b");
  assert.equal(extra?.database, "bronze_cat");
  assert.equal(loaded.project.sources[0]?.table, "orders");
  assert.equal(loaded.project.sources[0]?.identifier, "raw_orders");
  assert.equal(loaded.project.sources[0]?.description, "Order headers");
  assert.equal(loaded.project.sources[0]?.loadedAt, "_loaded_at");
  assert.equal(loaded.project.sources[0]?.freshness, "warn after 12 hours");
  assert.equal(loaded.project.sources[0]?.columns?.[0]?.description, "Primary key.");
  assert.ok(loaded.project.models.every((model) => !model.sql.includes("select 9")));

  const compiled = compileModel("stg_orders", loaded.project, {
    ...DEFAULT_SETTINGS,
    database: loaded.database,
    schema: loaded.schema,
  });
  assert.match(compiled.sql, /`northline`\.`bronze`\.`raw_orders`/);
});

test("whitespace-controlled macros are loaded and expanded", () => {
  const loaded = projectFromFiles(
    [
      { path: "dbt_project.yml", text: "name: pc\n" },
      {
        path: "macros/src.sql",
        text: "{%- macro pc_src(name) -%}\n{{ source('spoke', name) }}\n{%- endmacro -%}\n",
      },
      { path: "models/uses_src.sql", text: "select * from {{ pc_src('conversation') }}\n" },
      {
        path: "models/sources.yml",
        text: "sources:\n  - name: spoke\n    database: silver\n    schema: spoke\n    tables:\n      - name: conversation\n",
      },
    ],
    { kind: "folder", label: "pc" },
  );
  assert.equal(loaded.project.macros?.some((macro) => macro.name === "pc_src"), true);
  const compiled = compileModel("uses_src", loaded.project, { ...DEFAULT_SETTINGS, database: "silver", schema: "spoke" });
  assert.match(compiled.sql, /conversation/);
  assert.doesNotMatch(compiled.sql, /pc_src\s*\(/);
});

test("macros and docs expand, and models past the cap stay searchable", () => {
  const loaded = projectFromFiles(
    [
      {
        path: "dbt_project.yml",
        text: "name: northline\nmodels:\n  northline:\n    +database: \"{{ env_var('DBT_LANDING_CATALOG') }}\"\n",
      },
      {
        path: "macros/keys.sql",
        text: "{% macro lead_nk(guid, code) %}\nmd5({{ guid }} || {{ code }})\n{% endmacro %}\n",
      },
      {
        path: "models/docs.md",
        text: "{% docs order_headers %}\nOrder headers from the source.\n{% enddocs %}\n",
      },
      {
        path: "models/sources.yml",
        text: "sources:\n  - name: erp\n    tables:\n      - name: orders\n        description: \"{{ doc('order_headers') }}\"\n",
      },
      {
        path: "models/a.sql",
        text: "select {{ env_var('DBT_LANDING_CATALOG') }} as catalog, {{ lead_nk('a.guid', 'a.code') }} as lead_nk\n",
      },
      { path: "models/b.sql", text: "select 2 as order_id\n" },
    ],
    { kind: "folder", label: "demo" },
    "",
    { modelLimit: 1, byteBudget: 10_000_000 },
  );

  assert.deepEqual(loaded.envKeys, ["DBT_LANDING_CATALOG"]);
  assert.match(loaded.project.databaseTemplate ?? "", /DBT_LANDING_CATALOG/);
  assert.equal(loaded.project.sources[0]?.description, "Order headers from the source.");
  assert.equal(loaded.project.models.length, 2);
  assert.ok(loaded.project.models.some((model) => model.unloaded));
  const compiled = compileModel("a", loaded.project, { ...DEFAULT_SETTINGS, database: loaded.database, schema: loaded.schema });
  assert.match(compiled.sql, /md5\(a\.guid \|\| a\.code\)/);
  assert.match(compiled.sql, /DBT_LANDING_CATALOG/);
  const named = compileModel("a", loaded.project, {
    ...DEFAULT_SETTINGS,
    database: loaded.database,
    schema: loaded.schema,
    env: [{ key: "DBT_LANDING_CATALOG", value: "landing" }],
  });
  assert.match(named.sql, /\blanding\b/);
  assert.ok(!named.warnings.some((warning) => warning.includes("lead_nk")));
});

test("installed package macros expand and package models stay out", () => {
  const loaded = projectFromFiles(
    [
      { path: "dbt_project.yml", text: "name: northline\n" },
      { path: "packages.yml", text: "packages:\n  - package: dbt-labs/dbt_utils\n" },
      {
        path: "dbt_packages/dbt_utils/macros/star.sql",
        text: "{% macro star(from) %}{{ from }}.*{% endmacro %}\n",
      },
      { path: "dbt_packages/dbt_utils/models/skip.sql", text: "select 9 as nope\n" },
      { path: "models/use_star.sql", text: "select {{ star('orders') }}\n" },
    ],
    { kind: "folder", label: "demo" },
  );
  assert.equal(loaded.project.models.some((model) => model.name === "skip"), false);
  assert.equal(loaded.project.macros?.some((macro) => macro.name === "star" && macro.package === "dbt_utils"), true);
  assert.ok(loaded.issues.some((issue) => issue.includes("Loaded 1 macros")));
  const compiled = compileModel("use_star", loaded.project, { ...DEFAULT_SETTINGS, database: loaded.database, schema: loaded.schema });
  assert.match(compiled.sql, /orders\.\*/);
  assert.ok(!compiled.warnings.some((warning) => warning.includes("star")));
});

test("pickSqlFiles takes a model from every directory before filling one", () => {
  const picked = pickSqlFiles(
    [
      { path: "models/bronze/1.sql", text: "a" },
      { path: "models/bronze/2.sql", text: "a" },
      { path: "models/silver/nested/3.sql", text: "b" },
    ],
    2,
    1000,
  );
  assert.equal(picked.omitted, 1);
  assert.deepEqual(
    picked.files.map((file) => file.path),
    ["models/bronze/1.sql", "models/silver/nested/3.sql"],
  );
});

test("source and model meta are kept from YAML", () => {
  const loaded = projectFromFiles(
    [
      { path: "dbt_project.yml", text: "name: northline\n" },
      {
        path: "models/sources.yml",
        text: `sources:
  - name: heloc_cdc
    meta:
      owner: source
    tables:
      - name: dialerleads
        config:
          meta:
            business_keys: [lead_id]
            order_by: [ingest_datetime]
`,
      },
      {
        path: "models/schema.yml",
        text: `models:
  - name: slv_dialerleads
    meta:
      business_keys: [lead_id]
`,
      },
      { path: "models/slv_dialerleads.sql", text: "select 1\n" },
    ],
    { kind: "folder", label: "demo" },
  );
  assert.deepEqual(loaded.project.sources[0]?.meta, {
    owner: "source",
    business_keys: ["lead_id"],
    order_by: ["ingest_datetime"],
  });
  assert.deepEqual(loaded.project.models[0]?.meta, { business_keys: ["lead_id"] });
});

test("project structure separates models from snapshots, seeds, tests, and analyses", () => {
  const loaded = projectFromFiles(
    [
      {
        path: "dbt_project.yml",
        text: `name: northline
model-paths: [models]
macro-paths: [macros]
snapshot-paths: [snapshots]
seed-paths: [seeds]
test-paths: [tests]
analysis-paths: [analyses]
`,
      },
      { path: "packages.yml", text: "packages:\n  - package: dbt-labs/dbt_utils\n" },
      { path: "models/staging/orders.sql", text: "select 1 as order_id\n" },
      { path: "snapshots/orders_snapshot.sql", text: "{% snapshot orders_snapshot %}select 1{% endsnapshot %}\n" },
      { path: "seeds/status_codes.csv", text: "code,label\nok,ready\n" },
      {
        path: "seeds/_seeds.yml",
        text: `seeds:
  - name: status_codes
    description: Status lookup.
    columns:
      - name: code
        description: Short code.
`,
      },
      { path: "tests/orders_positive.sql", text: "select * from {{ ref('orders') }} where order_id < 0\n" },
      { path: "analyses/order_shape.sql", text: "select count(*) from {{ ref('orders') }}\n" },
      { path: "macros/keys.sql", text: "{% macro order_key(col) %}{{ col }}{% endmacro %}\n" },
    ],
    { kind: "folder", label: "demo" },
  );
  assert.deepEqual(
    loaded.project.models.map((model) => model.name),
    ["orders"],
  );
  assert.equal(loaded.project.models[0]?.folder, "staging");
  assert.deepEqual(
    loaded.project.nodes?.map((node) => `${node.kind}:${node.name}`),
    ["analysis:order_shape", "seed:status_codes", "snapshot:orders_snapshot", "test:orders_positive"],
  );
  assert.deepEqual(loaded.project.packages, ["dbt-labs/dbt_utils"]);
  assert.equal(loaded.project.macros?.some((macro) => macro.name === "order_key"), true);
  assert.deepEqual(loaded.project.layout?.seeds, ["seeds"]);
  assert.match(loaded.project.nodes?.find((node) => node.kind === "analysis")?.text ?? "", /count\(\*\)/);
  assert.match(loaded.project.nodes?.find((node) => node.kind === "test")?.text ?? "", /order_id < 0/);
  const seed = loaded.project.nodes?.find((node) => node.kind === "seed");
  assert.equal(seed?.description, "Status lookup.");
  assert.equal(seed?.rows, 1);
  assert.match(seed?.text ?? "", /ok,ready/);
  assert.equal(seed?.columns?.[0]?.description, "Short code.");
});

test("a singular test says which model it checks", () => {
  const lines = describeTest("select * from {{ ref('orders') }} where order_id < 0\n");
  assert.match(lines.join(" "), /failures/);
  assert.match(lines.join(" "), /Checks orders/);
});

test("readDirectory walks nested folders and skips package builds", async () => {
  const file = (name: string, text: string): DirectoryEntry => ({
    kind: "file",
    name,
    getFile: async () => new File([text], name),
  });
  const dir = (name: string, children: Record<string, DirectoryEntry>): DirectoryEntry => ({
    kind: "directory",
    name,
    entries: async function* () {
      for (const [childName, child] of Object.entries(children)) yield [childName, child];
    },
  });
  const tree = dir("pilot", {
    "dbt_project.yml": file("dbt_project.yml", "name: pilot\n"),
    models: dir("models", {
      bronze: dir("bronze", { "a.sql": file("a.sql", "select 1") }),
      target: dir("target", { "skip.sql": file("skip.sql", "select 9") }),
      silver: dir("silver", {
        nested: dir("nested", { "b.sql": file("b.sql", "select 2") }),
      }),
    }),
    dbt_packages: dir("dbt_packages", {
      dbt_utils: dir("dbt_utils", {
        macros: dir("macros", { "star.sql": file("star.sql", "{% macro star() %}1{% endmacro %}") }),
        models: dir("models", { "no.sql": file("no.sql", "select 9") }),
      }),
    }),
  });
  const files = await readDirectory(tree, "pilot");
  assert.deepEqual(
    files.map((item) => item.path).sort(),
    ["pilot/dbt_packages/dbt_utils/macros/star.sql", "pilot/dbt_project.yml", "pilot/models/bronze/a.sql", "pilot/models/silver/nested/b.sql"],
  );
  const seen: string[] = [];
  await readDirectory(tree, "pilot", [], (progress) => seen.push(progress.label));
  assert.deepEqual(seen, ["Reading 1 file…", "Reading 2 files…", "Reading 3 files…", "Reading 4 files…"]);
});

test("readDirectory keeps the column_lineage parquet and skips the rest of target", async () => {
  const file = (name: string, text: string): DirectoryEntry => ({
    kind: "file",
    name,
    getFile: async () => new File([text], name),
  });
  const dir = (name: string, children: Record<string, DirectoryEntry>): DirectoryEntry => ({
    kind: "directory",
    name,
    entries: async function* () {
      for (const [childName, child] of Object.entries(children)) yield [childName, child];
    },
  });
  const tree = dir("pilot", {
    "dbt_project.yml": file("dbt_project.yml", "name: pilot\n"),
    target: dir("target", {
      compiled: dir("compiled", { "skip.sql": file("skip.sql", "select 9") }),
      metadata: dir("metadata", {
        private: dir("private", {
          metadata: dir("metadata", {
            compile: dir("compile", {
              column_lineage: dir("column_lineage", { "v1_0.parquet": file("v1_0.parquet", "parquet") }),
              columns: dir("columns", { "v1_0.parquet": file("v1_0.parquet", "columns") }),
            }),
          }),
        }),
      }),
    }),
  });
  const files = await readDirectory(tree, "pilot");
  assert.deepEqual(
    files.lineage.map((item) => item.path),
    ["pilot/target/metadata/private/metadata/compile/column_lineage/v1_0.parquet"],
  );
  assert.equal(files.some((item) => item.path.includes("compiled")), false);
});
