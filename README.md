# Strand

Compile dbt SQL, trace lineage, and write down the Jinja and the transformation steps. Everything runs in the browser. Strand does not call the dbt CLI or a warehouse.

It understands a Jinja subset: `config`, `ref`, `source`, `var`, `this`, `target`, `is_incremental`, `if` / `for` / `set`, and `dbt_utils.generate_surrogate_key`. Load a project from a public GitHub URL or from a local folder.

## Run it

Install [Node.js 22](https://nodejs.org/), then:

```powershell
git clone https://github.com/WyattCurtis327/strand.git
cd strand
npm install
npm run dev
```

Open http://localhost:8080.

`npm install` is the only setup step. There is no database to create. The project is stored in the browser.

The same commands work in Terminal on macOS or Linux.
