import { compileModel, type CompileSettings, type Project } from "./compile.ts";

export type ColumnVia = "direct" | "rename" | "expression" | "star" | "here";

export type ColumnStep = {
  id: string;
  label: string;
  column: string;
  expression: string;
  via: ColumnVia;
  kind: "model" | "source" | "package";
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
type Output = { name: string; expression: string; refs: ColRef[]; star: boolean };
type Input = { alias: string; relation: string; cte: boolean };
type Query = { outputs: Output[]; inputs: Input[] };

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
  const star = expression === "*" || /^[A-Za-z_][\w$]*\s*\.\s*\*$/.test(expression);
  return { name, expression, refs: [], star };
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
        if (alias.alias) inputs.push({ alias: alias.alias, relation: alias.alias, cte: true });
        i = Math.max(i, alias.i - 1);
        continue;
      }
      const dotted = readDotted(sql, at);
      if (!dotted) continue;
      const relation = dotted.parts[dotted.parts.length - 1] ?? "";
      const alias = readAlias(sql, dotted.i, relation);
      inputs.push({ alias: alias.alias || relation, relation, cte: false });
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

function nodeFor(relation: string, project: Project): { id: string; label: string; kind: ColumnStep["kind"] } | null {
  const key = relation.replace(/[`"]/g, "").toLowerCase();
  const model = project.models.find((item) => item.name.toLowerCase() === key);
  if (model) return { id: model.name, label: model.name, kind: "model" };
  const source = project.sources.find((item) => (item.identifier || item.table).toLowerCase() === key || item.table.toLowerCase() === key);
  if (source) return { id: `source:${source.source}.${source.table}`, label: `${source.source}.${source.table}`, kind: "source" };
  return null;
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function stronger(a: ColumnVia, b: ColumnVia): ColumnVia {
  const rank: Record<ColumnVia, number> = { here: 0, star: 1, direct: 2, rename: 3, expression: 4 };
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

type Hit = { id: string; label: string; kind: ColumnStep["kind"]; column: string; expression: string; via: ColumnVia };

function resolveQuery(body: string, column: string, ctes: Map<string, string>, project: Project, stack: Set<string>): Hit[] {
  const hits: Hit[] = [];
  for (const part of splitUnions(body)) {
    const nested = splitCtes(part);
    const scope = new Map(ctes);
    for (const [name, sql] of nested.ctes) scope.set(name, sql);
    const query = parseQuery(nested.rest);
    const found = query.outputs.find((output) => same(output.name, column) && !output.star);
    const stars = query.outputs.filter((output) => output.star);
    if (!found && !stars.length) continue;
    if (!found) {
      for (const input of query.inputs) {
        const cte = scope.get(input.relation.toLowerCase()) ?? scope.get(input.alias.toLowerCase());
        if (cte) {
          const key = `${input.alias}.${column}`;
          if (stack.has(key)) continue;
          stack.add(key);
          hits.push(...resolveQuery(cte, column, scope, project, stack));
          continue;
        }
        const node = nodeFor(input.relation, project);
        if (node) hits.push({ ...node, column, expression: "*", via: "star" });
      }
      continue;
    }
    if (!found.refs.length) {
      hits.push({ id: "", label: "", kind: "model", column: found.name, expression: found.expression, via: "here" });
      continue;
    }
    for (const ref of found.refs) {
      const input = ref.table
        ? query.inputs.find((item) => same(item.alias, ref.table ?? ""))
        : query.inputs.length === 1
          ? query.inputs[0]
          : undefined;
      if (!input) continue;
      const cte = scope.get(input.relation.toLowerCase()) ?? (ref.table ? scope.get(ref.table.toLowerCase()) : undefined);
      if (cte) {
        const key = `${input.alias}.${ref.column}`;
        if (stack.has(key)) continue;
        stack.add(key);
        const inner = resolveQuery(cte, ref.column, scope, project, stack);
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
      const node = nodeFor(input.relation, project);
      if (!node) continue;
      hits.push({ ...node, column: ref.column, expression: found.expression, via: viaOf(found, ref) });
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

function modelColumns(sql: string): string[] {
  const { rest } = splitCtes(sql);
  const names: string[] = [];
  for (const part of splitUnions(rest)) {
    for (const output of parseQuery(splitCtes(part).rest).outputs) {
      if (!output.star && output.name !== "expr" && !names.some((name) => same(name, output.name))) names.push(output.name);
    }
  }
  return names;
}

function labelOf(id: string): string {
  if (id.startsWith("source:")) return id.slice("source:".length);
  if (id.startsWith("package:")) return id.slice("package:".length);
  return id;
}

export function columnLineage(project: Project, settings: CompileSettings, model: string, column: string | null): ColumnTrace {
  const cache = new Map<string, string>();
  const sql = compiledSql(project, settings, model, cache);
  const declared = project.models.find((item) => item.name === model)?.columns?.map((item) => item.name) ?? [];
  const columns = [...modelColumns(sql)];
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
      return [[{ id, label: labelOf(id), column: name, expression: name, via: "here", kind: id.startsWith("source:") ? "source" : "package" }]];
    }
    const hits = resolveQuery(compiledSql(project, settings, id, cache), name, new Map(), project, new Set()).filter((hit) => hit.id);
    const via = !hits.length ? "here" : hits.length > 1 ? "expression" : hits[0].via;
    const expression = hits[0]?.expression ?? "";
    const step: ColumnStep = { id, label: labelOf(id), column: name, expression, via, kind: "model" };
    if (!hits.length) return [[step]];
    const paths = hits.flatMap((hit) => walk(hit.id, hit.column, nextGuard).map((path) => [...path, step]));
    return paths.length ? paths : [[step]];
  };
  const paths = walk(model, column, new Set());
  const downstream: ColumnStep[] = [];
  const seenDown = new Set<string>();
  const children = new Map<string, string[]>();
  for (const item of project.models) {
    const text = item.sql;
    for (const match of text.matchAll(/\bref\s*\(\s*['"]([\w]+)['"]\s*(?:,\s*['"]([\w]+)['"])?\s*\)/gi)) {
      const name = match[2] || match[1];
      const owner = match[2] ? match[1] : name;
      if (match[2] && owner !== project.name) continue;
      const list = children.get(name) ?? [];
      if (!list.includes(item.name)) list.push(item.name);
      children.set(name, list);
    }
  }
  const down = (id: string, name: string, depth: number) => {
    if (depth > 4) return;
    for (const child of children.get(id) ?? []) {
      const body = compiledSql(project, settings, child, cache);
      const outputs = modelColumns(body);
      for (const output of outputs) {
        const origins = resolveQuery(body, output, new Map(), project, new Set());
        if (!origins.some((origin) => origin.id === id && same(origin.column, name))) continue;
        const key = `${child}.${output}`;
        if (seenDown.has(key)) continue;
        seenDown.add(key);
        const via = origins.find((origin) => origin.id === id && same(origin.column, name))?.via ?? "expression";
        downstream.push({
          id: child,
          label: child,
          column: output,
          expression: origins.find((origin) => origin.id === id)?.expression ?? output,
          via,
          kind: "model",
        });
        down(child, output, depth + 1);
      }
    }
  };
  down(model, column, 0);
  return { columns, paths, downstream };
}
