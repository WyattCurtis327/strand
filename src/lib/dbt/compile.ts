export type Dialect = "databricks" | "snowflake" | "bigquery" | "postgres";

export type CompileSettings = {
  dialect: Dialect;
  targetName: string;
  database: string;
  schema: string;
  incremental: boolean;
  env: { key: string; value: string }[];
};

export type SourceDef = {
  source: string;
  table: string;
  database: string;
  schema: string;
  description: string;
  identifier?: string;
  columns?: { name: string; description: string }[];
  loadedAt?: string;
  freshness?: string;
  /** dbt meta from the source or table YAML. */
  meta?: Record<string, unknown>;
  databaseTemplate?: string;
  schemaTemplate?: string;
};

export type ModelDef = {
  name: string;
  sql: string;
  description: string;
  columns?: { name: string; description: string }[];
  /** Path under the dbt model directory, without the file name. Empty at the root. */
  folder?: string;
  /** Catalog. dbt calls this database. */
  database?: string;
  schema?: string;
  databaseTemplate?: string;
  schemaTemplate?: string;
  /** dbt meta from the model YAML. */
  meta?: Record<string, unknown>;
  /** Listed so search can find it, but the SQL was not loaded. */
  unloaded?: boolean;
};

export type MacroDef = {
  name: string;
  params: { name: string; defaultSql?: string }[];
  body: string;
  /** Set when the macro was read from an installed package, such as dbt_utils. */
  package?: string;
};

export type ProjectReference = {
  kind: "github" | "folder" | "sample";
  label: string;
  href?: string;
  /** Key for a saved folder handle, so Reload can read the same directory. */
  handleId?: string;
};

export type Project = {
  name: string;
  models: ModelDef[];
  sources: SourceDef[];
  vars: { key: string; value: string }[];
  macros?: MacroDef[];
  docs?: { name: string; body: string }[];
  databaseTemplate?: string;
  schemaTemplate?: string;
  reference?: ProjectReference;
  /** Package names from packages.yml. */
  packages?: string[];
  /** Configured resource directories from dbt_project.yml. */
  layout?: {
    models: string[];
    macros: string[];
    snapshots: string[];
    seeds: string[];
    tests: string[];
    analyses: string[];
  };
  /** Resources other than models. Analyses keep SQL. Seeds keep a CSV preview and any YAML description. */
  nodes?: {
    kind: "snapshot" | "seed" | "test" | "analysis";
    name: string;
    path: string;
    text?: string;
    description?: string;
    columns?: { name: string; description: string }[];
    rows?: number;
  }[];
  /** Edges from target/.../column_lineage parquet. Not written back and not kept in browser storage. */
  columnEdges?: ColumnEdge[];
  columnLineageNote?: string;
};

export type ColumnEdge = {
  node: string;
  column: string;
  parent: string;
  parentColumn: string;
  via: "direct" | "rename" | "expression" | "star" | "here";
  parentKind: "model" | "source";
};

/** A folder or GitHub project is viewed in the browser and never written back. */
export function isReadOnlyProject(project: Project): boolean {
  const kind = project.reference?.kind;
  return kind === "folder" || kind === "github";
}

export type ModelConfig = {
  materialized: string;
  uniqueKey: string | null;
  tags: string[];
  schema: string | null;
  database: string | null;
  alias: string | null;
  incrementalStrategy: string | null;
  extras: { key: string; value: string }[];
};

export type CompileResult = {
  sql: string;
  warnings: string[];
  config: ModelConfig;
  refs: string[];
  sources: { source: string; table: string }[];
  packages: { package: string; model: string }[];
  relation: string;
  sawIncremental: boolean;
};

type Val =
  | { t: "str"; v: string }
  | { t: "num"; v: number }
  | { t: "bool"; v: boolean }
  | { t: "null" }
  | { t: "list"; v: Val[] }
  | { t: "map"; v: { key: string; value: Val }[] }
  | { t: "relation"; database: string; schema: string; identifier: string; config: Val; meta: Val; rendered: string; columns?: string[] }
  | { t: "error"; v: string }
  | { t: "sql"; v: string }
  | { t: "dispatch"; name: string; namespace: string };

type Tok = {
  kind: "text" | "expr" | "stmt";
  text: string;
  trimL: boolean;
  trimR: boolean;
};

type LoopInfo = { first: boolean; last: boolean; index: number; index0: number };

type Scope = Record<string, Val>;

type Ctx = {
  settings: CompileSettings;
  vars: Record<string, string>;
  models: Map<string, ModelConfig>;
  sources: SourceDef[];
  current: string;
  scope: Scope;
  loop: LoopInfo | null;
  config: ModelConfig;
  warnings: string[];
  refs: Set<string>;
  sourceRefs: { source: string; table: string }[];
  packageRefs: { package: string; model: string }[];
  projectName: string;
  macros: MacroDef[];
  docs: Map<string, string>;
  macroDepth: number;
  /** Jinja currently being compiled, so a note can name its source. */
  noteJinja: string;
  /** Column names declared in YAML, by model name. */
  columns: Map<string, string[]>;
  modelMeta: Val;
};

const EMPTY_CONFIG = (): ModelConfig => ({
  materialized: "view",
  uniqueKey: null,
  tags: [],
  schema: null,
  database: null,
  alias: null,
  incrementalStrategy: null,
  extras: [],
});

function findCloser(s: string, i: number, close: string): number {
  let quote: "'" | '"' | null = null;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (quote) {
      if (c === "\\") {
        j++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (s.startsWith(close, j)) return j;
  }
  return -1;
}

function applyTrim(toks: Tok[]): Tok[] {
  const out = toks.map((t) => ({ ...t }));
  for (let i = 0; i < out.length; i++) {
    const t = out[i];
    if (t.trimL && out[i - 1]?.kind === "text") {
      out[i - 1] = { ...out[i - 1], text: out[i - 1].text.replace(/\s+$/, "") };
    }
    if (t.trimR && out[i + 1]?.kind === "text") {
      out[i + 1] = { ...out[i + 1], text: out[i + 1].text.replace(/^\s+/, "") };
    }
  }
  return out;
}

export function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let buf = "";
  const flush = () => {
    if (buf.length) {
      out.push({ kind: "text", text: buf, trimL: false, trimR: false });
      buf = "";
    }
  };
  while (i < src.length) {
    if (src.startsWith("{#", i)) {
      flush();
      const end = src.indexOf("#}", i + 2);
      if (end < 0) {
        buf += src.slice(i);
        break;
      }
      i = end + 2;
      continue;
    }
    if (src.startsWith("{%", i) || src.startsWith("{{", i)) {
      const isStmt = src.startsWith("{%", i);
      const close = isStmt ? "%}" : "}}";
      flush();
      let j = i + 2;
      let trimL = false;
      if (src[j] === "-") {
        trimL = true;
        j++;
      }
      const end = findCloser(src, j, close);
      if (end < 0) {
        buf += src.slice(i);
        break;
      }
      let innerEnd = end;
      let trimR = false;
      if (innerEnd > j && src[innerEnd - 1] === "-") {
        trimR = true;
        innerEnd--;
      }
      const text = src.slice(j, innerEnd).trim();
      if (isStmt && /^raw\b/i.test(text)) {
        const restFrom = end + close.length;
        const rest = src.slice(restFrom);
        const m = rest.match(/\{%-?\s*endraw\s*-?%\}/i);
        if (!m || m.index == null) {
          out.push({ kind: "text", text: rest, trimL, trimR: false });
          break;
        }
        let raw = rest.slice(0, m.index);
        const endTag = m[0];
        const endTrimL = /\{%-/.test(endTag);
        const endTrimR = /-%\}/.test(endTag);
        if (trimR) raw = raw.replace(/^\s+/, "");
        if (endTrimL) raw = raw.replace(/\s+$/, "");
        out.push({ kind: "text", text: raw, trimL, trimR: endTrimR });
        i = restFrom + m.index + endTag.length;
        continue;
      }
      out.push({ kind: isStmt ? "stmt" : "expr", text, trimL, trimR });
      i = end + close.length;
      continue;
    }
    buf += src[i];
    i++;
  }
  flush();
  return applyTrim(out);
}

function firstWord(s: string): string {
  const m = /^\s*([A-Za-z_]\w*)/.exec(s);
  return m ? m[1].toLowerCase() : "";
}

