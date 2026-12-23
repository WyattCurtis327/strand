import assert from "node:assert/strict";
import test from "node:test";
import { documentModel, toMarkdown } from "./analyze.ts";
import { compileModel } from "./compile.ts";
import { buildLineage } from "./lineage.ts";
import { DEFAULT_SETTINGS, sampleProject } from "./sample.ts";

test("ref uses that model's catalog and schema", () => {
  const project = sampleProject();
  const orders = project.models.find((model) => model.name === "stg_orders");
  assert.ok(orders);
  orders.database = "lake";
  orders.schema = "staging";
  const compiled = compileModel("dim_customers", project, {
    ...DEFAULT_SETTINGS,
    database: "northline",
    schema: "analytics",
  });
  assert.match(compiled.sql, /`lake`\.`staging`\.`stg_orders`/);
  assert.match(compiled.sql, /`northline`\.`analytics`\.`stg_customers`/);
});

test("northline models compile on databricks", () => {
  const project = sampleProject();
  const settings = { ...DEFAULT_SETTINGS };
  const fct = compileModel("fct_order_lines", project, settings);
  assert.equal(fct.warnings.length, 0, fct.warnings.join("\n"));
  assert.match(fct.sql, /md5\(concat_ws\('-', cast\(lines\.order_line_id as string\)\)\)/);
  assert.match(fct.sql, /`northline`\.`analytics`\.`int_order_payments`/);
  assert.match(fct.sql, /'wholesale'/);
  assert.match(fct.sql, /'2024-01-01'/);
  assert.doesNotMatch(fct.sql, /is_active/);
  assert.equal(fct.config.materialized, "table");
  assert.equal(fct.config.uniqueKey, "order_line_id");
  assert.deepEqual(fct.refs.sort(), ["dim_customers", "int_order_payments", "stg_order_lines"]);

  const prod = compileModel("fct_order_lines", project, { ...settings, targetName: "prod" });
  assert.match(prod.sql, /customers\.is_active/);

  const charges = compileModel("stg_charges", project, settings);
  assert.equal(charges.warnings.length, 0, charges.warnings.join("\n"));
  assert.match(charges.sql, /'failed', 'voided'/);
  assert.match(charges.sql, /`northline`\.`bronze_payments`\.`charges`/);

  const incrementalOff = compileModel("int_order_payments", project, settings);
  assert.equal(incrementalOff.warnings.length, 0, incrementalOff.warnings.join("\n"));
  assert.doesNotMatch(incrementalOff.sql, /max\(ordered_at\)/);
  assert.equal(incrementalOff.config.incrementalStrategy, "merge");

  const incrementalOn = compileModel("int_order_payments", project, { ...settings, incremental: true });
  assert.match(incrementalOn.sql, /from `northline`\.`analytics`\.`int_order_payments`/);
  assert.match(incrementalOn.sql, /max\(ordered_at\)/);

  const snow = compileModel("stg_orders", project, { ...settings, dialect: "snowflake" });
  assert.match(snow.sql, /NORTHLINE\.BRONZE_ERP\.ORDERS/);

  for (const model of project.models) {
    const result = compileModel(model.name, project, settings);
    assert.equal(result.warnings.length, 0, `${model.name}: ${result.warnings.join(" ")}`);
    assert.ok(result.sql.length > 20, model.name);
  }
});

test("unknown ref warns but still renders", () => {
  const project = sampleProject();
  project.models.push({
    name: "orphan",
    description: "",
    sql: "select * from {{ ref('missing_model') }}\n",
  });
  const result = compileModel("orphan", project, { ...DEFAULT_SETTINGS });
  assert.ok(result.warnings.some((w) => w.includes("missing_model")));
  assert.match(result.sql, /`northline`\.`analytics`\.`missing_model`/);
});

test("for filter and else branch", () => {
  const project = sampleProject();
  project.models.push({
    name: "loop_demo",
    description: "",
    sql: `{% set nums = [1, 2, 3] %}
select
{% for n in nums if n != 2 -%}
{{ n }}{% if not loop.last %},{% endif %}
{% endfor %}
{% if false %}
hidden
{% else %}
kept
{% endif %}
`,
  });
  const result = compileModel("loop_demo", project, { ...DEFAULT_SETTINGS });
  assert.equal(result.warnings.length, 0, result.warnings.join("\n"));
  assert.match(result.sql, /1,/);
  assert.match(result.sql, /3/);
  assert.doesNotMatch(result.sql, /\b2\b/);
  assert.doesNotMatch(result.sql, /hidden/);
  assert.match(result.sql, /kept/);
});

