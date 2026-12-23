import { compileModel, extractConfig, type ColumnEdge, type CompileSettings, type Project } from "./compile.ts";

export type ColumnVia = "direct" | "rename" | "expression" | "star" | "here" | "join" | "filter" | "group";

export type ColumnStep = {
  id: string;
  label: string;
  column: string;
  /** Upstream field names when this hop changed the name or the formula. */
  from: string;
  expression: string;
  via: ColumnVia;
  kind: "model" | "source" | "package";
  /** Set when the trail cannot go further, or when a select * is only a guess. */
  note?: string;
  /** Column description from YAML. Passthrough and rename inherit it. A calculation does not. */
  description?: string;
};

export type FieldMatch = {
  model: string;
  column: string;
  from: string;
  description: string;
};

export type ColumnTrace = {
  columns: string[];
  paths: ColumnStep[][];
  downstream: ColumnStep[];
};

const STOP = new Set([
  "on", "where", "join", "left", "right", "full", "inner", "cross", "group", "order", "limit", "qualify", "union",
  "select", "from", "as", "using", "lateral", "window", "having", "and", "or", "when", "then", "else", "end",
  "offset", "fetch", "natural", "outer", "except", "intersect", "by", "over", "partition", "distinct", "all",
  "case", "cast", "coalesce", "nullif", "sum", "count", "avg", "min", "max", "null", "true", "false", "not", "in",
  "is", "like", "between", "date", "timestamp", "decimal", "numeric", "int", "integer", "bigint", "string",
  "varchar", "float", "double", "boolean", "char", "text",
]);

type ColRef = { table?: string; column: string };
type Output = { name: string; expression: string; refs: ColRef[]; star: boolean; except: string[] | null };
type Input = { alias: string; relation: string; sql?: string };
type Query = { outputs: Output[]; inputs: Input[] };
type ColList = { names: string[]; complete: boolean };