function quoteIdent(dialect: Dialect, ident: string): string {
  if (dialect === "snowflake") return ident.replace(/"/g, "").toUpperCase();
  if (dialect === "databricks") return "`" + ident.replace(/`/g, "``") + "`";
  if (dialect === "bigquery") return "`" + ident.replace(/`/g, "") + "`";
  return '"' + ident.replace(/"/g, '""') + '"';
}

export function renderRelation(
  dialect: Dialect,
  database: string,
  schema: string,
  name: string,
): string {
  if (dialect === "bigquery") {
    return "`" + [database, schema, name].join(".").replace(/`/g, "") + "`";
  }
  if (dialect === "snowflake") {
    return [database, schema, name].map((p) => p.toUpperCase()).join(".");
  }
  return [database, schema, name].map((p) => quoteIdent(dialect, p)).join(".");
}

function relationFor(ctx: Ctx, database: string, schema: string, name: string): string {
  return renderRelation(ctx.settings.dialect, database, schema, name);
}

function currentRelation(ctx: Ctx): string {
  const schema = ctx.config.schema || ctx.settings.schema;
  const database = ctx.config.database || ctx.settings.database;
  const name = ctx.config.alias || ctx.current;
  return relationFor(ctx, database, schema, name);
}

function thisRelation(ctx: Ctx): Val {
  const schema = ctx.config.schema || ctx.settings.schema;
  const database = ctx.config.database || ctx.settings.database;
  const name = ctx.config.alias || ctx.current;
  return relationVal(ctx, database, schema, name, undefined, undefined, ctx.columns.get(ctx.current));
}

function stringify(v: Val): string {
  switch (v.t) {
    case "str":
      return v.v;
    case "num":
      return String(v.v);
    case "bool":
      return v.v ? "true" : "false";
    case "null":
      return "";
    case "sql":
      return v.v;
    case "list":
      return v.v.map(stringify).join(", ");
    case "map":
      return v.v.map((entry) => `${entry.key}: ${stringify(entry.value)}`).join(", ");
    case "relation":
      return v.rendered;
    case "dispatch":
      return v.name;
    case "error":
      return v.v;
  }
}

function truthy(v: Val): boolean {
  switch (v.t) {
    case "bool":
      return v.v;
    case "null":
      return false;
    case "num":
      return v.v !== 0;
    case "str":
    case "sql":
      return v.v.length > 0;
    case "list":
      return v.v.length > 0;
    case "map":
      return v.v.length > 0;
    case "relation":
      return true;
    case "dispatch":
      return true;
    case "error":
      return false;
  }
}

function valText(v: Val): string {
  if (v.t === "str" || v.t === "sql") return v.v;
  if (v.t === "num") return String(v.v);
  if (v.t === "bool") return v.v ? "true" : "false";
  if (v.t === "null") return "";
  if (v.t === "map") return v.v.map((entry) => `${entry.key}: ${valText(entry.value)}`).join(", ");
  if (v.t === "relation") return v.rendered;
  if (v.t === "dispatch") return v.name;
  if (v.t === "error") return "";
  return v.v.map(valText).join(", ");
}

class ParseError extends Error {}

class MacroReturn {
  value: Val;
  constructor(value: Val) {
    this.value = value;
  }
}

function mapVal(entries: [string, Val][]): Val {
  return { t: "map", v: entries.map(([key, value]) => ({ key, value })) };
}

function yamlToVal(value: unknown): Val {
  if (value == null) return { t: "null" };
  if (typeof value === "boolean") return { t: "bool", v: value };
  if (typeof value === "number" && Number.isFinite(value)) return { t: "num", v: value };
  if (typeof value === "string") return { t: "str", v: value };
  if (Array.isArray(value)) return { t: "list", v: value.map((item) => yamlToVal(item)) };
  if (typeof value === "object") {
    return mapVal(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, yamlToVal(item)]));
  }
  return { t: "str", v: String(value) };
}

function indexAt(value: Val, index: Val): Val {
  if (value.t === "list") {
    const at = index.t === "num" ? index.v : Number(valText(index));
    if (!Number.isInteger(at)) return { t: "null" };
    const i = at < 0 ? value.v.length + at : at;
    return value.v[i] ?? { t: "null" };
  }
  if (value.t === "map") {
    const key = index.t === "str" ? index.v : valText(index);
    return value.v.find((entry) => entry.key === key)?.value ?? { t: "null" };
  }
  if (value.t === "str" || value.t === "sql") {
    const at = index.t === "num" ? index.v : Number(valText(index));
    if (!Number.isInteger(at)) return { t: "null" };
    const i = at < 0 ? value.v.length + at : at;
    const ch = value.v[i];
    return ch == null ? { t: "null" } : { t: "str", v: ch };
  }
  return { t: "null" };
}

function relationVal(
  ctx: Ctx,
  database: string,
  schema: string,
  identifier: string,
  config?: Val,
  meta?: Val,
  columns?: string[],
): Val {
  return {
    t: "relation",
    database,
    schema,
    identifier,
    config: config ?? mapVal([]),
    meta: meta ?? mapVal([]),
    rendered: relationFor(ctx, database, schema, identifier),
    ...(columns?.length ? { columns } : {}),
  };
}

function attrOf(value: Val, field: string): Val {
  if (value.t === "map") return value.v.find((entry) => entry.key === field)?.value ?? { t: "null" };
  if (value.t === "relation") {
    if (field === "database" || field === "catalog") return { t: "str", v: value.database };
    if (field === "schema") return { t: "str", v: value.schema };
    if (field === "identifier" || field === "name" || field === "table") return { t: "str", v: value.identifier };
    if (field === "config") return value.config;
    if (field === "meta") return value.meta;
  }
  return { t: "null" };
}

function configMap(ctx: Ctx): Val {
  const config = ctx.config;
  const entries: [string, Val][] = [
    ["materialized", { t: "str", v: config.materialized }],
    ["unique_key", config.uniqueKey ? { t: "str", v: config.uniqueKey } : { t: "null" }],
    ["schema", config.schema ? { t: "str", v: config.schema } : { t: "null" }],
    ["alias", config.alias ? { t: "str", v: config.alias } : { t: "null" }],
    ["incremental_strategy", config.incrementalStrategy ? { t: "str", v: config.incrementalStrategy } : { t: "null" }],
    ["tags", { t: "list", v: config.tags.map((tag) => ({ t: "str", v: tag })) }],
    ["meta", ctx.modelMeta],
  ];
  for (const extra of config.extras) entries.push([extra.key, { t: "str", v: extra.value }]);
  return mapVal(entries);
}

function graphMap(ctx: Ctx): Val {
  const entries: [string, Val][] = [];
  for (const source of ctx.sources) {
    const meta = yamlToVal(source.meta ?? {});
    const node = mapVal([
      ["name", { t: "str", v: source.table }],
      ["source_name", { t: "str", v: source.source }],
      ["identifier", { t: "str", v: source.identifier || source.table }],
      ["schema", { t: "str", v: source.schema }],
      ["database", { t: "str", v: source.database }],
      ["description", { t: "str", v: source.description }],
      ["meta", meta],
      ["config", mapVal([["enabled", { t: "bool", v: true }], ["meta", meta]])],
    ]);
    entries.push([`source.${ctx.projectName}.${source.source}.${source.table}`, node]);
    entries.push([`source:${ctx.projectName}:${source.source}:${source.table}`, node]);
  }
  return mapVal([
    ["sources", mapVal(entries)],
    ["nodes", mapVal([])],
  ]);
}

class Parser {
  i = 0;
  private s: string;
  private ctx: Ctx;
  constructor(s: string, ctx: Ctx) {
    this.s = s;
    this.ctx = ctx;
  }

  peek(): string {
    return this.s[this.i] ?? "";
  }

  skip() {
    while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++;
  }

  remaining(): string {
    return this.s.slice(this.i);
  }

  parseIdent(): string {
    this.skip();
    const m = /^[A-Za-z_]\w*/.exec(this.s.slice(this.i));
    if (!m) throw new ParseError("expected name");
    this.i += m[0].length;
    return m[0];
  }

  eatWord(word: string): boolean {
    this.skip();
    if (!this.s.slice(this.i).toLowerCase().startsWith(word)) return false;
    const next = this.s[this.i + word.length] ?? "";
    if (/[A-Za-z0-9_]/.test(next)) return false;
    this.i += word.length;
    return true;
  }

  parseString(): string {
    const q = this.peek();
    this.i++;
    let out = "";
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === "\\") {
        const n = this.s[this.i + 1] ?? "";
        const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"' };
        out += n in escapes ? escapes[n] : n;
        this.i += 2;
        continue;
      }
      if (c === q) {
        this.i++;
        return out;
      }
      out += c;
      this.i++;
    }
    throw new ParseError("unterminated string");
  }

  parseNumber(): number {
    const m = /^\d+(\.\d+)?/.exec(this.s.slice(this.i));
    if (!m) throw new ParseError("expected number");
    this.i += m[0].length;
    return Number(m[0]);
  }

  parseList(): Val {
    this.i++;
    const items: Val[] = [];
    this.skip();
    if (this.peek() === "]") {
      this.i++;
      return { t: "list", v: items };
    }
    while (true) {
      items.push(this.parseCond());
      this.skip();
      if (this.peek() === ",") {
        this.i++;
        this.skip();
        if (this.peek() === "]") {
          this.i++;
          break;
        }
        continue;
      }
      if (this.peek() === "]") {
        this.i++;
        break;
      }
      throw new ParseError("expected ]");
    }
    return { t: "list", v: items };
  }

  parseArgs(): { pos: Val[]; named: Record<string, Val> } {
    this.skip();
    if (this.peek() !== "(") throw new ParseError("expected (");
    this.i++;
    const pos: Val[] = [];
    const named: Record<string, Val> = {};
    this.skip();
    if (this.peek() === ")") {
      this.i++;
      return { pos, named };
    }
    while (true) {
      this.skip();
      const save = this.i;
      let namedKey: string | null = null;
      if (/[A-Za-z_]/.test(this.peek())) {
        try {
          const ident = this.parseIdent();
          this.skip();
          if (this.peek() === "=" && this.s[this.i + 1] !== "=") {
            this.i++;
            namedKey = ident;
          } else {
            this.i = save;
          }
        } catch {
          this.i = save;
        }
      }
      const val = this.parseCond();
      if (namedKey) named[namedKey] = val;
      else pos.push(val);
      this.skip();
      if (this.peek() === ",") {
        this.i++;
        continue;
      }
      if (this.peek() === ")") {
        this.i++;
        break;
      }
      throw new ParseError("expected , or )");
    }
    return { pos, named };
  }

  parsePrimary(): Val {
    this.skip();
    const c = this.peek();
    if (c === "(") {
      this.i++;
      this.skip();
      if (this.peek() === ")") {
        this.i++;
        return this.parseTrailer({ t: "list", v: [] });
      }
      const first = this.parseCond();
      this.skip();
      if (this.peek() === ",") {
        const items = [first];
        while (this.peek() === ",") {
          this.i++;
          this.skip();
          if (this.peek() === ")") break;
          items.push(this.parseCond());
          this.skip();
        }
        if (this.peek() !== ")") throw new ParseError("expected )");
        this.i++;
        return this.parseTrailer({ t: "list", v: items });
      }
      if (this.peek() !== ")") throw new ParseError("expected )");
      this.i++;
      return this.parseTrailer(first);
    }
    if (c === "[") return this.parseTrailer(this.parseList());
    if (c === "{") return this.parseTrailer(this.parseDict());
    if (c === "'" || c === '"') return this.parseTrailer({ t: "str", v: this.parseString() });
    if (/[0-9]/.test(c)) return this.parseTrailer({ t: "num", v: this.parseNumber() });
    if (/[A-Za-z_]/.test(c)) {
      const parts = [this.parseIdent()];
      while (true) {
        this.skip();
        if (this.peek() !== ".") break;
        const next = this.s[this.i + 1] ?? "";
        if (!/[A-Za-z_]/.test(next)) break;
        this.i++;
        parts.push(this.parseIdent());
      }
      this.skip();
      if (this.peek() === "(") {
        const args = this.parseArgs();
        return this.parseTrailer(callFn(parts.join("."), args, this.ctx));
      }
      return this.parseTrailer(resolvePath(parts, this.ctx));
    }
    throw new ParseError(`unexpected '${c || "end"}'`);
  }

  parseTrailer(v: Val): Val {
    while (true) {
      this.skip();
      if (this.peek() === "[") {
        this.i++;
        const index = this.parseCond();
        this.skip();
        if (this.peek() !== "]") throw new ParseError("expected ]");
        this.i++;
        v = indexAt(v, index);
        continue;
      }
      if (this.peek() === "(") {
        const args = this.parseArgs();
        if (v.t !== "dispatch") throw new ParseError("cannot call this value");
        v = callDispatched(v.name, v.namespace, args, this.ctx);
        continue;
      }
      if (this.peek() !== ".") break;
      const next = this.s[this.i + 1] ?? "";
      if (!/[A-Za-z_]/.test(next)) break;
      this.i++;
      const field = this.parseIdent();
      this.skip();
      if (this.peek() === "(") {
        const args = this.parseArgs();
        v = applyMethod(v, field, args);
        continue;
      }
      v = attrOf(v, field);
    }
    return this.parseFilters(v);
  }

  parseFilters(v: Val): Val {
    while (true) {
      this.skip();
      if (this.peek() !== "|") break;
      this.i++;
      this.skip();
      const name = this.parseIdent().toLowerCase();
      this.skip();
      let args: { pos: Val[]; named: Record<string, Val> } = { pos: [], named: {} };
      if (this.peek() === "(") args = this.parseArgs();
      v = applyFilter(name, v, args);
    }
    return v;
  }

  parseUnary(): Val {
    this.skip();
    if (this.peek() === "-") {
      this.i++;
      const v = this.parseUnary();
      if (v.t === "num") return { t: "num", v: -v.v };
      return { t: "sql", v: "-" + stringify(v) };
    }
    if (this.eatWord("not")) {
      return { t: "bool", v: !truthy(this.parseUnary()) };
    }
    return this.parsePrimary();
  }

  parseProd(): Val {
    let left = this.parseUnary();
    while (true) {
      this.skip();
      if (this.peek() === "*" || this.peek() === "/") {
        const op = this.peek();
        this.i++;
        const right = this.parseUnary();
        if (left.t === "num" && right.t === "num") {
          left = { t: "num", v: op === "*" ? left.v * right.v : left.v / right.v };
        } else {
          left = { t: "sql", v: `${stringify(left)} ${op} ${stringify(right)}` };
        }
      } else break;
    }
    return left;
  }

  parseSum(): Val {
    let left = this.parseProd();
    while (true) {
      this.skip();
      const c = this.peek();
      if ((c === "+" || c === "-") && this.s[this.i + 1] !== "=") {
        this.i++;
        const right = this.parseProd();
        if (left.t === "num" && right.t === "num") {
          left = { t: "num", v: c === "+" ? left.v + right.v : left.v - right.v };
        } else {
          left = { t: "sql", v: `${stringify(left)} ${c} ${stringify(right)}` };
        }
      } else break;
    }
    return left;
  }

  parseConcat(): Val {
    let left = this.parseSum();
    while (true) {
      this.skip();
      if (this.peek() === "~") {
        this.i++;
        const right = this.parseSum();
        left = { t: "str", v: stringify(left) + stringify(right) };
      } else break;
    }
    return left;
  }

  parseComparison(): Val {
    const left = this.parseConcat();
    this.skip();
    const notIn = this.eatWord("not");
    if (notIn) {
      if (!this.eatWord("in")) throw new ParseError("expected in");
      const right = this.parseConcat();
      return { t: "bool", v: !includes(left, right) };
    }
    if (this.eatWord("in")) {
      const right = this.parseConcat();
      return { t: "bool", v: includes(left, right) };
    }
    if (this.eatWord("is")) {
      const neg = this.eatWord("not");
      const test = this.parseIdent().toLowerCase();
      let ok = false;
      if (test === "string") ok = left.t === "str";
      else if (test === "number") ok = left.t === "num";
      else if (test === "none" || test === "undefined") ok = left.t === "null";
      else if (test === "defined") ok = left.t !== "null";
      else if (test === "boolean") ok = left.t === "bool";
      else if (test === "mapping") ok = left.t === "map";
      else if (test === "sequence" || test === "iterable") ok = left.t === "list" || left.t === "str";
      if (neg) ok = !ok;
      return { t: "bool", v: ok };
    }
    const ops = ["==", "!=", ">=", "<=", ">", "<"] as const;
    this.skip();
    const op = ops.find((o) => this.s.startsWith(o, this.i));
    if (!op) return left;
    this.i += op.length;
    const right = this.parseConcat();
    return { t: "bool", v: compare(left, right, op) };
  }

  parseAnd(): Val {
    let left = this.parseComparison();
    while (this.eatWord("and")) {
      const right = this.parseComparison();
      left = { t: "bool", v: truthy(left) && truthy(right) };
    }
    return left;
  }

  parseOr(): Val {
    let left = this.parseAnd();
    while (this.eatWord("or")) {
      const right = this.parseAnd();
      left = { t: "bool", v: truthy(left) || truthy(right) };
    }
    return left;
  }

  parseCond(): Val {
    const body = this.parseOr();
    if (!this.eatWord("if")) return body;
    const test = this.parseOr();
    if (!this.eatWord("else")) throw new ParseError("expected else");
    const other = this.parseCond();
    return truthy(test) ? body : other;
  }

  parseDict(): Val {
    this.i++;
    const entries: { key: string; value: Val }[] = [];
    this.skip();
    if (this.peek() === "}") {
      this.i++;
      return { t: "map", v: entries };
    }
    while (true) {
      this.skip();
      const key = this.peek() === "'" || this.peek() === '"' ? this.parseString() : this.parseIdent();
      this.skip();
      if (this.peek() !== ":") throw new ParseError("expected :");
      this.i++;
      entries.push({ key, value: this.parseCond() });
      this.skip();
      if (this.peek() === ",") {
        this.i++;
        this.skip();
        if (this.peek() === "}") {
          this.i++;
          break;
        }
        continue;
      }
      if (this.peek() === "}") {
        this.i++;
        break;
      }
      throw new ParseError("expected }");
    }
    return { t: "map", v: entries };
  }
}

function includes(left: Val, right: Val): boolean {
  if (right.t !== "list") return false;
  const needle = canonical(left);
  return right.v.some((item) => canonical(item) === needle);
}

function canonical(v: Val): string {
  if (v.t === "bool") return v.v ? "true" : "false";
  if (v.t === "null") return "null";
  if (v.t === "num") return `n:${v.v}`;
  if (v.t === "list") return `l:${v.v.map(canonical).join("|")}`;
  if (v.t === "map") return `m:${v.v.map((entry) => `${entry.key}=${canonical(entry.value)}`).join("|")}`;
  if (v.t === "relation") return `r:${v.database}.${v.schema}.${v.identifier}`;
  if (v.t === "dispatch") return `d:${v.namespace}.${v.name}`;
  if (v.t === "error") return `e:${v.v}`;
  return `s:${v.t === "str" ? v.v : v.v}`;
}

function compare(left: Val, right: Val, op: "==" | "!=" | ">" | "<" | ">=" | "<="): boolean {
  if (left.t === "num" && right.t === "num") {
    if (op === "==") return left.v === right.v;
    if (op === "!=") return left.v !== right.v;
    if (op === ">") return left.v > right.v;
    if (op === "<") return left.v < right.v;
    if (op === ">=") return left.v >= right.v;
    return left.v <= right.v;
  }
  const eq = canonical(left) === canonical(right);
  if (op === "==") return eq;
  if (op === "!=") return !eq;
  const ls = stringify(left);
  const rs = stringify(right);
  if (op === ">") return ls > rs;
  if (op === "<") return ls < rs;
  if (op === ">=") return ls >= rs;
  return ls <= rs;
}

function passesTest(item: Val, test: string, expected: Val | undefined): boolean {
  const name = test.toLowerCase();
  if (!name) return truthy(item);
  if (name === "equalto" || name === "eq" || name === "==") return expected ? compare(item, expected, "==") : false;
  if (name === "ne" || name === "!=") return expected ? compare(item, expected, "!=") : true;
  if (name === "in") return expected ? includes(item, expected) : false;
  if (name === "none" || name === "undefined") return item.t === "null";
  if (name === "defined") return item.t !== "null";
  return truthy(item);
}

function attrValue(item: Val, name: string): Val {
  if (item.t !== "map") return { t: "null" };
  return item.v.find((entry) => entry.key === name)?.value ?? { t: "null" };
}

function filterList(name: string, v: Val, args: { pos: Val[]; named: Record<string, Val> }): Val {
  const items = v.t === "list" ? v.v : [];
  const byAttr = name.endsWith("attr");
  const reject = name.startsWith("reject");
  const attr = byAttr ? valText(args.pos[0] ?? { t: "str", v: "" }) : "";
  const test = valText(args.pos[byAttr ? 1 : 0] ?? { t: "str", v: "" });
  const expected = args.pos[byAttr ? 2 : 1];
  return {
    t: "list",
    v: items.filter((item) => {
      const subject = byAttr ? attrValue(item, attr) : item;
      const ok = passesTest(subject, test, expected);
      return reject ? !ok : ok;
    }),
  };
}

function applyFilter(
  name: string,
  v: Val,
  args: { pos: Val[]; named: Record<string, Val> },
): Val {
  if (name === "upper") return { t: "str", v: stringify(v).toUpperCase() };
  if (name === "lower") return { t: "str", v: stringify(v).toLowerCase() };
  if (name === "trim") return { t: "str", v: stringify(v).trim() };
  if (name === "default") {
    const empty = v.t === "null" || (v.t === "str" && v.v === "") || (v.t === "sql" && v.v === "");
    return empty ? (args.pos[0] ?? v) : v;
  }
  if (name === "length") {
    if (v.t === "list") return { t: "num", v: v.v.length };
    if (v.t === "map") return { t: "num", v: v.v.length };
    return { t: "num", v: stringify(v).length };
  }
  if (name === "list") {
    if (v.t === "list") return v;
    if (v.t === "map") return { t: "list", v: v.v.map((entry) => entry.value) };
    return { t: "list", v: [v] };
  }
  if (name === "first") {
    if (v.t === "list") return v.v[0] ?? { t: "null" };
    return { t: "null" };
  }
  if (name === "last") {
    if (v.t === "list") return v.v[v.v.length - 1] ?? { t: "null" };
    return { t: "null" };
  }
  if (name === "join") {
    const sep = args.pos[0] ? stringify(args.pos[0]) : "";
    const items = v.t === "list" ? v.v : [];
    return { t: "str", v: items.map((item) => stringify(item)).join(sep) };
  }
  if (name === "attr") return attrValue(v, valText(args.pos[0] ?? { t: "str", v: "" }));
  if (name === "select" || name === "reject" || name === "selectattr" || name === "rejectattr") return filterList(name, v, args);
  if (name === "map") {
    const items = v.t === "list" ? v.v : [];
    const attr = args.named.attribute ? valText(args.named.attribute) : "";
    const fn = (args.pos[0] ? valText(args.pos[0]) : "").toLowerCase();
    return {
      t: "list",
      v: items.map((item) => {
        if (attr) {
          if (item.t === "map") {
            const found = item.v.find((entry) => entry.key === attr);
            return found ? found.value : { t: "str", v: "" };
          }
          return { t: "str", v: "" };
        }
        if (fn === "lower" || fn === "upper" || fn === "trim") return applyFilter(fn, item, { pos: [], named: {} });
        return item;
      }),
    };
  }
  return v;
}

function applyConfig(ctx: Ctx, named: Record<string, Val>) {
  for (const [key, val] of Object.entries(named)) {
    if (key === "materialized") ctx.config.materialized = valText(val) || "view";
    else if (key === "unique_key") ctx.config.uniqueKey = valText(val) || null;
    else if (key === "tags") {
      ctx.config.tags = val.t === "list" ? val.v.map(valText).filter(Boolean) : valText(val) ? [valText(val)] : [];
    } else if (key === "schema") ctx.config.schema = valText(val) || null;
    else if (key === "database" || key === "catalog") ctx.config.database = valText(val) || null;
    else if (key === "alias") ctx.config.alias = valText(val) || null;
    else if (key === "incremental_strategy") ctx.config.incrementalStrategy = valText(val) || null;
    else ctx.config.extras.push({ key, value: valText(val) });
  }
}

function mention(kind: "model" | "source" | "macro" | "doc", id: string): string {
  return `[[${kind}:${id}]]`;
}

function mentionValue(ctx: Ctx, value: Val): string {
  if (value.t === "relation") {
    const id = value.identifier;
    if (id && ctx.models.has(id)) return mention("model", id);
    const source = ctx.sources.find((item) => item.table === id || item.identifier === id);
    if (source) return mention("source", `${source.source}.${source.table}`);
    return id || "a relation";
  }
  if (value.t === "str") return value.v ? `'${value.v}'` : "";
  if (value.t === "num" || value.t === "bool") return valText(value);
  if (value.t === "list") return value.v.map((item) => mentionValue(ctx, item)).filter(Boolean).join(", ");
  if (value.t === "null" || value.t === "error") return "";
  const text = valText(value).replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

function callDescription(ctx: Ctx, name: string, args: { pos: Val[]; named: Record<string, Val> }): string {
  const short = name.split(".").pop() || name;
  const bits = [
    ...args.pos.map((value) => mentionValue(ctx, value)),
    ...Object.entries(args.named).map(([key, value]) => {
      const shown = mentionValue(ctx, value);
      return shown ? `${key}=${shown}` : "";
    }),
  ].filter(Boolean);
  const macro = mention("macro", short);
  if (!bits.length) return `Calls ${macro}.`;
  if (bits.length === 1 && bits[0].startsWith("[[")) return `Calls ${macro} on ${bits[0]}.`;
  return `Calls ${macro} with ${bits.join(", ")}.`;
}

function note(ctx: Ctx, message: string, jinja?: string) {
  const source = (jinja ?? ctx.noteJinja).replace(/\s+/g, " ").trim();
  const line = source ? `${source} — ${message}` : message;
  if (!ctx.warnings.includes(line)) ctx.warnings.push(line);
}

function warnOnce(ctx: Ctx, message: string) {
  if (ctx.warnings.some((line) => line === message || line.endsWith(` — ${message}`))) return;
  note(ctx, message);
}

export function splitCompileNote(warning: string): { jinja: string; message: string } {
  const mark = " — ";
  const at = warning.indexOf(mark);
  if (at <= 0) return { jinja: "", message: warning };
  const jinja = warning.slice(0, at);
  if (!jinja.startsWith("{{") && !jinja.startsWith("{%")) return { jinja: "", message: warning };
  return { jinja, message: warning.slice(at + mark.length) };
}

function sqlArg(v: Val): string {
  if (v.t === "str") return `'${v.v.replace(/'/g, "''")}'`;
  if (v.t === "null") return "null";
  if (v.t === "bool") return v.v ? "true" : "false";
  if (v.t === "list") return `[${v.v.map(sqlArg).join(", ")}]`;
  return stringify(v);
}

function renderCall(name: string, args: { pos: Val[]; named: Record<string, Val> }): string {
  const pos = args.pos.map(sqlArg);
  const named = Object.entries(args.named).map(([key, value]) => `${key}=${sqlArg(value)}`);
  return `${name}(${[...pos, ...named].join(", ")})`;
}

function strftime(format: string): string {
  const tokens: Record<string, string> = {
    "%Y": "2026",
    "%m": "01",
    "%d": "01",
    "%H": "00",
    "%M": "00",
    "%S": "00",
    "%f": "000000",
    "%%": "%",
  };
  return format.replace(/%[YmdHMS%f%]/g, (token) => tokens[token] ?? token);
}

function findMacro(name: string, ctx: Ctx): MacroDef | undefined {
  const short = name.split(".").pop()?.toLowerCase() ?? name.toLowerCase();
  const called = name.toLowerCase();
  return ctx.macros.find((macro) => {
    const own = macro.name.toLowerCase();
    if (own === called || own === short) return true;
    return Boolean(macro.package) && `${macro.package?.toLowerCase()}.${own}` === called;
  });
}

function bindMacroArg(param: MacroDef["params"][number], args: { pos: Val[]; named: Record<string, Val> }, index: number, ctx: Ctx): Val {
  if (args.named[param.name]) return args.named[param.name];
  if (args.pos[index]) return args.pos[index];
  if (param.defaultSql) return evalSafe(param.defaultSql, ctx);
  return { t: "null" };
}

function dispatchedMacro(name: string, namespace: string, ctx: Ctx): MacroDef | undefined {
  const prefixes = [namespace, ctx.projectName, ctx.settings.dialect, "default"].filter(Boolean);
  const wanted = new Set<string>([name.toLowerCase()]);
  for (const prefix of prefixes) {
    wanted.add(`${prefix}__${name}`.toLowerCase());
    wanted.add(`${prefix}_${name}`.toLowerCase());
  }
  const exact = ctx.macros.find((macro) => wanted.has(macro.name.toLowerCase()));
  if (exact) return exact;
  const tail = name.toLowerCase();
  const suffix = ctx.macros.filter((macro) => {
    const own = macro.name.toLowerCase();
    return own.endsWith(`__${tail}`) || own.endsWith(`_${tail}`);
  });
  return suffix.length === 1 ? suffix[0] : undefined;
}

function callDispatched(name: string, namespace: string, args: { pos: Val[]; named: Record<string, Val> }, ctx: Ctx): Val {
  const macro = dispatchedMacro(name, namespace, ctx);
  if (!macro) {
    warnOnce(ctx, `${mention("macro", name)} is not in this project.`);
    return { t: "sql", v: `/* ${name} is not in this project */` };
  }
  return expandMacro(macro, args, ctx);
}

function expandMacro(macro: MacroDef, args: { pos: Val[]; named: Record<string, Val> }, ctx: Ctx): Val {
  if (ctx.macroDepth > 12) {
    warnOnce(ctx, `${mention("macro", macro.name)} calls itself too many times, so this call is left as written.`);
    return { t: "sql", v: renderCall(macro.name, args) };
  }
  const scope: Scope = { ...ctx.scope };
  macro.params.forEach((param, index) => {
    scope[param.name] = bindMacroArg(param, args, index, ctx);
  });
  const child: Ctx = { ...ctx, scope, macroDepth: ctx.macroDepth + 1, loop: null };
  const buf = { out: "" };
  try {
    renderUntil({ buf, i: 0 }, lex(macro.body), child, new Set());
  } catch (err) {
    if (err instanceof MacroReturn) return err.value;
    throw err;
  }
  return { t: "sql", v: buf.out.trim() };
}

function surrogate(cols: string[], dialect: Dialect): string {
  const castType =
    dialect === "snowflake" ? "varchar" : dialect === "postgres" ? "text" : "string";
  const casts = cols.map((c) => `cast(${c} as ${castType})`);
  if (dialect === "databricks") return `md5(concat_ws('-', ${casts.join(", ")}))`;
  if (dialect === "bigquery") return `to_hex(md5(concat(${casts.join(", ")})))`;
  return `md5(${casts.join(" || '-' || ")})`;
}

function applyMethod(receiver: Val, method: string, args: { pos: Val[]; named: Record<string, Val> }): Val {
  const name = method.toLowerCase();
  if (name === "render") {
    if (receiver.t === "relation") return { t: "sql", v: receiver.rendered };
    return { t: "sql", v: stringify(receiver) };
  }
  if (name === "append" && receiver.t === "list") {
    receiver.v.push(args.pos[0] ?? { t: "null" });
    return { t: "null" };
  }
  if (name === "get") {
    const key = valText(args.pos[0] ?? { t: "str", v: "" });
    const fallback = args.pos[1] ?? { t: "null" };
    if (receiver.t === "map") return receiver.v.find((entry) => entry.key === key)?.value ?? fallback;
    const field = attrOf(receiver, key);
    return field.t === "null" ? fallback : field;
  }
  if (receiver.t === "map" && name === "keys") return { t: "list", v: receiver.v.map((entry) => ({ t: "str", v: entry.key })) };
  if (receiver.t === "map" && name === "values") return { t: "list", v: receiver.v.map((entry) => entry.value) };
  if (receiver.t === "map" && name === "items") {
    return { t: "list", v: receiver.v.map((entry) => ({ t: "list", v: [{ t: "str", v: entry.key }, entry.value] })) };
  }
  return { t: "sql", v: `${stringify(receiver)}.${method}(${args.pos.map(sqlArg).join(", ")})` };
}

function callMethod(name: string, args: { pos: Val[]; named: Record<string, Val> }, ctx: Ctx): Val | null {
  const parts = name.split(".");
  if (parts.length < 2) return null;
  const method = parts[parts.length - 1].toLowerCase();
  if (!["get", "keys", "values", "items", "append", "render"].includes(method)) return null;
  let receiver: Val;
  try {
    receiver = resolvePath(parts.slice(0, -1), ctx);
  } catch {
    return null;
  }
  if (method === "render") {
    if (receiver.t === "relation") return { t: "sql", v: receiver.rendered };
    return { t: "sql", v: stringify(receiver) };
  }
  if (method === "append" && receiver.t === "list") {
    receiver.v.push(args.pos[0] ?? { t: "null" });
    return { t: "null" };
  }
  if (method === "get") {
    const key = valText(args.pos[0] ?? { t: "str", v: "" });
    const fallback = args.pos[1] ?? { t: "null" };
    if (receiver.t === "map") return receiver.v.find((entry) => entry.key === key)?.value ?? fallback;
    const field = attrOf(receiver, key);
    return field.t === "null" ? fallback : field;
  }
  if (receiver.t !== "map") return { t: "list", v: [] };
  if (method === "keys") return { t: "list", v: receiver.v.map((entry) => ({ t: "str", v: entry.key })) };
  if (method === "values") return { t: "list", v: receiver.v.map((entry) => entry.value) };
  return { t: "list", v: receiver.v.map((entry) => ({ t: "list", v: [{ t: "str", v: entry.key }, entry.value] })) };
}

function columnObjects(names: string[]): Val {
  return {
    t: "list",
    v: names.filter(Boolean).map((name) =>
      mapVal([
        ["name", { t: "str", v: name }],
        ["column", { t: "str", v: name }],
        ["dtype", { t: "str", v: "string" }],
        ["data_type", { t: "str", v: "string" }],
      ]),
    ),
  };
}

function declaredColumns(ctx: Ctx, arg: Val | undefined): { names: string[]; label: string } | null {
  if (arg?.t === "relation" && arg.columns?.length) return { names: arg.columns, label: arg.identifier || "that relation" };
  const ident = arg?.t === "relation" ? arg.identifier : "";
  const schema = arg?.t === "relation" ? arg.schema : "";
  if (ident) {
    const modelColumns = ctx.columns.get(ident);
    if (modelColumns?.length) return { names: modelColumns, label: ident };
    const source =
      ctx.sources.find((item) => (item.identifier || item.table) === ident && (!schema || item.schema === schema)) ??
      ctx.sources.find((item) => item.table === ident || item.identifier === ident);
    if (source?.columns?.length) return { names: source.columns.map((column) => column.name), label: `${source.source}.${source.table}` };
  }
  if ((!arg || arg.t === "sql" || arg.t === "relation") && ctx.current) {
    const own = ctx.columns.get(ctx.current);
    if (own?.length && (!ident || ident === ctx.current || ident === (ctx.config.alias || ctx.current))) {
      return { names: own, label: ctx.current };
    }
  }
  return null;
}

function argText(args: { pos: Val[]; named: Record<string, Val> }, key: string, index: number): string {
  if (args.named[key]) return valText(args.named[key]);
  const positional = args.pos[index];
  if (positional && positional.t !== "relation") return valText(positional);
  return "";
}

function relationFromArgs(ctx: Ctx, args: { pos: Val[]; named: Record<string, Val> }): Val {
  const base = args.pos.find((item) => item.t === "relation");
  const database = argText(args, "database", 0) || argText(args, "catalog", 0) || (base?.t === "relation" ? base.database : "") || ctx.settings.database;
  const schema = argText(args, "schema", 1) || (base?.t === "relation" ? base.schema : "") || ctx.settings.schema;
  const identifier = argText(args, "identifier", 2) || argText(args, "table", 2) || (base?.t === "relation" ? base.identifier : "");
  const stamped = base?.t === "relation" ? base.columns : undefined;
  return relationVal(ctx, database, schema, identifier, undefined, undefined, stamped);
}

function stringList(value: Val | undefined): string[] {
  if (!value || value.t === "null") return [];
  if (value.t === "list") return value.v.map((item) => valText(item)).filter(Boolean);
  const text = valText(value);
  return text ? [text] : [];
}

function relationAlias(from: Val | undefined, alias: Val | undefined): string {
  if (!alias || alias.t === "null" || (alias.t === "bool" && !alias.v)) return "";
  if (alias.t === "bool") return from?.t === "relation" ? from.identifier : "";
  return valText(alias);
}

function renderUtilsColumns(fn: string, args: { pos: Val[]; named: Record<string, Val> }, ctx: Ctx): Val | null {
  const from = args.named.from ?? args.pos[0];
  const declared = declaredColumns(ctx, from);
  if (!declared) return null;
  const except = new Set(stringList(args.named.except ?? args.pos[1]).map((name) => name.toLowerCase()));
  const names = declared.names.filter((name) => !except.has(name.toLowerCase()));
  const where = declared.label.includes(".") ? mention("source", declared.label) : mention("model", declared.label);
  warnOnce(ctx, `Uses the ${names.length} columns declared on ${where}.`);
  if (fn === "dbt_utils.star") {
    const prefix = valText(args.named.prefix ?? { t: "str", v: "" });
    const suffix = valText(args.named.suffix ?? { t: "str", v: "" });
    const quote = args.named.quote_identifiers ? truthy(args.named.quote_identifiers) : true;
    const alias = relationAlias(from, args.named.relation_alias);
    const sql = names
      .map((name) => {
        const ident = `${prefix}${name}${suffix}`;
        const quoted = quote ? quoteIdent(ctx.settings.dialect, ident) : ident;
        return alias ? `${alias}.${quoted}` : quoted;
      })
      .join(",\n");
    return { t: "sql", v: sql || "*" };
  }
  return { t: "list", v: names.map((name) => ({ t: "str", v: name })) };
}

function callFn(name: string, args: { pos: Val[]; named: Record<string, Val> }, ctx: Ctx): Val {
  let fn = name.toLowerCase();
  if (fn.startsWith("builtins.")) fn = fn.slice("builtins.".length);
  else if (fn.startsWith("dbt.")) fn = fn.slice("dbt.".length);
  if (fn === "config") {
    applyConfig(ctx, args.named);
    return { t: "sql", v: "" };
  }
  if (fn === "ref") {
    const first = valText(args.pos[0] ?? { t: "str", v: "" });
    const second = args.pos.length >= 2 ? valText(args.pos[1]) : "";
    const pkg = second ? first : "";
    const model = second || first;
    if (!model) throw new ParseError("ref() needs a model name");
    const local = !pkg || pkg === ctx.projectName;
    if (!local) {
      ctx.packageRefs.push({ package: pkg, model });
      warnOnce(ctx, `${mention("model", model)} comes from ${pkg}, which is not part of this project.`);
      return { t: "sql", v: renderExternal(ctx.settings.dialect, pkg, model) };
    }
    ctx.refs.add(model);
    const known = ctx.models.get(model);
    if (!known) warnOnce(ctx, `${mention("model", model)} is not in this project.`);
    const schema = known?.schema || ctx.settings.schema;
    const database = known?.database || ctx.settings.database;
    const ident = known?.alias || model;
    return relationVal(ctx, database, schema, ident, undefined, undefined, ctx.columns.get(model));
  }
  if (fn === "source") {
    const source = valText(args.pos[0] ?? { t: "str", v: "" });
    const table = valText(args.pos[1] ?? { t: "str", v: "" });
    if (!source || !table) throw new ParseError("source() needs a source and a table");
    ctx.sourceRefs.push({ source, table });
    const found = ctx.sources.find((s) => s.source === source && s.table === table);
    if (!found) warnOnce(ctx, `${mention("source", `${source}.${table}`)} is not declared.`);
    const database = found?.database || ctx.settings.database;
    const schema = found?.schema || source;
    const ident = found?.identifier || found?.table || table;
    const meta = found?.meta ? yamlToVal(found.meta) : undefined;
    return relationVal(ctx, database, schema, ident, undefined, meta, found?.columns?.map((column) => column.name));
  }
  if (fn === "var") {
    const key = valText(args.pos[0] ?? { t: "str", v: "" });
    if (!key) throw new ParseError("var() needs a name");
    if (key in ctx.vars) return { t: "str", v: ctx.vars[key] };
    if (args.pos[1]) return args.pos[1];
    warnOnce(ctx, `var('${key}') has no value and no default.`);
    return { t: "str", v: "" };
  }
  if (fn === "is_incremental") return { t: "bool", v: ctx.settings.incremental };
  if (fn === "env_var") {
    const key = valText(args.pos[0] ?? { t: "str", v: "" });
    if (!key) throw new ParseError("env_var() needs a name");
    const found = (ctx.settings.env ?? []).find((row) => row.key === key && row.value !== "");
    if (found) return { t: "str", v: found.value };
    if (args.pos[1]) return args.pos[1];
    warnOnce(ctx, `env_var('${key}') is not set, so ${key} is used.`);
    return { t: "str", v: key };
  }
  if (fn === "doc") {
    const key = valText(args.pos[0] ?? { t: "str", v: "" });
    if (!key) throw new ParseError("doc() needs a name");
    const text = ctx.docs.get(key);
    if (text == null) {
      warnOnce(ctx, `${mention("doc", key)} has no text in this project.`);
      return { t: "str", v: "" };
    }
    return { t: "str", v: text };
  }
  if (fn === "adapter.get_columns_in_relation") {
    const arg = args.pos[0] ?? args.named.relation;
    const declared = declaredColumns(ctx, arg);
    if (declared) {
      const sourceHit = ctx.sources.find(
        (item) => item.table === declared.label || item.identifier === declared.label || `${item.source}.${item.table}` === declared.label,
      );
      const where = declared.label.includes(".")
        ? mention("source", declared.label)
        : ctx.models.has(declared.label)
          ? mention("model", declared.label)
          : sourceHit
            ? mention("source", `${sourceHit.source}.${sourceHit.table}`)
            : declared.label;
      warnOnce(ctx, `Uses the ${declared.names.length} columns declared on ${where}.`);
      return columnObjects(declared.names);
    }
    warnOnce(ctx, "No columns are declared for this relation, so none are listed.");
    return { t: "list", v: [] };
  }
  if (fn === "api.relation.create" || fn === "adapter.relation.create") return relationFromArgs(ctx, args);
  if (fn === "adapter.get_relation" || fn === "load_relation") {
    const passed = args.pos[0];
    if (passed?.t === "relation" && !args.named.identifier && !args.named.schema && !args.named.database) {
      warnOnce(ctx, `${name}() uses the relation as declared.`);
      return passed;
    }
    warnOnce(ctx, `${name}() uses the name as declared.`);
    return relationFromArgs(ctx, args);
  }
  if (fn === "adapter.dispatch") {
    const name = valText(args.pos[0] ?? { t: "str", v: "" });
    const namespace = valText(args.pos[1] ?? args.named.macro_namespace ?? { t: "str", v: "" });
    if (!name) throw new ParseError("adapter.dispatch needs a macro name");
    return { t: "dispatch", name, namespace };
  }
  if (fn === "adapter.quote") {
    return { t: "sql", v: quoteIdent(ctx.settings.dialect, valText(args.pos[0] ?? { t: "str", v: "" })) };
  }
  if (fn === "exceptions.raise_compiler_error" || fn === "exceptions.warn") {
    const message = valText(args.pos[0] ?? { t: "str", v: "" });
    warnOnce(ctx, message || `${name}() was called.`);
    return { t: "sql", v: "" };
  }
  if (fn === "log" || fn === "return") {
    if (fn === "return") throw new MacroReturn(args.pos[0] ?? { t: "sql", v: "" });
    return { t: "sql", v: "" };
  }
  if (fn === "namespace") return mapVal(Object.entries(args.named));
  if (fn === "run_started_at.strftime" || fn.endsWith(".strftime")) {
    const format = valText(args.pos[0] ?? { t: "str", v: "%Y-%m-%d %H:%M:%S" });
    return { t: "str", v: strftime(format) };
  }
  if (fn === "dbt_utils.generate_surrogate_key" || fn === "dbt_utils.surrogate_key") {
    const list = args.pos[0];
    if (!list || list.t !== "list") throw new ParseError("surrogate_key expects a list");
    const cols = list.v.map((item) => stringify(item)).filter(Boolean);
    if (!cols.length) throw new ParseError("surrogate_key list is empty");
    return { t: "sql", v: surrogate(cols, ctx.settings.dialect) };
  }
  if (fn === "this") return thisRelation(ctx);
  if (fn === "dbt_utils.star" || fn === "dbt_utils.get_filtered_columns_in_relation") {
    const rendered = renderUtilsColumns(fn, args, ctx);
    if (rendered) return rendered;
  }
  const method = callMethod(name, args, ctx);
  if (method) return method;
  const macro = findMacro(name, ctx);
  if (macro) return expandMacro(macro, args, ctx);
  warnOnce(ctx, callDescription(ctx, name, args));
  return { t: "sql", v: renderCall(name, args) };
}

function resolvePath(parts: string[], ctx: Ctx): Val {
  if (parts.length === 1) {
    const n = parts[0];
    if (n === "true" || n === "True") return { t: "bool", v: true };
    if (n === "false" || n === "False") return { t: "bool", v: false };
    if (n === "none" || n === "None" || n === "null" || n === "Null") return { t: "null" };
    if (n === "this") return thisRelation(ctx);
    if (n === "execute") return { t: "bool", v: true };
    if (n === "project_name") return { t: "str", v: ctx.projectName };
    if (n === "config") return configMap(ctx);
    if (n === "graph") return graphMap(ctx);
    if (n === "invocation_id") {
      return { t: "str", v: "strand" };
    }
    if (n === "run_started_at") {
      return { t: "str", v: "2026-01-01 00:00:00.000000" };
    }
    if (n in ctx.scope) return ctx.scope[n];
    if (n === "target") return { t: "str", v: ctx.settings.targetName };
    throw new ParseError(`unknown name '${n}'`);
  }
  if (parts[0] === "flags") {
    const field = (parts[1] ?? "").toUpperCase();
    if (field === "FULL_REFRESH") return { t: "bool", v: !ctx.settings.incremental };
    throw new ParseError(`unknown flags.${parts[1] ?? ""}`);
  }
  if (parts[0] === "target") {
    const field = parts[1];
    if (field === "name") return { t: "str", v: ctx.settings.targetName };
    if (field === "schema") return { t: "str", v: ctx.config.schema || ctx.settings.schema };
    if (field === "database" || field === "catalog") return { t: "str", v: ctx.settings.database };
    throw new ParseError(`unknown target.${field}`);
  }
  if (parts[0] === "loop") {
    if (!ctx.loop) throw new ParseError("loop used outside for");
    const field = parts[1];
    if (field === "first") return { t: "bool", v: ctx.loop.first };
    if (field === "last") return { t: "bool", v: ctx.loop.last };
    if (field === "index") return { t: "num", v: ctx.loop.index };
    if (field === "index0") return { t: "num", v: ctx.loop.index0 };
    throw new ParseError(`unknown loop.${field}`);
  }
  if (parts[0] === "graph" || parts[0] === "config" || parts[0] in ctx.scope) {
    let current = resolvePath([parts[0]], ctx);
    for (const field of parts.slice(1)) current = attrOf(current, field);
    return current;
  }
  throw new ParseError(`unknown name '${parts.join(".")}'`);
}

function evalExpr(expr: string, ctx: Ctx): Val {
  const p = new Parser(expr, ctx);
  const v = p.parseCond();
  p.skip();
  if (p.remaining().trim()) throw new ParseError(`leftover '${p.remaining().trim().slice(0, 24)}'`);
  return v;
}

function evalSafe(expr: string, ctx: Ctx): Val {
  const prev = ctx.noteJinja;
  ctx.noteJinja = `{{ ${expr.replace(/\s+/g, " ").trim()} }}`;
  try {
    return evalExpr(expr, ctx);
  } catch (err) {
    if (err instanceof MacroReturn) throw err;
    const msg = err instanceof Error ? err.message : "parse error";
    note(ctx, msg);
    return { t: "error", v: `/* unresolved: ${expr.trim().replace(/\*\//g, "")} */` };
  } finally {
    ctx.noteJinja = prev;
  }
}

type St = { buf: { out: string }; i: number };

function captureUntil(st: St, toks: Tok[], stop: Set<string>): Tok[] {
  const start = st.i;
  let depth = 0;
  while (st.i < toks.length) {
    const tok = toks[st.i];
    if (tok.kind === "stmt") {
      const w = firstWord(tok.text);
      if (depth === 0 && stop.has(w)) return toks.slice(start, st.i);
      if (w === "if" || w === "for") depth++;
      else if (w === "endif" || w === "endfor") depth = Math.max(0, depth - 1);
      else if (w === "set" && !tok.text.includes("=")) depth++;
      else if (w === "endset") depth = Math.max(0, depth - 1);
    }
    st.i++;
  }
  return toks.slice(start);
}

function renderUntil(st: St, toks: Tok[], ctx: Ctx, stop: Set<string>): string {
  while (st.i < toks.length) {
    const tok = toks[st.i];
    if (tok.kind === "stmt") {
      const w = firstWord(tok.text);
      if (stop.has(w)) return w;
      if (w === "if") {
        handleIf(st, toks, ctx);
        continue;
      }
      if (w === "for") {
        handleFor(st, toks, ctx);
        continue;
      }
      if (w === "set") {
        handleSet(st, toks, ctx);
        continue;
      }
      if (w === "do") {
        st.i++;
        evalSafe(tok.text.replace(/^do\b/i, "").trim(), ctx);
        continue;
      }
      if (w === "elif" || w === "else" || w === "endif" || w === "endfor" || w === "endset") {
        st.i++;
        continue;
      }
      note(ctx, `Leaves this {% ${w} %} block in the SQL.`, `{% ${tok.text.replace(/\s+/g, " ").trim()} %}`);
      st.i++;
      continue;
    }
    if (tok.kind === "text") {
      st.i++;
      st.buf.out += tok.text;
      continue;
    }
    st.i++;
    st.buf.out += stringify(evalSafe(tok.text, ctx));
  }
  return "eof";
}

function handleIf(st: St, toks: Tok[], ctx: Ctx) {
  const tok = toks[st.i];
  st.i++;
  const condSrc = tok.text.replace(/^if\b/i, "").trim();
  let taken = truthy(evalSafe(condSrc, ctx));
  const stops = new Set(["elif", "else", "endif"]);
  if (taken) renderUntil(st, toks, ctx, stops);
  else captureUntil(st, toks, stops);
  while (st.i < toks.length) {
    const next = toks[st.i];
    const w = firstWord(next.text);
    if (w === "elif") {
      st.i++;
      const elifCond = next.text.replace(/^elif\b/i, "").trim();
      const ok = !taken && truthy(evalSafe(elifCond, ctx));
      if (ok) {
        taken = true;
        renderUntil(st, toks, ctx, stops);
      } else captureUntil(st, toks, stops);
      continue;
    }
    if (w === "else") {
      st.i++;
      if (!taken) {
        taken = true;
        renderUntil(st, toks, ctx, new Set(["endif"]));
      } else captureUntil(st, toks, new Set(["endif"]));
      continue;
    }
    if (w === "endif") {
      st.i++;
      return;
    }
    return;
  }
}

function splitForIf(expr: string): { list: string; filter: string | null } {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      const m = /^\s+if\s+/i.exec(expr.slice(i));
      if (m && !/\belse\b/i.test(expr.slice(i + m[0].length))) {
        return { list: expr.slice(0, i).trim(), filter: expr.slice(i + m[0].length).trim() };
      }
    }
  }
  return { list: expr.trim(), filter: null };
}