test("macro bodies and adapter.dispatch compile into the sql", () => {
  const project = sampleProject();
  project.name = "pc";
  project.macros = [
    { name: "pc_src", params: [{ name: "name" }], body: "\n{{ source('spoke', name) }}\n" },
    { name: "src", params: [{ name: "name" }], body: "\n{{ return(adapter.dispatch('src')(name)) }}\n" },
  ];
  project.sources.push({ source: "spoke", table: "conversation", database: "silver", schema: "spoke", description: "" });
  project.models.push({
    name: "uses_src",
    description: "",
    sql: "select * from {{ pc_src('conversation') }}\nunion all\nselect * from {{ src('conversation') }}\n",
  });
  const result = compileModel("uses_src", project, { ...DEFAULT_SETTINGS });
  assert.doesNotMatch(result.sql, /pc_src\s*\(/);
  assert.doesNotMatch(result.sql, /adapter\.dispatch/);
  assert.match(result.sql, /`silver`\.`spoke`\.`conversation`/);
});

test("star, filtered columns, builtins, and full refresh compile to sql", () => {
  const project = sampleProject();
  const orders = project.sources.find((source) => source.table === "orders");
  assert.ok(orders);
  orders.columns = [
    { name: "order_id", description: "" },
    { name: "status", description: "" },
    { name: "ignored", description: "" },
  ];
  project.models.push({
    name: "starred",
    description: "",
    sql: `select {{ dbt_utils.star(from=source('erp', 'orders'), except=['ignored'], relation_alias='o') }}
from {{ builtins.source('erp', 'orders') }} o
{% for col in dbt_utils.get_filtered_columns_in_relation(source('erp', 'orders'), ['ignored']) -%}
{{ col }}{% if not loop.last %},{% endif %}
{% endfor %}
{% if flags.FULL_REFRESH %}full{% else %}incremental{% endif %}
`,
  });
  const full = compileModel("starred", project, { ...DEFAULT_SETTINGS, incremental: false });
  assert.match(full.sql, /o\.`order_id`/);
  assert.match(full.sql, /o\.`status`/);
  assert.doesNotMatch(full.sql, /ignored/);
  assert.match(full.sql, /full/);
  assert.doesNotMatch(full.sql, /dbt_utils/);
  const incremental = compileModel("starred", project, { ...DEFAULT_SETTINGS, incremental: true });
  assert.match(incremental.sql, /incremental/);
  assert.doesNotMatch(incremental.sql, /\bfull\b/);
});

test("jinja string escapes become real whitespace", () => {
  const project = sampleProject();
  project.models.push({
    name: "col_list",
    description: "",
    sql: `{{ ['segment_key', 'conversation_id'] | join(',\\n') }}`,
  });
  const result = compileModel("col_list", project, { ...DEFAULT_SETTINGS });
  assert.equal(result.sql, "segment_key,\nconversation_id");
});

test("fct write-up names the grain, columns, and upstream", () => {
  const project = sampleProject();
  const compiled = compileModel("fct_order_lines", project, { ...DEFAULT_SETTINGS });
  const doc = documentModel("fct_order_lines", "Line grain.", compiled, project);
  assert.match(doc.grain, /order_line_id/);
  const names = doc.blocks.flatMap((block) => block.columns.map((col) => col.name));
  assert.ok(names.includes("recognized_amount"));
  assert.ok(names.includes("order_line_sk"));
  assert.ok(doc.upstream.some((item) => item.label === "dim_customers"));
  assert.equal(doc.downstream.length, 0);
  assert.match(doc.narrative, /fct_order_lines/);
  const orders = documentModel(
    "stg_orders",
    "",
    compileModel("stg_orders", project, { ...DEFAULT_SETTINGS }),
    project,
  );
  assert.ok(orders.downstream.includes("int_order_payments"));
  assert.ok(orders.downstream.includes("dim_customers"));
});

test("two-argument ref is external unless it names this project", () => {
  const project = sampleProject();
  project.models.push({
    name: "bridge",
    description: "",
    sql: "select * from {{ ref('metrics', 'fct_revenue') }}\nunion all\nselect * from {{ ref('Northline', 'stg_orders') }}\n",
  });
  const result = compileModel("bridge", project, { ...DEFAULT_SETTINGS });
  assert.deepEqual(result.packages, [{ package: "metrics", model: "fct_revenue" }]);
  assert.ok(result.refs.includes("stg_orders"));
  assert.match(result.sql, /`metrics`\.`fct_revenue`/);
  assert.match(result.sql, /`northline`\.`analytics`\.`stg_orders`/);
  assert.ok(result.warnings.some((warning) => warning.includes("metrics")));
  const snow = compileModel("bridge", project, { ...DEFAULT_SETTINGS, dialect: "snowflake" });
  assert.match(snow.sql, /METRICS\.FCT_REVENUE/);
  const doc = documentModel("bridge", "", result, project);
  assert.ok(doc.upstream.some((item) => item.kind === "package" && item.label === "metrics.fct_revenue"));
});

test("selected model documents the full lineage in order", () => {
  const project = sampleProject();
  const compiled = compileModel("fct_order_lines", project, { ...DEFAULT_SETTINGS });
  const doc = documentModel("fct_order_lines", "Line grain.", compiled, project);
  const labels = doc.path.map((step) => step.label);
  const at = (label: string) => labels.indexOf(label);
  assert.ok(at("erp.orders") >= 0);
  assert.ok(at("erp.orders") < at("stg_orders"));
  assert.ok(at("stg_orders") < at("int_order_payments"));
  assert.ok(at("int_order_payments") < at("fct_order_lines"));
  assert.equal(doc.path.find((step) => step.label === "fct_order_lines")?.place, "focus");
  assert.equal(doc.path.filter((step) => step.place === "downstream").length, 0);
  assert.match(doc.path.find((step) => step.label === "stg_orders")?.summary ?? "", /Order headers/);
  const markdown = toMarkdown(doc, compiled.sql);
  assert.match(markdown, /## Full lineage/);
  assert.match(markdown, /erp\.orders/);

  const payments = documentModel(
    "int_order_payments",
    "",
    compileModel("int_order_payments", project, { ...DEFAULT_SETTINGS }),
    project,
  );
  assert.ok(payments.path.some((step) => step.label === "fct_order_lines" && step.place === "downstream"));
  assert.ok(payments.path.some((step) => step.label === "stg_charges" && step.place === "upstream"));

  const focused = buildLineage(project, "int_order_payments");
  const ids = focused.nodes.map((node) => node.id);
  assert.ok(ids.includes("int_order_payments"));
  assert.ok(ids.includes("fct_order_lines"));
  assert.ok(!ids.includes("dim_customers"));
});

test("write-up explains jinja and transformation steps", () => {
  const project = sampleProject();
  const settings = { ...DEFAULT_SETTINGS };
  const fact = documentModel("fct_order_lines", "", compileModel("fct_order_lines", project, settings), project);
  assert.ok(fact.jinja.some((note) => note.title === "config"));
  assert.ok(fact.jinja.some((note) => note.title === "ref" && note.note.includes("stg_order_lines")));
  assert.ok(fact.jinja.some((note) => note.title === "var" && note.note.includes("wholesale")));
  assert.ok(fact.jinja.some((note) => note.title === "surrogate key"));
  assert.ok(fact.jinja.some((note) => note.title === "if" && /Target/.test(note.note)));
  assert.ok(fact.steps.some((step) => step.title === "CTE lines" && /every column/.test(step.detail)));
  assert.ok(fact.steps.some((step) => step.title === "Final select" && /inner join to orders/.test(step.detail)));
  const markdown = toMarkdown(fact, "select 1");
  assert.match(markdown, /## Jinja/);
  assert.match(markdown, /## Transformation steps/);

  const charges = documentModel("stg_charges", "", compileModel("stg_charges", project, settings), project);
  assert.ok(charges.jinja.some((note) => note.title === "set"));
  assert.ok(charges.jinja.some((note) => note.title === "for"));

  const payments = documentModel(
    "int_order_payments",
    "",
    compileModel("int_order_payments", project, settings),
    project,
  );
  assert.ok(payments.jinja.some((note) => note.title === "if" && /Incremental switch/.test(note.note)));
  assert.ok(payments.jinja.some((note) => note.title === "this"));
  assert.ok(payments.steps.some((step) => step.title === "CTE charges" && /Groups by order_id/.test(step.detail)));
});

test("real project jinja compiles instead of failing the block", () => {
  const project = sampleProject();
  project.models.push({
    name: "lta_lead",
    description: "",
    sql: `{{ config(
      materialized='incremental',
      unique_key=['lead_transaction_xref_hkey', 'valid_from'],
      full_refresh=(none if (var('allow_lta_full_refresh', false) and env_var('DBT_ENVIRONMENT', '') | lower == 'feature') else false),
      contract={'enforced': True}
    ) }}
select
    {{ lead_nk('a.lead_guid', 'a.lead_source_system_code') }} as lead_nk,
    cast('{{ run_started_at.strftime('%Y-%m-%d %H:%M:%S.%f') }}' as timestamp) as run_at,
    '{{ invocation_id }}' as invocation_id,
    '{{ 'new_versions' if is_incremental() else 'incoming' }}' as batch
{% set columns = adapter.get_columns_in_relation(this) | map(attribute='name') | map('lower') | list if execute and this is not string else [] %}
{% for col in columns %}
, {{ col }}
{% endfor %}
`,
  });
  const compiled = compileModel("lta_lead", project, { ...DEFAULT_SETTINGS, incremental: true });
  assert.equal(compiled.config.materialized, "incremental");
  assert.equal(compiled.config.uniqueKey, "lead_transaction_xref_hkey, valid_from");
  assert.match(compiled.sql, /lead_nk\('a\.lead_guid', 'a\.lead_source_system_code'\)/);
  assert.match(compiled.sql, /cast\('2026-01-01 00:00:00\.000000' as timestamp\)/);
  assert.match(compiled.sql, /'strand'/);
  assert.match(compiled.sql, /'new_versions'/);
  assert.ok(compiled.warnings.some((warning) => warning.includes("get_columns_in_relation")));
  assert.ok(!compiled.warnings.some((warning) => warning.includes("expected )") || warning.includes("expected a list") || warning.includes("Could not compile")));
});

test("dbt relation fields, graph lookup, do, and return compile", () => {
  const project = sampleProject();
  project.macros = [
    {
      name: "silver_cdc",
      params: [
        { name: "source_name" },
        { name: "table_name" },
      ],
      body: `{% set src = source(source_name, table_name) %}
{% set key = 'source:' ~ project_name ~ ':' ~ source_name ~ ':' ~ table_name %}
{% set node = graph.sources.get(key) %}
{% set ns = namespace(items=[]) %}
{% do ns.items.append(src.identifier) %}
{% for item in ns.items %}
{{ item }}
{% endfor %}
select {{ src.database }}.{{ src.schema }}.{{ node.identifier }}
{% do exceptions.raise_compiler_error('checked ' ~ source_name) %}
{{ return(src.schema) }}
leftover
`,
    },
  ];
  project.models.push({
    name: "silver_event",
    description: "",
    sql: `{{ config(materialized='incremental') }}
{{ silver_cdc('erp', 'orders') }}
{% set cols = adapter.get_columns_in_relation(this) %}
{% for col in cols %}missing{% endfor %}
{{ config.get('materialized') }}
{{ adapter.quote('orders') }}
`,
  });
  const compiled = compileModel("silver_event", project, { ...DEFAULT_SETTINGS });
  assert.match(compiled.sql, /bronze_erp/);
  assert.match(compiled.sql, /`orders`/);
  assert.match(compiled.sql, /incremental/);
  assert.doesNotMatch(compiled.sql, /leftover/);
  assert.doesNotMatch(compiled.sql, /raise_compiler_error/);
  assert.ok(compiled.warnings.some((warning) => warning.includes("checked erp")));
  assert.ok(!compiled.warnings.some((warning) => warning.includes("expected a list") || warning.includes("unknown name") || warning.includes("cannot read") || warning.includes("{% do %}")));
});

test("declared columns, package-style relations, and notes name the jinja", () => {
  const project = sampleProject();
  const orders = project.sources.find((source) => source.table === "orders");
  assert.ok(orders);
  orders.columns = [
    { name: "order_id", description: "Primary key." },
    { name: "business_key", description: "Natural key." },
  ];
  project.models.push({
    name: "silver_event",
    description: "",
    sql: `{% set rel = api.Relation.create(database='landing_dev', schema='heloc', identifier='fg_event') %}
{% set src = source('erp', 'orders') %}
{% set cols = adapter.get_columns_in_relation(src) %}
select {{ rel.render() }} as built, {{ load_relation(src).schema }} as src_schema, {{ source('erp', 'orders').database }} as src_db
{% for col in cols %}
, {{ col.name }}
{% endfor %}
{{ missing_name }}
`,
  });
  const compiled = compileModel("silver_event", project, { ...DEFAULT_SETTINGS });
  assert.match(compiled.sql, /`landing_dev`\.`heloc`\.`fg_event`/);
  assert.match(compiled.sql, /bronze_erp/);
  assert.match(compiled.sql, /northline/);
  assert.match(compiled.sql, /order_id/);
  assert.match(compiled.sql, /business_key/);
  assert.ok(compiled.warnings.some((warning) => warning.includes("columns declared") && warning.includes("orders")));
  const missing = compiled.warnings.find((warning) => warning.includes("unknown name"));
  assert.ok(missing);
  assert.match(missing, /^\{\{ missing_name \}\} — /);
});

test("for loops unpack tuples from a list", () => {
  const project = sampleProject();
  project.models.push({
    name: "associate_map",
    description: "",
    sql: `{% for system, schema, model, record_id in [
  ('WORKDAY', 'associate', 'slv_workday_associate', 'employeeid'),
  ('GENESYS', 'contact_center', 'slv_genesys_userdetail', 'userid',)
] %}
select '{{ system }}' as system_namespace, '{{ schema }}' as schema, {{ ref(model) }}.{{ record_id }}{% if not loop.last %}
union all{% endif %}
{% endfor %}
`,
  });
  const compiled = compileModel("associate_map", project, { ...DEFAULT_SETTINGS });
  assert.match(compiled.sql, /'WORKDAY'/);
  assert.match(compiled.sql, /'GENESYS'/);
  assert.match(compiled.sql, /slv_workday_associate/);
  assert.match(compiled.sql, /employeeid/);
  assert.match(compiled.sql, /userid/);
  assert.match(compiled.sql, /union all/);
  assert.equal(compiled.sql.match(/union all/g)?.length, 1);
  assert.ok(!compiled.warnings.some((warning) => warning.includes("expected )") || warning.includes("unknown name") || warning.includes("outside for") || warning.includes("Could not read")));
});

test("parenthesized for targets bind, and a failed if stays out of the SQL", () => {
  const project = sampleProject();
  project.models.push({
    name: "associate_map",
    description: "",
    sql: `{% for (system, schema, model) in [('WORKDAY', 'associate', 'slv_workday_associate')] %}
select '{{ system }}' as system_namespace, '{{ schema }}' as schema, {{ ref(model) }} as model_rel
{% endfor %}
{% if not loop.last %}union all{% else %}select 1{% endif %}
`,
  });
  const compiled = compileModel("associate_map", project, { ...DEFAULT_SETTINGS });
  assert.match(compiled.sql, /'WORKDAY'/);
  assert.match(compiled.sql, /slv_workday_associate/);
  assert.match(compiled.sql, /select 1/);
  assert.doesNotMatch(compiled.sql, /union all/);
  assert.ok(compiled.warnings.some((warning) => warning.includes("loop used outside for")));
});

test("list indexes and source meta resolve", () => {
  const project = sampleProject();
  const orders = project.sources.find((source) => source.table === "orders");
  assert.ok(orders);
  orders.meta = { business_keys: ["order_id"], order_by: ["updated_at"] };
  project.models.push({
    name: "cdc_orders",
    description: "",
    meta: { business_keys: ["order_id"] },
    sql: `{% set incremental_col = ['meta_source_ingest_datetime'] %}
{% set empty = [] %}
{% set node = graph.sources.get('source:' ~ project_name ~ ':' ~ 'erp' ~ ':' ~ 'orders') %}
{% set keys = node.meta.get('business_keys') %}
select
  {{ incremental_col[0] if incremental_col | length > 0 else none }} as watermark,
  '{{ empty[0] if empty | length > 0 else none }}' as missing,
  {{ keys[0] }} as business_key,
  {{ config.get('meta').get('business_keys')[0] }} as model_key
`,
  });
  const compiled = compileModel("cdc_orders", project, { ...DEFAULT_SETTINGS });
  assert.match(compiled.sql, /meta_source_ingest_datetime as watermark/);
  assert.match(compiled.sql, /'' as missing/);
  assert.match(compiled.sql, /order_id as business_key/);
  assert.match(compiled.sql, /order_id as model_key/);
  assert.ok(!compiled.warnings.some((warning) => warning.includes("leftover") || warning.includes("incremental_col")));
});

test("silver cdc compiles the incremental column and business keys", () => {
  const project = sampleProject();
  const orders = project.sources.find((source) => source.table === "orders");
  assert.ok(orders);
  orders.columns = [
    { name: "order_id", description: "" },
    { name: "meta_source_ingest_datetime", description: "" },
  ];
  orders.meta = {
    business_keys: ["order_id"],
    order_by: ["meta_source_ingest_datetime"],
    system_code: "ERP",
  };
  project.macros = [
    {
      name: "silver_cdc_from_source",
      params: [{ name: "source_name" }, { name: "table_name" }],
      body: `{%- set src_relation = source(source_name, table_name) -%}
{%- set node = graph.sources.get('source.' ~ project_name ~ '.' ~ source_name ~ '.' ~ table_name) -%}
{%- set meta = node.meta if node else {} -%}
{%- set business_keys = meta.get('business_keys') -%}
{%- set order_by = meta.get('order_by') -%}
{%- set system_code = meta.get('system_code', '') -%}
{%- if not business_keys -%}
{{ exceptions.raise_compiler_error("silver_cdc_from_source: \`business_keys\` must be set in meta for " ~ source_name ~ "." ~ table_name) }}
{%- endif -%}
{%- if not order_by -%}
{{ exceptions.raise_compiler_error("silver_cdc_from_source: \`order_by\` must be set in meta for " ~ source_name ~ "." ~ table_name) }}
{%- endif -%}
{%- set columns = adapter.get_columns_in_relation(src_relation) -%}
{%- set incremental_col = columns | selectattr('name', 'equalto', 'meta_source_ingest_datetime') | map(attribute='name') | list -%}
with src as (
    select *
    from {{ src_relation }}
    where {{ incremental_col[0] if incremental_col | length > 0 else none }} >= (
        select coalesce(max(meta_source_ingest_datetime) - interval '10' minute, '1900-01-01')
        from {{ this }}
    )
),
src_mapped as (
    select
        '{{ system_code }}' as meta_source_system_code,
        cast(null as string) as meta_source_change_operation,
        cast(null as string) as meta_source_change_sequence,
        false as meta_is_deleted,
        case when {{ is_incremental() }} then {{ incremental_col[0] if incremental_col | length > 0 else none }} else current_timestamp() end as meta_row_ingest_timestamp_utc,
        current_timestamp() as meta_row_update_timestamp_utc,
        '{{ src_relation.database }}.{{ src_relation.schema }}.{{ src_relation.identifier }}' as meta_source_table
    from src
),
src_versions as (
    select *, sha2(concat_ws('||',
        {%- for key in business_keys -%}
            {{ key }}{% if not loop.last %}, {% endif %}
        {%- endfor -%}
    ), 256) as meta_scd_key
    from src_mapped
)
select * from src_versions
`,
    },
  ];
  project.models.push({
    name: "slv_orders",
    description: "",
    sql: "{{ silver_cdc_from_source('erp', 'orders') }}",
  });
  const compiled = compileModel("slv_orders", project, { ...DEFAULT_SETTINGS, incremental: true });
  assert.match(compiled.sql, /where meta_source_ingest_datetime >=/);
  assert.match(compiled.sql, /case when true then meta_source_ingest_datetime/);
  assert.match(compiled.sql, /'ERP' as meta_source_system_code/);
  assert.match(compiled.sql, /'northline\.bronze_erp\.orders' as meta_source_table/);
  assert.match(compiled.sql, /sha2\(concat_ws\('\|{2}',\s*order_id\s*\), 256\)/);
  assert.ok(!compiled.warnings.some((warning) => /leftover|incremental_col|business_keys|order_by|expected a list/.test(warning)));

  orders.meta = {};
  const missing = compileModel("slv_orders", project, { ...DEFAULT_SETTINGS, incremental: false });
  assert.match(missing.sql, /where meta_source_ingest_datetime >=/);
  assert.match(missing.sql, /case when false then meta_source_ingest_datetime/);
  assert.ok(missing.warnings.some((warning) => warning.includes("business_keys") && warning.includes("erp.orders")));
  assert.ok(missing.warnings.some((warning) => warning.includes("order_by") && warning.includes("erp.orders")));
  assert.ok(!missing.warnings.some((warning) => warning.includes("leftover") || warning.includes("incremental_col")));
});