function strip(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function kw(sql: string, i: number, word: string): boolean {
  if (sql.slice(i, i + word.length).toLowerCase() !== word) return false;
  const before = sql[i - 1] ?? " ";
  const after = sql[i + word.length] ?? " ";
  return !/[\w$]/.test(before) && !/[\w$]/.test(after);
}

function skipSpace(sql: string, i: number): number {
  while (/\s/.test(sql[i] ?? "")) i += 1;
  return i;
}

function readPart(sql: string, i: number): { text: string; i: number } | null {
  i = skipSpace(sql, i);
  const q = sql[i];
  if (q === "`" || q === '"') {
    const end = sql.indexOf(q, i + 1);
    if (end < 0) return null;
    return { text: sql.slice(i + 1, end), i: end + 1 };
  }
  const match = /^[A-Za-z_][\w$]*/.exec(sql.slice(i));
  if (!match) return null;
  return { text: match[0], i: i + match[0].length };
}

function readDotted(sql: string, i: number): { parts: string[]; i: number } | null {
  const first = readPart(sql, i);
  if (!first) return null;
  const parts = [first.text];
  let at = first.i;
  while (true) {
    const next = skipSpace(sql, at);
    if (sql[next] !== ".") break;
    const part = readPart(sql, next + 1);
    if (!part) break;
    parts.push(part.text);
    at = part.i;
  }
  return { parts, i: at };
}

function matchingParen(sql: string, open: number): number {
  let depth = 0;
  let quote: "'" | '"' | "`" | null = null;
  for (let i = open; i < sql.length; i += 1) {
    const c = sql[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return sql.length - 1;
}

function splitTop(sql: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let paren = 0;
  let quote: "'" | '"' | "`" | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const c = sql[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") paren += 1;
    else if (c === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && c === ",") {
      parts.push(sql.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail) parts.push(tail);
  return parts.filter(Boolean);
}

function outputOf(expr: string): Output {
  const trimmed = expr.trim().replace(/\s+/g, " ");
  const asMatch = /^(.*)\s+as\s+((?:`[^`]+`|"[^"]+"|[A-Za-z_][\w$]*))\s*$/i.exec(trimmed);
  let expression = trimmed;
  let name = "";
  if (asMatch) {
    expression = asMatch[1].trim();
    name = asMatch[2].replace(/^[`"]|[`"]$/g, "");
  } else {
    const bare = /^(?:(?:`[^`]+`|"[^"]+"|[A-Za-z_][\w$]*)\s*\.\s*)*(`[^`]+`|"[^"]+"|[A-Za-z_][\w$]*)$/.exec(trimmed);
    name = bare ? bare[1].replace(/^[`"]|[`"]$/g, "") : trimmed === "*" ? "*" : "expr";
  }
  const star = starShape(expression);
  if (star === "opaque") return { name: name || expression, expression, refs: [], star: true, except: null };
  if (star) return { name: star.alias ? `${star.alias}.*` : "*", expression, refs: [], star: true, except: star.except };
  return { name, expression, refs: [], star: false, except: null };
}

/** `*` and `alias.*`, including EXCEPT/EXCLUDE. REPLACE stays unresolved because it renames columns. */
function starShape(expression: string): { alias?: string; except: string[] } | "opaque" | null {
  const match = /^((?:[`"]?[\w$]+[`"]?\s*\.\s*)?)\*(?:\s+(except|exclude|replace|rename)\b\s*([\s\S]*))?$/i.exec(expression.trim());
  if (!match) return null;
  const modifier = match[2]?.toLowerCase();
  if (modifier === "replace" || modifier === "rename") return "opaque";
  let except: string[] = [];
  if (modifier === "except" || modifier === "exclude") {
    const body = /\(([^)]*)\)/.exec(match[3] ?? "");
    if (!body) return "opaque";
    except = body[1]
      .split(",")
      .map((part) => part.trim().replace(/^[`"]|[`"]$/g, ""))
      .filter(Boolean);
  }
  const alias = match[1].replace(/[`".\s]/g, "");
  return { alias: alias || undefined, except };
}

function refsIn(expression: string, aliases: Set<string>): ColRef[] {
  const refs: ColRef[] = [];
  const re = /(`[^`]+`|"[^"]+"|[A-Za-z_][\w$]*)/g;
  const tokens: { text: string; index: number; end: number }[] = [];
  for (const match of expression.matchAll(re)) {
    tokens.push({ text: match[1].replace(/^[`"]|[`"]$/g, ""), index: match.index ?? 0, end: (match.index ?? 0) + match[1].length });
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const gap = expression.slice(token.end, tokens[i + 1]?.index ?? expression.length);
    const dotted = /^\s*\.\s*$/.test(gap);
    if (dotted) continue;
    const prevGap = i > 0 ? expression.slice(tokens[i - 1].end, token.index) : "";
    if (/^\s*\.\s*$/.test(prevGap)) {
      const head = tokens[i - 1].text;
      if (aliases.has(head.toLowerCase())) refs.push({ table: head, column: token.text });
      continue;
    }
    if (STOP.has(token.text.toLowerCase())) continue;
    if (/^\s*\(/.test(expression.slice(token.end))) continue;
    refs.push({ column: token.text });
  }
  return refs;
}

function clauseUses(sql: string, aliases: Set<string>): { kind: "join" | "filter" | "group"; refs: ColRef[] }[] {
  const uses: { kind: "join" | "filter" | "group"; refs: ColRef[] }[] = [];
  let paren = 0;
  let quote: "'" | '"' | "`" | null = null;
  const take = (at: number, kind: "join" | "filter" | "group", len: number) => {
    let depth = 0;
    let q: "'" | '"' | "`" | null = null;
    let j = at + len;
    for (; j < sql.length; j += 1) {
      const c = sql[j];
      if (q) {
        if (c === q) q = null;
        continue;
      }
      if (c === "'" || c === '"' || c === "`") {
        q = c;
        continue;
      }
      if (c === "(") depth += 1;
      else if (c === ")") depth = Math.max(0, depth - 1);
      else if (
        depth === 0 &&
        (kw(sql, j, "where") ||
          kw(sql, j, "group") ||
          kw(sql, j, "order") ||
          kw(sql, j, "limit") ||
          kw(sql, j, "having") ||
          kw(sql, j, "qualify") ||
          kw(sql, j, "union") ||
          kw(sql, j, "join") ||
          kw(sql, j, "from") ||
          kw(sql, j, "select") ||
          kw(sql, j, "window"))
      ) {
        break;
      }
    }
    const refs = refsIn(sql.slice(at + len, j), aliases);
    if (refs.length) uses.push({ kind, refs });
    return j;
  };
  for (let i = 0; i < sql.length; i += 1) {
    const c = sql[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") paren += 1;
    else if (c === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && kw(sql, i, "on")) i = take(i, "join", 2) - 1;
    else if (paren === 0 && kw(sql, i, "where")) i = take(i, "filter", 5) - 1;
    else if (paren === 0 && kw(sql, i, "having")) i = take(i, "filter", 6) - 1;
    else if (paren === 0 && kw(sql, i, "qualify")) i = take(i, "filter", 7) - 1;
    else if (paren === 0 && kw(sql, i, "group")) i = take(i, "group", 5) - 1;
  }
  return uses;
}

function readAlias(sql: string, i: number, fallback: string): { alias: string; i: number } {
  let at = skipSpace(sql, i);
  let explicit = false;
  if (kw(sql, at, "as")) {
    explicit = true;
    at = skipSpace(sql, at + 2);
  }
  const part = readPart(sql, at);
  if (!part) return { alias: fallback, i };
  if (!explicit && STOP.has(part.text.toLowerCase())) return { alias: fallback, i };
  return { alias: part.text, i: part.i };
}

function parseQuery(sql: string): Query {
  const outputs: Output[] = [];
  const inputs: Input[] = [];
  let paren = 0;
  let quote: "'" | '"' | "`" | null = null;
  let selectAt = -1;
  for (let i = 0; i < sql.length; i += 1) {
    const c = sql[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") paren += 1;
    else if (c === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && selectAt < 0 && kw(sql, i, "select")) selectAt = i;
    else if (paren === 0 && (kw(sql, i, "from") || kw(sql, i, "join"))) {
      const word = kw(sql, i, "join") ? "join" : "from";
      if (word === "from" && selectAt >= 0) {
        const list = sql.slice(selectAt + "select".length, i).replace(/^\s*distinct\s+/i, "");
        for (const item of splitTop(list)) outputs.push(outputOf(item));
        selectAt = -2;
      }
      let at = skipSpace(sql, i + word.length);
      if (sql[at] === "(") {
        const close = matchingParen(sql, at);
        const inner = sql.slice(at + 1, close);
        const alias = readAlias(sql, close + 1, "");
        if (alias.alias) inputs.push({ alias: alias.alias, relation: alias.alias, sql: inner });
        i = Math.max(i, alias.i - 1);
        continue;
      }
      const dotted = readDotted(sql, at);
      if (!dotted) continue;
      const relation = dotted.parts[dotted.parts.length - 1] ?? "";
      const alias = readAlias(sql, dotted.i, relation);
      inputs.push({ alias: alias.alias || relation, relation });
      i = Math.max(i, alias.i - 1);
    }
  }
  if (selectAt >= 0) {
    const list = sql.slice(selectAt + "select".length).replace(/^\s*distinct\s+/i, "");
    for (const item of splitTop(list)) outputs.push(outputOf(item));
  }
  const aliases = new Set(inputs.map((input) => input.alias.toLowerCase()));
  for (const output of outputs) output.refs = output.star ? [] : refsIn(output.expression, aliases);
  return { outputs, inputs };
}

function splitUnions(sql: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let paren = 0;
  let quote: "'" | '"' | "`" | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const c = sql[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") paren += 1;
    else if (c === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && kw(sql, i, "union")) {
      parts.push(sql.slice(start, i).trim());
      i += "union".length;
      while (/\s/.test(sql[i] ?? "")) i += 1;
      if (kw(sql, i, "all")) i += 3;
      start = i;
    }
  }
  parts.push(sql.slice(start).trim());
  return parts.filter(Boolean);
}

function splitCtes(sql: string): { ctes: Map<string, string>; rest: string } {
  const ctes = new Map<string, string>();
  let i = skipSpace(sql, 0);
  if (!kw(sql, i, "with")) return { ctes, rest: sql };
  i += 4;
  while (i < sql.length) {
    i = skipSpace(sql, i);
    if (sql[i] === ",") i = skipSpace(sql, i + 1);
    if (kw(sql, i, "select")) break;
    const name = readPart(sql, i);
    if (!name) break;
    i = skipSpace(sql, name.i);
    if (!kw(sql, i, "as")) break;
    i = skipSpace(sql, i + 2);
    if (sql[i] !== "(") break;
    const close = matchingParen(sql, i);
    ctes.set(name.text.toLowerCase(), sql.slice(i + 1, close));
    i = close + 1;
  }
  return { ctes, rest: sql.slice(i) };
}

function nodeFor(relation: string, project: Project, index?: Map<string, NodeRef> | null): NodeRef | null {
  const key = relation.replace(/[`"]/g, "").toLowerCase();
  if (index) return index.get(key) ?? null;
  const model = project.models.find((item) => item.name.toLowerCase() === key);
  if (model) return { id: model.name, label: model.name, kind: "model" };
  const source = project.sources.find((item) => (item.identifier || item.table).toLowerCase() === key || item.table.toLowerCase() === key);
  if (source) return { id: `source:${source.source}.${source.table}`, label: `${source.source}.${source.table}`, kind: "source" };
  return null;
}

function relationIndex(project: Project, settings: CompileSettings): Map<string, NodeRef> {
  const map = new Map<string, NodeRef>();
  const put = (key: string, node: NodeRef) => {
    const cleaned = key.replace(/[`"]/g, "").trim().toLowerCase();
    if (cleaned && !map.has(cleaned)) map.set(cleaned, node);
  };
  for (const model of project.models) {
    const node: NodeRef = { id: model.name, label: model.name, kind: "model" };
    put(model.name, node);
    if (/\balias\s*=/.test(model.sql)) {
      try {
        const alias = extractConfig(model.sql, settings).alias;
        if (alias) put(alias, node);
      } catch {
        /* alias is optional */
      }
    }
  }
  for (const source of project.sources) {
    const node: NodeRef = { id: `source:${source.source}.${source.table}`, label: `${source.source}.${source.table}`, kind: "source" };
    put(source.table, node);
    if (source.identifier) put(source.identifier, node);
  }
  return map;
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function stronger(a: ColumnVia, b: ColumnVia): ColumnVia {
  const rank: Record<ColumnVia, number> = { here: 0, star: 1, join: 2, filter: 2, group: 2, direct: 3, rename: 4, expression: 5 };
  return rank[a] >= rank[b] ? a : b;
}

function viaOf(output: Output, ref: ColRef | null): ColumnVia {
  if (output.star) return "star";
  if (!ref) return "here";
  const plain = output.expression.replace(/\s+/g, "").toLowerCase();
  const quoted = ref.table ? `${ref.table}.${ref.column}`.toLowerCase() : ref.column.toLowerCase();
  if (plain === quoted || plain === ref.column.toLowerCase()) return same(output.name, ref.column) ? "direct" : "rename";
  return "expression";
}

type Hit = { id: string; label: string; kind: ColumnStep["kind"]; column: string; expression: string; via: ColumnVia; note?: string };
type NodeRef = { id: string; label: string; kind: ColumnStep["kind"] };

type ResolveCtx = {
  settings: CompileSettings;
  cache: Map<string, string>;
  lists: Map<string, ColList>;
  nodes: Map<string, NodeRef>;
};

function addName(names: string[], name: string) {
  if (!name || name === "expr" || name === "*") return;
  if (!names.some((item) => same(item, name))) names.push(name);
}

function columnsOfSql(sql: string, scope: Map<string, string>, project: Project, ctx: ResolveCtx, stack: Set<string>): ColList {
  const { ctes, rest } = splitCtes(sql);
  const merged = new Map(scope);
  for (const [name, body] of ctes) merged.set(name, body);
  const names: string[] = [];
  let complete = true;
  for (const part of splitUnions(rest)) {
    const nested = splitCtes(part);
    const local = new Map(merged);
    for (const [name, body] of nested.ctes) local.set(name, body);
    const query = parseQuery(nested.rest);
    for (const output of query.outputs) {
      if (!output.star) {
        addName(names, output.name);
        continue;
      }
      const shape = starShape(output.expression);
      if (!shape || shape === "opaque") {
        complete = false;
        continue;
      }
      const inputs = shape.alias ? query.inputs.filter((input) => same(input.alias, shape.alias ?? "")) : query.inputs;
      if (!inputs.length) {
        complete = false;
        continue;
      }
      for (const input of inputs) {
        const list = columnsOfInput(input, local, project, ctx, stack);
        if (!list || !list.complete) complete = false;
        for (const column of list?.names ?? []) {
          if (shape.except.some((item) => same(item, column))) continue;
          addName(names, column);
        }
      }
    }
  }
  return { names, complete };
}

function columnsOfInput(input: Input, scope: Map<string, string>, project: Project, ctx: ResolveCtx, stack: Set<string>): ColList | null {
  if (input.sql) return columnsOfSql(input.sql, scope, project, ctx, stack);
  const cte = scope.get(input.relation.toLowerCase()) ?? scope.get(input.alias.toLowerCase());
  if (cte) return columnsOfSql(cte, scope, project, ctx, stack);
  const node = nodeFor(input.relation, project, ctx.nodes);
  if (node?.kind === "model") return columnsOfModel(node.id, project, ctx, stack);
  if (node?.kind !== "source") return null;
  const source = project.sources.find((item) => node.id === `source:${item.source}.${item.table}`);
  const names = source?.columns?.map((item) => item.name) ?? [];
  return names.length ? { names: [...names], complete: true } : null;
}

function columnsOfModel(name: string, project: Project, ctx: ResolveCtx, stack: Set<string>): ColList {
  const guard = `model:${name.toLowerCase()}`;
  if (stack.has(guard)) return { names: [], complete: true };
  const cached = ctx.lists.get(guard);
  if (cached) return cached;
  const next = new Set(stack);
  next.add(guard);
  const model = project.models.find((item) => item.name.toLowerCase() === name.toLowerCase());
  const fromSql = columnsOfSql(compiledSql(project, ctx.settings, name, ctx.cache), new Map(), project, ctx, next);
  const names = [...fromSql.names];
  for (const column of model?.columns ?? []) addName(names, column.name);
  const list = { names, complete: fromSql.complete };
  ctx.lists.set(guard, list);
  return list;
}

const STAR_NOTE = "select * has no column list, so this field is only a guess.";

function stopHit(relation: string, column: string): Hit {
  return {
    id: "",
    label: relation,
    kind: "model",
    column,
    expression: "",
    via: "here",
    note: `${relation} is written as a table name, not ref() or source(), so the trail stops.`,
  };
}

function usageHits(
  sql: string,
  column: string,
  query: Query,
  scope: Map<string, string>,
  project: Project,
  stack: Set<string>,
  ctx: ResolveCtx,
): Hit[] {
  const aliases = new Set(query.inputs.map((input) => input.alias.toLowerCase()));
  const wanted = clauseUses(sql, aliases).flatMap((use) =>
    use.refs.filter((ref) => same(ref.column, column)).map((ref) => ({ ref, kind: use.kind })),
  );
  if (!wanted.length) return [];
  const hits: Hit[] = [];
  for (const item of wanted) {
    const inputs = inputsFor(item.ref, query, scope, project, ctx);
    for (const input of inputs) {
      const cte = input.sql ?? scope.get(input.relation.toLowerCase()) ?? scope.get(input.alias.toLowerCase());
      if (cte) {
        const key = `${input.alias}.${item.ref.column}`;
        if (stack.has(key)) continue;
        stack.add(key);
        const inner = resolveQuery(cte, item.ref.column, scope, project, stack, ctx);
        if (inner.length) hits.push(...inner.map((hit) => ({ ...hit, via: item.kind })));
        continue;
      }
      const node = nodeFor(input.relation, project, ctx.nodes);
      if (!node) {
        if (input.relation) hits.push(stopHit(input.relation, item.ref.column));
        continue;
      }
      hits.push({ ...node, column: item.ref.column, expression: item.ref.column, via: item.kind });
    }
  }
  return hits;
}

function resolveQuery(body: string, column: string, ctes: Map<string, string>, project: Project, stack: Set<string>, ctx?: ResolveCtx): Hit[] {
  const hits: Hit[] = [];
  for (const part of splitUnions(body)) {
    const nested = splitCtes(part);
    const scope = new Map(ctes);
    for (const [name, sql] of nested.ctes) scope.set(name, sql);
    const query = parseQuery(nested.rest);
    const found = query.outputs.find((output) => same(output.name, column) && !output.star);
    const stars = query.outputs.filter((output) => output.star);
    if (!found && !stars.length) {
      if (ctx) {
        const used = usageHits(nested.rest, column, query, scope, project, stack, ctx);
        if (used.length) {
          hits.push(...used);
          continue;
        }
      }
      const open = query.outputs.length === 0 || query.outputs.some((output) => output.name === "expr");
      if (ctx && open) hits.push(...carriedThrough(query, column, scope, project, stack, ctx));
      continue;
    }
    if (!found) {
      for (const output of stars) {
        const shape = starShape(output.expression);
        if (shape === "opaque" || !ctx) {
          for (const input of query.inputs) {
            const cte = input.sql ?? scope.get(input.relation.toLowerCase()) ?? scope.get(input.alias.toLowerCase());
            if (cte) {
              const key = `${input.alias}.${column}`;
              if (stack.has(key)) continue;
              stack.add(key);
              hits.push(...resolveQuery(cte, column, scope, project, stack, ctx));
              continue;
            }
            const node = nodeFor(input.relation, project, ctx?.nodes);
            if (node) hits.push({ ...node, column, expression: "*", via: "star", note: STAR_NOTE });
            else if (input.relation) hits.push(stopHit(input.relation, column));
          }
          continue;
        }
        const inputs = shape?.alias ? query.inputs.filter((input) => same(input.alias, shape.alias ?? "")) : query.inputs;
        for (const input of inputs) {
          if (shape && shape.except.some((name) => same(name, column))) continue;
          const key = `${input.alias}.${column}`;
          if (stack.has(key)) continue;
          const cte = input.sql ?? scope.get(input.relation.toLowerCase()) ?? scope.get(input.alias.toLowerCase());
          if (cte) {
            const expanded = columnsOfSql(cte, scope, project, ctx, new Set());
            if (expanded.complete && !expanded.names.some((name) => same(name, column))) continue;
            stack.add(key);
            hits.push(...resolveQuery(cte, column, scope, project, stack, ctx));
            continue;
          }
          const list = columnsOfInput(input, scope, project, ctx, new Set());
          const node = nodeFor(input.relation, project, ctx.nodes);
          if (!node) {
            if (input.relation) hits.push(stopHit(input.relation, column));
            continue;
          }
          if (list?.names.some((name) => same(name, column))) {
            hits.push({ ...node, column, expression: column, via: "direct" });
            continue;
          }
          if (list?.complete) continue;
          hits.push({ ...node, column, expression: "*", via: "star", note: STAR_NOTE });
        }
      }
      continue;
    }
    if (!found.refs.length) {
      hits.push({ id: "", label: "", kind: "model", column: found.name, expression: found.expression, via: "here" });
      continue;
    }
    for (const ref of found.refs) {
      const inputs = inputsFor(ref, query, scope, project, ctx);
      if (!inputs.length) continue;
      for (const input of inputs) {
        const cte = scope.get(input.relation.toLowerCase()) ?? (ref.table ? scope.get(ref.table.toLowerCase()) : undefined) ?? input.sql;
        if (cte) {
          const key = `${input.alias}.${ref.column}`;
          if (stack.has(key)) continue;
          stack.add(key);
          const inner = resolveQuery(cte, ref.column, scope, project, stack, ctx);
          const outer = viaOf(found, ref);
          if (inner.length) {
            hits.push(
              ...inner.map((hit) => ({
                ...hit,
                via: stronger(outer, hit.via),
                expression: stronger(hit.via, outer) === hit.via && hit.via !== "direct" && hit.via !== "star" ? hit.expression : found.expression,
              })),
            );
          } else hits.push({ id: "", label: input.alias, kind: "model", column: ref.column, expression: found.expression, via: outer });
          continue;
        }
        const node = nodeFor(input.relation, project, ctx?.nodes);
        if (!node) {
          if (input.relation) hits.push(stopHit(input.relation, ref.column));
          continue;
        }
        hits.push({ ...node, column: ref.column, expression: found.expression, via: viaOf(found, ref) });
      }
    }
  }
  const seen = new Set<string>();
  return hits.filter((hit) => {
    const key = `${hit.id}.${hit.column}.${hit.via}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function listHas(list: ColList | null, column: string): boolean {
  return Boolean(list?.names.some((name) => same(name, column)));
}

function inputsFor(
  ref: ColRef,
  query: Query,
  scope: Map<string, string>,
  project: Project,
  ctx?: ResolveCtx,
): Input[] {
  if (ref.table) return query.inputs.filter((item) => same(item.alias, ref.table ?? ""));
  if (query.inputs.length <= 1 || !ctx) return query.inputs;
  const known = query.inputs.filter((item) => listHas(columnsOfInput(item, scope, project, ctx, new Set()), ref.column));
  if (known.length) return known;
  return query.inputs.filter((item) => {
    const list = columnsOfInput(item, scope, project, ctx, new Set());
    return !list || !list.complete;
  });
}

function carriedThrough(
  query: Query,
  column: string,
  scope: Map<string, string>,
  project: Project,
  stack: Set<string>,
  ctx: ResolveCtx,
): Hit[] {
  const hits: Hit[] = [];
  for (const input of query.inputs) {
    const key = `${input.alias}.${column}`;
    if (stack.has(key)) continue;
    const list = columnsOfInput(input, scope, project, ctx, new Set());
    const has = listHas(list, column);
    if (list?.complete && !has) continue;
    const cte = input.sql ?? scope.get(input.relation.toLowerCase()) ?? scope.get(input.alias.toLowerCase());
    if (cte) {
      stack.add(key);
      const inner = resolveQuery(cte, column, scope, project, stack, ctx);
      if (inner.length) hits.push(...inner);
      continue;
    }
    const node = nodeFor(input.relation, project, ctx.nodes);
    if (!node) continue;
    hits.push({ ...node, column, expression: has ? column : "*", via: has ? "direct" : "star" });
  }
  return hits;
}

function viaOfHits(hits: { via: ColumnVia }[]): ColumnVia {
  if (!hits.length) return "here";
  if (hits.every((hit) => hit.via === hits[0].via)) return hits[0].via;
  if (hits.every((hit) => hit.via === "direct" || hit.via === "star")) return "star";
  if (hits.every((hit) => hit.via === "join" || hit.via === "filter" || hit.via === "group")) return "join";
  return "expression";
}

function compiledSql(project: Project, settings: CompileSettings, model: string, cache: Map<string, string>): string {
  const cached = cache.get(model);
  if (cached != null) return cached;
  const found = project.models.find((item) => item.name === model);
  let sql = found?.sql ?? "";
  if (sql.trim() && !found?.unloaded) {
    try {
      sql = compileModel(model, project, settings).sql || sql;
    } catch {
      sql = found?.sql ?? "";
    }
  }
  cache.set(model, strip(sql));
  return cache.get(model) ?? "";
}

function modelColumns(sql: string, project: Project, ctx: ResolveCtx): string[] {
  return columnsOfSql(sql, new Map(), project, ctx, new Set()).names;
}

function cameFrom(names: string[], column: string): string {
  const unique: string[] = [];
  for (const name of names) {
    if (!name || same(name, column) || unique.some((item) => same(item, name))) continue;
    unique.push(name);
  }
  return unique.join(", ");
}

function labelOf(id: string): string {
  if (id.startsWith("source:")) return id.slice("source:".length);
  if (id.startsWith("package:")) return id.slice("package:".length);
  return id;
}

function recordedLineage(project: Project, model: string, column: string | null): ColumnTrace | null {
  const edges = project.columnEdges ?? [];
  const keyOf = (id: string, name: string) => `${id.toLowerCase()}\0${name.toLowerCase()}`;
  const byNode = new Map<string, ColumnEdge[]>();
  const byParent = new Map<string, ColumnEdge[]>();
  for (const edge of edges) {
    const nodeKey = keyOf(edge.node, edge.column);
    const list = byNode.get(nodeKey);
    if (list) list.push(edge);
    else byNode.set(nodeKey, [edge]);
    if (!edge.parent) continue;
    const parentKey = keyOf(edge.parent, edge.parentColumn);
    const kids = byParent.get(parentKey);
    if (kids) kids.push(edge);
    else byParent.set(parentKey, [edge]);
  }
  const modelKey = model.toLowerCase();
  const columns: string[] = [];
  for (const edge of edges) {
    if (edge.node.toLowerCase() !== modelKey) continue;
    if (!columns.some((name) => same(name, edge.column))) columns.push(edge.column);
  }
  if (column ? !byNode.has(keyOf(model, column)) : columns.length === 0) return null;
  for (const name of project.models.find((item) => item.name === model)?.columns?.map((item) => item.name) ?? []) {
    if (!columns.some((item) => same(item, name))) columns.push(name);
  }
  if (!column) return { columns, paths: [], downstream: [] };

  const parentsOf = (id: string, name: string) => (byNode.get(keyOf(id, name)) ?? []).filter((edge) => edge.parent);
  const walk = (id: string, name: string, guard: Set<string>): ColumnStep[][] => {
    const key = keyOf(id, name);
    if (!id || guard.has(key) || guard.size > 24) return [];
    const parents = parentsOf(id, name).slice(0, 6);
    const via = viaOfHits(parents);
    const from = cameFrom(
      parents.map((edge) => edge.parentColumn),
      name,
    );
    const step: ColumnStep = {
      id,
      label: labelOf(id),
      column: name,
      from,
      expression: "",
      via,
      kind: id.startsWith("source:") ? "source" : "model",
    };
    if (!parents.length) return [[step]];
    const next = new Set(guard);
    next.add(key);
    let paths = parents.flatMap((edge) =>
      walk(edge.parent, edge.parentColumn, next).map((path) => [...path, { ...step, via: parents.length > 1 ? via : edge.via }]),
    );
    if (paths.length > 8) paths = paths.slice(0, 8);
    return paths.length ? paths : [[step]];
  };

  const downstream: ColumnStep[] = [];
  const seen = new Set<string>();
  const down = (id: string, name: string, depth: number) => {
    if (depth > 4 || downstream.length >= 30) return;
    for (const edge of byParent.get(keyOf(id, name)) ?? []) {
      const key = keyOf(edge.node, edge.column);
      if (seen.has(key)) continue;
      seen.add(key);
      downstream.push({
        id: edge.node,
        label: labelOf(edge.node),
        column: edge.column,
        from: cameFrom([edge.parentColumn], edge.column),
        expression: "",
        via: edge.via,
        kind: "model",
      });
      down(edge.node, edge.column, depth + 1);
    }
  };
  down(model, column, 0);
  return { columns, paths: walk(model, column, new Set()), downstream };
}

function ownDescription(project: Project, id: string, column: string): string {
  if (!id || !column) return "";
  const columns = id.startsWith("source:")
    ? project.sources.find((item) => `source:${item.source}.${item.table}` === id)?.columns
    : project.models.find((item) => item.name === id)?.columns;
  return columns?.find((item) => same(item.name, column))?.description?.trim() ?? "";
}

function inheritDescriptions(project: Project, paths: ColumnStep[][]) {
  for (const path of paths) {
    let carried = "";
    for (const step of path) {
      const own = ownDescription(project, step.id, step.column);
      if (step.via === "expression" || step.via === "join" || step.via === "filter" || step.via === "group") {
        step.description = own;
        carried = "";
        continue;
      }
      step.description = own || carried;
      if (step.description) carried = step.description;
    }
  }
}

function outputFields(sql: string): { column: string; from: string }[] {
  const plain = sql.replace(/\{%-?[\s\S]*?-?%\}/g, " ").replace(/\{\{-?[\s\S]*?-?\}\}/g, "x");
  try {
    return parseQuery(splitCtes(plain).rest).outputs
      .filter((output) => output.name && output.name !== "expr" && output.name !== "*" && !output.star)
      .map((output) => ({
        column: output.name,
        from: output.refs.length === 1 && !same(output.refs[0].column, output.name) ? output.refs[0].column : "",
      }));
  } catch {
    return [];
  }
}

export function searchFields(project: Project, query: string): FieldMatch[] {
  const wanted = query.trim().toLowerCase();
  if (wanted.length < 2) return [];
  const hits: FieldMatch[] = [];
  const seen = new Set<string>();
  const add = (model: string, column: string, from: string, description: string) => {
    if (!model || model.startsWith("source:") || model.startsWith("package:")) return;
    if (!column.toLowerCase().includes(wanted) && !from.toLowerCase().includes(wanted)) return;
    const key = `${model.toLowerCase()}\0${column.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ model, column, from, description });
  };
  for (const edge of project.columnEdges ?? []) {
    add(edge.node, edge.column, edge.parentColumn && !same(edge.parentColumn, edge.column) ? edge.parentColumn : "", ownDescription(project, edge.node, edge.column));
  }
  for (const model of project.models) {
    for (const column of model.columns ?? []) add(model.name, column.name, "", column.description);
    if (project.columnEdges?.length) continue;
    for (const field of outputFields(model.sql)) {
      const described = model.columns?.find((item) => same(item.name, field.column))?.description ?? "";
      add(model.name, field.column, field.from, described);
    }
  }
  return hits.slice(0, 40);
}

function addUsageDownstream(project: Project, settings: CompileSettings, model: string, column: string, trace: ColumnTrace) {
  const have = new Set(trace.downstream.map((step) => `${step.id.toLowerCase()}\0${step.column.toLowerCase()}`));
  const cache = new Map<string, string>();
  const ctx: ResolveCtx = { settings, cache, lists: new Map(), nodes: relationIndex(project, settings) };
  let compiled = 0;
  const refRe = new RegExp(`ref\\s*\\([\\s\\S]{0,120}?['"]${model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}['"]`, "i");
  for (const item of project.models) {
    if (compiled >= 12 || trace.downstream.length >= 30) break;
    if (item.name === model || !refRe.test(item.sql) || !item.sql.toLowerCase().includes(column.toLowerCase())) continue;
    if (have.has(`${item.name.toLowerCase()}\0${column.toLowerCase()}`)) continue;
    compiled += 1;
    const hits = resolveQuery(compiledSql(project, settings, item.name, cache), column, new Map(), project, new Set(), ctx);
    const via = hits.find((hit) => hit.id === model && same(hit.column, column))?.via;
    if (via !== "join" && via !== "filter" && via !== "group") continue;
    trace.downstream.push({
      id: item.name,
      label: item.name,
      column,
      from: "",
      expression: "",
      via,
      kind: "model",
    });
  }
}

export function columnLineage(project: Project, settings: CompileSettings, model: string, column: string | null): ColumnTrace {
  if (project.columnEdges?.length) {
    const recorded = recordedLineage(project, model, column);
    if (recorded && column) {
      const needsFormula = recorded.paths.some((path) => path.some((step) => step.id === model && step.via === "expression" && !step.expression));
      if (needsFormula) {
        try {
          const cache = new Map<string, string>();
          const ctx: ResolveCtx = { settings, cache, lists: new Map(), nodes: relationIndex(project, settings) };
          const hits = resolveQuery(compiledSql(project, settings, model, cache), column, new Map(), project, new Set(), ctx);
          const expression = hits.find((hit) => hit.expression)?.expression ?? "";
          if (expression) {
            for (const path of recorded.paths) {
              const step = path.at(-1);
              if (step?.id === model && !step.expression) step.expression = expression;
            }
          }
        } catch {
          /* The recorded path still stands without a formula. */
        }
      }
    }
    if (recorded) {
      if (column) addUsageDownstream(project, settings, model, column, recorded);
      inheritDescriptions(project, recorded.paths);
      return recorded;
    }
  }
  const cache = new Map<string, string>();
  const ctx: ResolveCtx = { settings, cache, lists: new Map(), nodes: relationIndex(project, settings) };
  const sql = compiledSql(project, settings, model, cache);
  const declared = project.models.find((item) => item.name === model)?.columns?.map((item) => item.name) ?? [];
  const columns = [...modelColumns(sql, project, ctx)];
  for (const name of declared) {
    if (!columns.some((item) => same(item, name))) columns.push(name);
  }
  if (!column) return { columns, paths: [], downstream: [] };

  const walk = (id: string, name: string, guard: Set<string>): ColumnStep[][] => {
    const key = `${id}.${name.toLowerCase()}`;
    if (!id || guard.has(key) || guard.size > 12) return [];
    const nextGuard = new Set(guard);
    nextGuard.add(key);
    if (id.startsWith("source:") || id.startsWith("package:")) {
      return [[{ id, label: labelOf(id), column: name, from: "", expression: name, via: "here", kind: id.startsWith("source:") ? "source" : "package", description: ownDescription(project, id, name) }]];
    }
    const sql = compiledSql(project, settings, id, cache);
    if (/\bdef\s+model\s*\(/.test(sql) && !/\bselect\b/i.test(sql)) {
      return [[{ id, label: labelOf(id), column: name, from: "", expression: "", via: "here", kind: "model", note: "This is a Python model, so the field trail stops." }]];
    }
    const found = resolveQuery(sql, name, new Map(), project, new Set(), ctx);
    const hits = found.filter((hit) => hit.id);
    const stop = found.find((hit) => !hit.id && hit.note);
    const via = viaOfHits(hits);
    const expression = hits[0]?.expression ?? "";
    const step: ColumnStep = {
      id,
      label: labelOf(id),
      column: name,
      from: cameFrom(hits.map((hit) => hit.column), name),
      expression,
      via,
      kind: "model",
      note: hits.find((hit) => hit.note)?.note,
    };
    if (!hits.length) {
      if (!stop?.note) return [[step]];
      return [[
        { id: "", label: stop.label || "Unknown", column: stop.column, from: "", expression: "", via: "here", kind: "model", note: stop.note },
        step,
      ]];
    }
    const paths = hits.flatMap((hit) => walk(hit.id, hit.column, nextGuard).map((path) => [...path, step]));
    return paths.length ? paths : [[step]];
  };
  const paths = walk(model, column, new Set());
  const downstream: ColumnStep[] = [];
  const seenDown = new Set<string>();
  const children = new Map<string, string[]>();
  for (const item of project.models) {
    const text = item.sql;
    for (const match of text.matchAll(/\bref\s*\(([\s\S]{0,240}?)\)/gi)) {
      const quoted = [...match[1].matchAll(/['"]([\w]+)['"]/g)].map((part) => part[1]);
      if (!quoted.length) continue;
      const name = quoted.length >= 2 ? quoted[1] : quoted[0];
      const owner = quoted.length >= 2 ? quoted[0] : name;
      if (quoted.length >= 2 && owner !== project.name) continue;
      const list = children.get(name) ?? [];
      if (!list.includes(item.name)) list.push(item.name);
      children.set(name, list);
    }
  }
  const down = (id: string, name: string, depth: number) => {
    if (depth > 4) return;
    for (const child of children.get(id) ?? []) {
      const body = compiledSql(project, settings, child, cache);
      const outputs = modelColumns(body, project, ctx);
      if (!outputs.some((output) => same(output, name))) outputs.push(name);
      for (const output of outputs) {
        const origins = resolveQuery(body, output, new Map(), project, new Set(), ctx);
        if (!origins.some((origin) => origin.id === id && same(origin.column, name))) continue;
        const key = `${child}.${output}`;
        if (seenDown.has(key)) continue;
        seenDown.add(key);
        const via = origins.find((origin) => origin.id === id && same(origin.column, name))?.via ?? "expression";
        const own = ownDescription(project, child, output);
        const inherited = via === "direct" || via === "rename" || via === "star" ? ownDescription(project, id, name) : "";
        downstream.push({
          id: child,
          label: child,
          column: output,
          from: cameFrom([name], output),
          expression: origins.find((origin) => origin.id === id)?.expression ?? output,
          via,
          kind: "model",
          note: origins.find((origin) => origin.note)?.note,
          description: own || inherited,
        });
        if (via !== "join" && via !== "filter" && via !== "group") down(child, output, depth + 1);
      }
    }
  };
  down(model, column, 0);
  inheritDescriptions(project, paths);
  return { columns, paths, downstream };
}