function unpackLoop(names: string[], item: Val): Scope {
  if (names.length === 1) return { [names[0]]: item };
  const values = item.t === "list" ? item.v : [item];
  const scope: Scope = {};
  names.forEach((name, index) => {
    scope[name] = values[index] ?? { t: "null" };
  });
  return scope;
}

function handleFor(st: St, toks: Tok[], ctx: Ctx) {
  const tok = toks[st.i];
  st.i++;
  const header = tok.text.replace(/\s+/g, " ").trim().replace(/\s+recursive$/i, "");
  const parsed = /^for\s+\(?\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*,?\s*\)?\s+in\s+([\s\S]+)$/i.exec(header);
  if (!parsed) {
    note(ctx, "Could not read this loop.", `{% ${header} %}`);
    captureUntil(st, toks, new Set(["endfor"]));
    if (st.i < toks.length && firstWord(toks[st.i].text) === "endfor") st.i++;
    return;
  }
  const names = parsed[1].split(",").map((name) => name.trim());
  const { list, filter } = splitForIf(parsed[2]);
  const listVal = evalSafe(list, ctx);
  const body = captureUntil(st, toks, new Set(["endfor"]));
  if (st.i < toks.length && firstWord(toks[st.i].text) === "endfor") st.i++;
  const listItems =
    listVal.t === "list" ? listVal.v : listVal.t === "map" ? listVal.v.map((entry) => ({ t: "str" as const, v: entry.key })) : null;
  if (!listItems) {
    note(ctx, `for ${names.join(", ")} expected a list.`, `{% ${header} %}`);
    return;
  }
  const items = listItems.filter((item) => {
    if (!filter) return true;
    const child: Ctx = { ...ctx, scope: { ...ctx.scope, ...unpackLoop(names, item) }, loop: null };
    return truthy(evalSafe(filter, child));
  });
  items.forEach((item, idx) => {
    const child: Ctx = {
      ...ctx,
      scope: { ...ctx.scope, ...unpackLoop(names, item) },
      loop: { first: idx === 0, last: idx === items.length - 1, index: idx + 1, index0: idx },
    };
    renderUntil({ buf: st.buf, i: 0 }, body, child, new Set());
  });
}

