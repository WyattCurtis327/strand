# Strand

Compile dbt SQL, trace lineage, and write down the Jinja and the transformation steps. Everything runs in the browser. Strand does not call the dbt CLI or a warehouse.

Open a model and Strand resolves the Jinja against the project, then shows the warehouse SQL that remains. The same model can be followed through sources, staging, and marts, including a single column. The Document tab writes the grain, joins, columns, Jinja, and transformation steps, and saves that write-up as markdown.

![Compile view for fct_order_lines in the Northline sample project](docs/compile.png)

![Lineage graph for fct_order_lines](docs/lineage.png)

![Document write-up for fct_order_lines](docs/document.png)

## What it does

- Compiles a Jinja subset: `config`, `ref`, `source`, `var`, `env_var`, `this`, `target`, `is_incremental`, `if` / `for` / `set`, project macros, and `dbt_utils.generate_surrogate_key`.
- Renders compiled SQL for Databricks, Snowflake, BigQuery, or Postgres, with the target, database, schema, and incremental switch you set.
- Draws model lineage for one model or the whole project, and traces a column back through renames, calculations, joins, filters, and groups.
- Searches fields across the loaded project.
- Writes a model note covering grain, upstream and downstream lineage, columns, Jinja, and transformation steps. Download it as markdown or copy it.
- Loads a public GitHub repository (`owner/repo` or a github.com URL) or a local dbt folder. Both are read only. Nothing is written back. Private repositories need a folder upload.
- Reads `dbt_project.yml`, model and source YAML, docs blocks, and macros from installed packages under `dbt_packages`. Package models stay out of the project.
- Ships with a sample project, Northline, so you can try compile, lineage, and documentation before loading your own.

The project stays in the browser. There is no database to create.

## Limits

Strand is a reader and a compiler for a dbt project. It does not run models, tests, or snapshots against a warehouse. Jinja outside the subset above is left as a compile note rather than executed. Private GitHub repositories are not loaded.

## Run it

Install [Node.js 22](https://nodejs.org/), then:

```bash
git clone https://github.com/WyattCurtis327/strand.git
cd strand
npm install
npm run dev
```

Open http://localhost:8080.

`npm install` is the only setup step. The same commands work in Terminal on macOS or Linux, and in PowerShell on Windows.

## License

MIT. See [LICENSE](LICENSE).
