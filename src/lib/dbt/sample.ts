import type { Project } from "./compile";

export function sampleProject(): Project {
  return {
    name: "Northline",
    vars: [
      { key: "cost_center", value: "wholesale" },
      { key: "start_date", value: "2024-01-01" },
    ],
    sources: [
      {
        source: "erp",
        table: "customers",
        database: "northline",
        schema: "bronze_erp",
        description: "Sold-to accounts from the ERP customer master.",
      },
      {
        source: "erp",
        table: "orders",
        database: "northline",
        schema: "bronze_erp",
        description: "Order headers, one row per sales order.",
      },
      {
        source: "erp",
        table: "order_lines",
        database: "northline",
        schema: "bronze_erp",
        description: "Order lines with sku, quantity, and unit price.",
      },
      {
        source: "payments",
        table: "charges",
        database: "northline",
        schema: "bronze_payments",
        description: "Card and ACH charges captured against an order.",
      },
    ],
    models: [
      {
        name: "stg_customers",
        description: "Typed customer master. Drops rows that never received an id.",
        sql: `{{ config(materialized='view', tags=['staging']) }}

select
    customer_id,
    account_name,
    region,
    segment,
    cast(opened_on as date) as opened_on,
    is_active
from {{ source('erp', 'customers') }}
where customer_id is not null
`,
      },
      {
        name: "stg_orders",
        description: "Order headers with timestamps and a decimal subtotal.",
        sql: `{{ config(materialized='view', tags=['staging']) }}

select
    order_id,
    customer_id,
    cast(ordered_at as timestamp) as ordered_at,
    status,
    currency_code,
    cast(subtotal as decimal(18, 2)) as subtotal
from {{ source('erp', 'orders') }}
where order_id is not null
`,
      },
      {
        name: "stg_order_lines",
        description: "Line items plus an extended amount computed in staging.",
        sql: `{{ config(materialized='view', tags=['staging']) }}

select
    order_line_id,
    order_id,
    sku,
    quantity,
    cast(unit_price as decimal(18, 2)) as unit_price,
    cast(quantity * unit_price as decimal(18, 2)) as extended_amount
from {{ source('erp', 'order_lines') }}
where order_line_id is not null
`,
      },
      {
        name: "stg_charges",
        description: "Captured charges. Failed and voided states are listed once and excluded.",
        sql: `{{ config(materialized='view', tags=['staging']) }}

{% set dropped = ['failed', 'voided'] %}

select
    charge_id,
    order_id,
    cast(captured_at as timestamp) as captured_at,
    method,
    status,
    cast(amount as decimal(18, 2)) as amount
from {{ source('payments', 'charges') }}
where status not in (
    {%- for state in dropped -%}
        '{{ state }}'{% if not loop.last %}, {% endif %}
    {%- endfor -%}
)
`,
      },
      {
        name: "int_order_payments",
        description: "One row per order with captured cash, open amount, and an incremental cutoff.",
        sql: `{{ config(
    materialized='incremental',
    unique_key='order_id',
    incremental_strategy='merge',
    tags=['intermediate', 'finance']
) }}

with orders as (
    select * from {{ ref('stg_orders') }}
    {% if is_incremental() %}
    where ordered_at > (select coalesce(max(ordered_at), cast('1900-01-01' as timestamp)) from {{ this }})
    {% endif %}
),
charges as (
    select
        order_id,
        sum(amount) as captured_amount,
        count(charge_id) as charge_count,
        max(captured_at) as last_captured_at
    from {{ ref('stg_charges') }}
    group by order_id
)
select
    orders.order_id,
    orders.customer_id,
    orders.ordered_at,
    orders.status,
    orders.currency_code,
    orders.subtotal,
    coalesce(charges.captured_amount, 0) as captured_amount,
    coalesce(charges.charge_count, 0) as charge_count,
    charges.last_captured_at,
    orders.subtotal - coalesce(charges.captured_amount, 0) as open_amount
from orders
left join charges
    on orders.order_id = charges.order_id
`,
      },
      {
        name: "dim_customers",
        description: "Customer dimension with lifetime order stats and an account tier.",
        sql: `{{ config(materialized='table', unique_key='customer_id', tags=['mart']) }}

with customers as (
    select * from {{ ref('stg_customers') }}
),
orders as (
    select
        customer_id,
        count(order_id) as lifetime_orders,
        sum(subtotal) as lifetime_subtotal,
        min(ordered_at) as first_ordered_at,
        max(ordered_at) as last_ordered_at
    from {{ ref('stg_orders') }}
    group by customer_id
)
select
    customers.customer_id,
    customers.account_name,
    customers.region,
    customers.segment,
    customers.opened_on,
    customers.is_active,
    coalesce(orders.lifetime_orders, 0) as lifetime_orders,
    coalesce(orders.lifetime_subtotal, 0) as lifetime_subtotal,
    orders.first_ordered_at,
    orders.last_ordered_at,
    case
        when customers.is_active and coalesce(orders.lifetime_orders, 0) >= 12 then 'core'
        when customers.is_active then 'active'
        else 'dormant'
    end as account_tier
from customers
left join orders
    on customers.customer_id = orders.customer_id
`,
      },
      {
        name: "fct_order_lines",
        description: "Recognized revenue at line grain, joined to payment status and the customer dimension.",
        sql: `{{ config(
    materialized='table',
    unique_key='order_line_id',
    tags=['mart', 'finance']
) }}

with lines as (
    select * from {{ ref('stg_order_lines') }}
),
orders as (
    select * from {{ ref('int_order_payments') }}
),
customers as (
    select * from {{ ref('dim_customers') }}
)
select
    {{ dbt_utils.generate_surrogate_key(['lines.order_line_id']) }} as order_line_sk,
    lines.order_line_id,
    lines.order_id,
    lines.sku,
    lines.quantity,
    lines.unit_price,
    lines.extended_amount,
    orders.ordered_at,
    orders.status as order_status,
    orders.currency_code,
    case
        when orders.status in ('cancelled', 'void') then 0
        else lines.extended_amount
    end as recognized_amount,
    customers.customer_id,
    customers.account_name,
    customers.region,
    customers.segment,
    '{{ var("cost_center", "wholesale") }}' as cost_center
from lines
inner join orders
    on lines.order_id = orders.order_id
left join customers
    on orders.customer_id = customers.customer_id
where orders.ordered_at >= '{{ var("start_date", "2024-01-01") }}'
{% if target.name == 'prod' %}
  and customers.is_active
{% endif %}
`,
      },
    ],
  };
}

export const DEFAULT_SETTINGS = {
  dialect: "databricks" as const,
  targetName: "dev",
  database: "northline",
  schema: "analytics",
  incremental: false,
  env: [],
};