function eqOutsideStrings(s: string): number {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "=" && s[i + 1] !== "=" && s[i - 1] !== "=" && s[i - 1] !== "!" && s[i - 1] !== "<" && s[i - 1] !== ">") {
      return i;
    }
  }
  return -1;
}

function handleSet(st: St, toks: Tok[], ctx: Ctx) {
  const tok = toks[st.i];
  st.i++;
  const rest = tok.text.replace(/^set\s+/i, "").trim();
  const eq = eqOutsideStrings(rest);
  if (eq >= 0) {
    const name = rest.slice(0, eq).trim();
    const expr = rest.slice(eq + 1).trim();
    if (!/^[A-Za-z_]\w*$/.test(name)) {
      note(ctx, "Could not assign this name.", `{% set ${rest.replace(/\s+/g, " ").trim()} %}`);
      return;
    }
    ctx.scope[name] = evalSafe(expr, ctx);
    return;
  }
  const name = rest.split(/\s+/)[0] ?? "";
  const body = captureUntil(st, toks, new Set(["endset"]));
  if (st.i < toks.length && firstWord(toks[st.i].text) === "endset") st.i++;
  const buf = { out: "" };
  renderUntil({ buf, i: 0 }, body, ctx, new Set());
  if (/^[A-Za-z_]\w*$/.test(name)) ctx.scope[name] = { t: "str", v: buf.out };
}

function tidy(sql: string): string {
  return sql
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function renderExternal(dialect: Dialect, pkg: string, model: string): string {
  if (dialect === "snowflake") return `${pkg}.${model}`.toUpperCase();
  if (dialect === "bigquery") return `\`${pkg}.${model}\``;
  if (dialect === "databricks") return `\`${pkg}\`.\`${model}\``;
  return `"${pkg}"."${model}"`;
}

export function scanDependencies(sql: string): {
  refs: string[];
  packages: { package: string; model: string }[];
  sources: { source: string; table: string }[];
} {
  const cleaned = sql.replace(/\{#[\s\S]*?#\}/g, " ");
  const refs = new Set<string>();
  const packages: { package: string; model: string }[] = [];
  const seenPkg = new Set<string>();
  const sources: { source: string; table: string }[] = [];
  const seen = new Set<string>();
  for (const match of cleaned.matchAll(/\bref\s*\(\s*['"]([\w]+)['"](?:\s*,\s*['"]([\w]+)['"])?/gi)) {
    if (match[2]) {
      const key = `${match[1]}.${match[2]}`;
      if (seenPkg.has(key)) continue;
      seenPkg.add(key);
      packages.push({ package: match[1], model: match[2] });
    } else {
      refs.add(match[1]);
    }
  }
  for (const match of cleaned.matchAll(/\bsource\s*\(\s*['"]([\w]+)['"]\s*,\s*['"]([\w]+)['"]/gi)) {
    const key = `${match[1]}.${match[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push({ source: match[1], table: match[2] });
  }
  return { refs: [...refs], packages, sources };
}

export function sawIncremental(sql: string): boolean {
  return /\bis_incremental\s*\(\s*\)/.test(sql);
}

export function extractConfig(sql: string, settings: CompileSettings): ModelConfig {
  const ctx = makeCtx("__config__", { name: "", models: [], sources: [], vars: [] }, settings, new Map());
  for (const tok of lex(sql)) {
    if (tok.kind === "expr" && /^\s*config\s*\(/i.test(tok.text)) evalSafe(tok.text, ctx);
  }
  return ctx.config;
}

function makeCtx(current: string, project: Project, settings: CompileSettings, models: Map<string, ModelConfig>): Ctx {
  const vars: Record<string, string> = {};
  for (const row of project.vars) {
    if (row.key.trim()) vars[row.key.trim()] = row.value;
  }
  return {
    settings,
    vars,
    models,
    sources: project.sources,
    current,
    scope: {},
    loop: null,
    config: EMPTY_CONFIG(),
    warnings: [],
    refs: new Set(),
    sourceRefs: [],
    packageRefs: [],
    projectName: project.name,
    macros: project.macros ?? [],
    docs: new Map((project.docs ?? []).map((doc) => [doc.name, doc.body])),
    macroDepth: 0,
    noteJinja: "",
    columns: new Map(
      project.models.flatMap((model) =>
        model.columns?.length ? [[model.name, model.columns.map((column) => column.name)] as [string, string[]]] : [],
      ),
    ),
    modelMeta: mapVal([]),
  };
}

export function compileModel(modelName: string, project: Project, settings: CompileSettings): CompileResult {
  const model = project.models.find((m) => m.name === modelName);
  const sql = model?.sql ?? "";
  const models = new Map<string, ModelConfig>();
  for (const item of project.models) {
    const config = extractConfig(item.sql, settings);
    if (!config.schema && item.schema) config.schema = item.schema;
    if (!config.database && item.database) config.database = item.database;
    models.set(item.name, config);
  }
  const ctx = makeCtx(modelName, project, settings, models);
  ctx.config = models.get(modelName) ?? EMPTY_CONFIG();
  if (model?.meta) ctx.modelMeta = yamlToVal(model.meta);
  const toks = lex(sql);
  const buf = { out: "" };
  try {
    renderUntil({ buf, i: 0 }, toks, ctx, new Set());
  } catch (err) {
    if (!(err instanceof MacroReturn)) throw err;
    buf.out = stringify(err.value);
  }
  const scanned = scanDependencies(sql);
  for (const ref of scanned.refs) ctx.refs.add(ref);
  for (const ext of scanned.packages) {
    if (!ext.package || ext.package === project.name) ctx.refs.add(ext.model);
    else if (!ctx.packageRefs.some((item) => item.package === ext.package && item.model === ext.model)) {
      ctx.packageRefs.push(ext);
    }
  }
  for (const source of scanned.sources) {
    if (!ctx.sourceRefs.some((s) => s.source === source.source && s.table === source.table)) {
      ctx.sourceRefs.push(source);
    }
  }
  const warnings = [...new Set(ctx.warnings)];
  return {
    sql: tidy(buf.out),
    warnings,
    config: ctx.config,
    refs: [...ctx.refs],
    sources: ctx.sourceRefs,
    packages: ctx.packageRefs,
    relation: currentRelation(ctx),
    sawIncremental: sawIncremental(sql),
  };
}

export function renderSnippet(
  text: string,
  settings: CompileSettings,
  vars: { key: string; value: string }[] = [],
): { text: string; warnings: string[] } {
  const ctx = makeCtx("", { name: "", models: [], sources: [], vars }, settings, new Map());
  const buf = { out: "" };
  try {
    renderUntil({ buf, i: 0 }, lex(text), ctx, new Set());
  } catch (err) {
    if (!(err instanceof MacroReturn)) throw err;
    buf.out = stringify(err.value);
  }
  return { text: buf.out.trim(), warnings: [...new Set(ctx.warnings)] };
}

export function inferLayer(name: string): "staging" | "intermediate" | "mart" | "other" {
  if (/^stg_/.test(name)) return "staging";
  if (/^int_/.test(name)) return "intermediate";
  if (/^(fct_|dim_|mart_|rpt_|agg_)/.test(name)) return "mart";
  return "other";
}

export const LAYER_LABEL: Record<ReturnType<typeof inferLayer>, string> = {
  staging: "Staging",
  intermediate: "Intermediate",
  mart: "Mart",
  other: "Model",
};
