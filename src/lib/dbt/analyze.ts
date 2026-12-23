import {
  inferLayer,
  LAYER_LABEL,
  scanDependencies,
  type CompileResult,
  type Project,
} from "./compile.ts";
import { lineageIntro, lineagePath, type PathNode } from "./lineage.ts";

export type ColumnDoc = {
  name: string;
  expression: string;
  notes: string[];
  description?: string;
};

export type JoinDoc = {
  type: string;
  target: string;
  predicate: string;
  where: string;
};

export type BlockDoc = {
  name: string;
  columns: ColumnDoc[];
  joins: JoinDoc[];
  filters: string[];
  groupBy: string[];
  windows: string[];
  aggregates: string[];
};

export type ModelDoc = {
  name: string;
  description: string;
  layer: string;
  materialized: string;
  uniqueKey: string | null;
  tags: string[];
  relation: string;
  grain: string;
  narrative: string;
  blocks: BlockDoc[];
  ctes: string[];
  upstream: { id: string; label: string; kind: "model" | "source" | "package"; detail?: string }[];
  downstream: string[];
  incremental: string | null;
  checks: string[];
  warnings: string[];
  hasUnion: boolean;
  yamlColumns: { name: string; description: string }[];
  path: PathNode[];
  jinja: { title: string; code: string; note: string }[];
  steps: { title: string; detail: string }[];
};

const SQL_KEYWORDS = new Set(
  `select from where group order having limit qualify window union join on using left right full inner cross outer as and or not null case when then else end distinct with`.split(
    " ",
  ),
);

function stripComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function kwAt(sql: string, i: number, word: string): boolean {
  if (sql.slice(i, i + word.length).toLowerCase() !== word.toLowerCase()) return false;
  const prev = sql[i - 1];
  const next = sql[i + word.length];
  const bound = (ch?: string) => !ch || !/[A-Za-z0-9_]/.test(ch);
  return bound(prev) && bound(next);
}

type Clause = "where" | "group" | "order" | "having" | "qualify" | "limit" | "union" | "window";

function clauseAt(sql: string, i: number): Clause | null {
  if (kwAt(sql, i, "where")) return "where";
  if (kwAt(sql, i, "group")) return "group";
  if (kwAt(sql, i, "order")) return "order";
  if (kwAt(sql, i, "having")) return "having";
  if (kwAt(sql, i, "qualify")) return "qualify";
  if (kwAt(sql, i, "limit")) return "limit";
  if (kwAt(sql, i, "union")) return "union";
  if (kwAt(sql, i, "window")) return "window";
  return null;
}

function readIdent(sql: string, i: number): { ident: string; i: number } | null {
  const m = /^[A-Za-z_][\w$]*/.exec(sql.slice(i));
  if (!m) return null;
  return { ident: m[0], i: i + m[0].length };
}

function splitTop(sql: string, separator: "," | "select-item"): string[] {
  const parts: string[] = [];
  let start = 0;
  let paren = 0;
  let cases = 0;
  let quote: "'" | '"' | "`" | null = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote) {
      if (c === quote) {
        if (sql[i + 1] === quote) {
          i++;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") paren++;
    else if (c === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && kwAt(sql, i, "case")) cases++;
    else if (paren === 0 && cases > 0 && kwAt(sql, i, "end")) cases--;
    else if (paren === 0 && cases === 0 && c === ",") {
      parts.push(sql.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail) parts.push(tail);
  return parts.filter(Boolean);
}

function columnFromExpr(expr: string): ColumnDoc {
  const trimmed = expr.trim().replace(/\s+/g, " ");
  const asMatch = /^(.*)\s+as\s+([A-Za-z_][\w$]*)\s*$/i.exec(trimmed);
  let name = "";
  let expression = trimmed;
  if (asMatch) {
    expression = asMatch[1].trim();
    name = asMatch[2];
  } else {
    const trail = /^(.*\S)\s+([A-Za-z_][\w$]*)$/.exec(trimmed);
    if (trail && !SQL_KEYWORDS.has(trail[2].toLowerCase()) && !trail[1].endsWith(".")) {
      expression = trail[1].trim();
      name = trail[2];
    } else {
      const simple = /^(?:[`"\w]+\.)*[`"]?([A-Za-z_][\w$]*)[`"]?$/.exec(trimmed);
      name = simple?.[1] ?? (trimmed === "*" ? "*" : "expr");
    }
  }
  const notes: string[] = [];
  if (/\b(sum|count|avg|min|max|median|stddev|any_value)\s*\(/i.test(expression)) notes.push("aggregate");
  if (/\bover\s*\(/i.test(expression)) notes.push("window");
  if (/\bcase\b/i.test(expression)) notes.push("conditional");
  if (/\bcast\s*\(|::/i.test(expression)) notes.push("cast");
  if (/\b(coalesce|nullif|nvl|ifnull)\s*\(/i.test(expression)) notes.push("null handling");
  if (/\bmd5\s*\(|surrogate/i.test(expression)) notes.push("surrogate key");
  if (name === "*") notes.push("passthrough");
  const cleaned = notes.includes("surrogate key") ? notes.filter((note) => note !== "cast") : notes;
  return { name, expression, notes: cleaned };
}

function extractSelect(sql: string): { list: string; rest: string } | null {
  let paren = 0;
  let quote: "'" | '"' | "`" | null = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote) {
      if (c === quote) {
        if (sql[i + 1] === quote) {
          i++;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") paren++;
    else if (c === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && kwAt(sql, i, "select")) {
      let j = i + "select".length;
      if (kwAt(sql, j, "distinct")) j += "distinct".length;
      const fromAt = findFrom(sql, j);
      if (fromAt < 0) return { list: sql.slice(j).trim(), rest: "" };
      return { list: sql.slice(j, fromAt).trim(), rest: sql.slice(fromAt) };
    }
  }
  return null;
}

function findFrom(sql: string, start: number): number {
  let paren = 0;
  let cases = 0;
  let quote: "'" | '"' | "`" | null = null;
  for (let i = start; i < sql.length; i++) {
    const c = sql[i];
    if (quote) {
      if (c === quote) {
        if (sql[i + 1] === quote) {
          i++;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") paren++;
    else if (c === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && kwAt(sql, i, "case")) cases++;
    else if (paren === 0 && cases > 0 && kwAt(sql, i, "end")) cases--;
    else if (paren === 0 && cases === 0 && kwAt(sql, i, "from")) return i;
  }
  return -1;
}

function readTarget(sql: string, i: number): { target: string; i: number } {
  let paren = 0;
  let quote: "'" | '"' | "`" | null = null;
  const start = i;
  while (i < sql.length) {
    const c = sql[i];
    if (quote) {
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      i++;
      continue;
    }
    if (c === "(") paren++;
    else if (c === ")") {
      if (paren === 0) break;
      paren--;
    } else if (paren === 0) {
      if (kwAt(sql, i, "on") || kwAt(sql, i, "using")) break;
      const clause = clauseAt(sql, i);
      if (clause) break;
      if (kwAt(sql, i, "join") || kwAt(sql, i, "left") || kwAt(sql, i, "right") || kwAt(sql, i, "full") || kwAt(sql, i, "inner") || kwAt(sql, i, "cross")) {
        break;
      }
    }
    i++;
  }
  return { target: sql.slice(start, i).trim().replace(/\s+/g, " "), i };
}

function readUntilClause(sql: string, i: number): { text: string; i: number } {
  let paren = 0;
  let quote: "'" | '"' | "`" | null = null;
  const start = i;
  while (i < sql.length) {
    const c = sql[i];
    if (quote) {
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      i++;
      continue;
    }
    if (c === "(") paren++;
    else if (c === ")") {
      if (paren === 0) break;
      paren--;
    } else if (paren === 0) {
      if (clauseAt(sql, i)) break;
      if (
        kwAt(sql, i, "join") ||
        kwAt(sql, i, "left") ||
        kwAt(sql, i, "right") ||
        kwAt(sql, i, "full") ||
        kwAt(sql, i, "inner") ||
        kwAt(sql, i, "cross")
      ) {
        break;
      }
    }
    i++;
  }
  return { text: sql.slice(start, i).trim().replace(/\s+/g, " "), i };
}

function joinTypeBefore(sql: string, joinAt: number): string {
  const before = sql.slice(Math.max(0, joinAt - 24), joinAt).toLowerCase();
  const m = /(cross|full|left|right|inner)\s+(?:outer\s+)?$/.exec(before);
  if (m) return m[1] === "full" ? "full outer" : m[1];
  return "inner";
}

function analyzeBlock(name: string, sql: string): BlockDoc {
  const select = extractSelect(sql);
  const columns = select ? splitTop(select.list, "select-item").map(columnFromExpr) : [];
  const joins: JoinDoc[] = [];
  const filters: string[] = [];
  const groupBy: string[] = [];
  let paren = 0;
  let quote: "'" | '"' | "`" | null = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") paren++;
    else if (c === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && kwAt(sql, i, "join")) {
      const type = joinTypeBefore(sql, i);
      let j = i + "join".length;
      while (/\s/.test(sql[j] ?? "")) j++;
      const target = readTarget(sql, j);
      let predicate = "";
      let k = target.i;
      while (/\s/.test(sql[k] ?? "")) k++;
      if (kwAt(sql, k, "on")) {
        const pred = readUntilClause(sql, k + 2);
        predicate = pred.text.replace(/^on\s+/i, "");
        k = pred.i;
      } else if (kwAt(sql, k, "using")) {
        const pred = readUntilClause(sql, k);
        predicate = pred.text;
        k = pred.i;
      }
      joins.push({ type, target: target.target || "(subquery)", predicate, where: name });
      i = Math.max(i + 1, k - 1);
    } else if (paren === 0 && kwAt(sql, i, "where")) {
      const pred = readUntilClause(sql, i + "where".length);
      if (pred.text) filters.push(pred.text);
      i = Math.max(i + 1, pred.i - 1);
    } else if (paren === 0 && kwAt(sql, i, "group")) {
      let j = i + "group".length;
      while (/\s/.test(sql[j] ?? "")) j++;
      if (kwAt(sql, j, "by")) {
        const pred = readUntilClause(sql, j + 2);
        groupBy.push(...splitTop(pred.text, "select-item"));
        i = Math.max(i + 1, pred.i - 1);
      }
    }
  }
  const aggregates = [...sql.matchAll(/\b(sum|count|avg|min|max|median|stddev)\s*\(/gi)].map((m) => m[1].toLowerCase());
  const windows = [...sql.matchAll(/\bover\s*\(([^)]*)\)/gi)].map((m) => m[1].trim().replace(/\s+/g, " "));
  return {
    name,
    columns,
    joins,
    filters,
    groupBy,
    windows: [...new Set(windows)],
    aggregates: [...new Set(aggregates)],
  };
}

function splitCtes(sql: string): { ctes: { name: string; sql: string }[]; finalSql: string } {
  const cleaned = stripComments(sql).trim();
  let i = 0;
  while (/\s/.test(cleaned[i] ?? "")) i++;
  if (!kwAt(cleaned, i, "with")) return { ctes: [], finalSql: cleaned };
  i += 4;
  const ctes: { name: string; sql: string }[] = [];
  while (i < cleaned.length) {
    while (/\s/.test(cleaned[i] ?? "") || cleaned[i] === ",") i++;
    if (kwAt(cleaned, i, "select") || kwAt(cleaned, i, "recursive")) {
      if (kwAt(cleaned, i, "recursive")) i += "recursive".length;
      else break;
    }
    const ident = readIdent(cleaned, i);
    if (!ident) break;
    i = ident.i;
    while (/\s/.test(cleaned[i] ?? "")) i++;
    if (!kwAt(cleaned, i, "as")) break;
    i += 2;
    while (/\s/.test(cleaned[i] ?? "")) i++;
    if (cleaned[i] !== "(") break;
    let depth = 0;
    let quote: "'" | '"' | "`" | null = null;
    const start = i + 1;
    for (; i < cleaned.length; i++) {
      const c = cleaned[i];
      if (quote) {
        if (c === quote) quote = null;
        continue;
      }
      if (c === "'" || c === '"' || c === "`") {
        quote = c;
        continue;
      }
      if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth === 0) {
          ctes.push({ name: ident.ident, sql: cleaned.slice(start, i).trim() });
          i++;
          break;
        }
      }
    }
    let k = i;
    while (/\s/.test(cleaned[k] ?? "")) k++;
    if (cleaned[k] === ",") {
      i = k;
      continue;
    }
    break;
  }
  return { ctes, finalSql: cleaned.slice(i).trim() };
}

function materialPhrase(materialized: string): string {
  if (materialized === "incremental") return "an incremental model";
  if (materialized === "view") return "a view";
  if (materialized === "table") return "a table";
  if (materialized === "ephemeral") return "an ephemeral model";
  if (/^[aeiou]/.test(materialized)) return `an ${materialized} model`;
  return `a ${materialized} model`;
}

function listPhrase(items: string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

function shorten(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function jinjaTokens(sql: string): { kind: "expr" | "stmt"; text: string }[] {
  const out: { kind: "expr" | "stmt"; text: string }[] = [];
  let i = 0;
  while (i < sql.length) {
    if (sql.startsWith("{#", i)) {
      const end = sql.indexOf("#}", i + 2);
      i = end < 0 ? sql.length : end + 2;
      continue;
    }
    const expr = sql.startsWith("{{", i);
    const stmt = sql.startsWith("{%", i);
    if (!expr && !stmt) {
      i++;
      continue;
    }
    const close = expr ? "}}" : "%}";
    const end = sql.indexOf(close, i + 2);
    const raw = (end < 0 ? sql.slice(i + 2) : sql.slice(i + 2, end)).replace(/^-/, "").replace(/-$/, "").trim();
    out.push({ kind: expr ? "expr" : "stmt", text: raw });
    i = end < 0 ? sql.length : end + close.length;
  }
  return out;
}

function jinjaWord(text: string): string {
  return (text.split(/\s+/)[0] ?? "").toLowerCase();
}

function sourceNote(source: Project["sources"][number]): string {
  const physical = source.identifier && source.identifier !== source.table ? ` Physical table ${source.identifier}.` : "";
  const where = `Reads ${source.database}.${source.schema}.${source.identifier || source.table}.${physical}`;
  const parts = [where];
  if (source.description) parts.push(source.description);
  if (source.loadedAt) parts.push(`Loaded at ${source.loadedAt}.`);
  if (source.freshness) parts.push(`${source.freshness.charAt(0).toUpperCase()}${source.freshness.slice(1)}.`);
  const described = (source.columns ?? []).filter((column) => column.description.trim());
  if (described.length) {
    const shown = described
      .slice(0, 4)
      .map((column) => `${column.name}: ${column.description}`)
      .join(" ");
    parts.push(described.length > 4 ? `${shown} ${described.length - 4} more columns.` : shown);
  }
  return parts.join(" ");
}

function jinjaNotes(sql: string, project: Project): { title: string; code: string; note: string }[] {
  const notes: { title: string; code: string; note: string }[] = [];
  for (const tok of jinjaTokens(sql)) {
    if (notes.length >= 24) {
      notes.push({ title: "more", code: "", note: "Further Jinja tags were left off this list." });
      break;
    }
    if (tok.kind === "stmt") {
      const word = jinjaWord(tok.text);
      if (word === "elif" || word === "else" || word === "endif" || word === "endfor" || word === "endset" || word === "endraw") {
        continue;
      }
      if (word === "if") {
        const cond = tok.text.replace(/^if\s+/i, "").trim();
        const code = `{% if ${shorten(cond, 120)} %}`;
        const note = /is_incremental\s*\(/i.test(cond)
          ? "Compiled only while the Incremental switch is on. With the switch off, this branch is omitted."
          : /target\b/i.test(cond)
            ? `Compiled only when this condition matches the Target field: ${shorten(cond, 120)}.`
            : `Compiled when ${shorten(cond, 120)} is true. An else branch is used when it is false; otherwise the block is omitted.`;
        notes.push({ title: "if", code, note });
        continue;
      }
      if (word === "for") {
        notes.push({
          title: "for",
          code: `{% ${shorten(tok.text.replace(/\s+/g, " "), 140)} %}`,
          note: "Repeats the block once per item. loop.last is true on the final item, which is how trailing commas get dropped.",
        });
        continue;
      }
      if (word === "set") {
        const name = (tok.text.split(/\s+/)[1] ?? "a name").replace(/=.*/, "").trim();
        notes.push({
          title: "set",
          code: `{% ${shorten(tok.text.replace(/\s+/g, " "), 140)} %}`,
          note: `Stores ${name} for later tags in this model.`,
        });
        continue;
      }
      notes.push({
        title: word || "statement",
        code: `{% ${shorten(tok.text, 120)} %}`,
        note: "Jinja statement. Strand runs the subset it knows and warns on the rest.",
      });
      continue;
    }
    const compact = tok.text.replace(/\s+/g, " ");
    const code = `{{ ${shorten(compact, 140)} }}`;
    if (/^config\s*\(/i.test(compact)) {
      notes.push({
        title: "config",
        code,
        note: "Sets materialization, unique key, tags, schema, alias, and incremental strategy. The tag itself is removed from the SQL.",
      });
      continue;
    }
    const ref = /^ref\s*\(\s*['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?\s*\)/i.exec(compact);
    if (ref) {
      const note = ref[2]
        ? ref[1] === project.name
          ? `Same project, so this resolves like ref('${ref[2]}').`
          : `Another dbt project. Strand renders ${ref[1]}.${ref[2]} and does not load that model.`
        : `Becomes the compiled relation for ${ref[1]}.`;
      notes.push({ title: "ref", code, note });
      continue;
    }
    const source = /^source\s*\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/i.exec(compact);
    if (source) {
      const found = project.sources.find((item) => item.source === source[1] && item.table === source[2]);
      notes.push({
        title: "source",
        code,
        note: found ? sourceNote(found) : `Becomes the database and schema declared for ${source[1]}.${source[2]}.`,
      });
      continue;
    }
    const variable = /^var\s*\(\s*['"]([^'"]+)['"](?:\s*,\s*([^)]*))?\)/i.exec(compact);
    if (variable) {
      const found = project.vars.find((row) => row.key.trim() === variable[1]);
      const fallback = variable[2]?.trim();
      notes.push({
        title: "var",
        code,
        note: found
          ? `Replaced with ${found.value}.`
          : `Not set on this project${fallback ? `, so the default ${shorten(fallback, 80)} is used` : ""}.`,
      });
      continue;
    }
    if (/^this\b/i.test(compact)) {
      notes.push({ title: "this", code, note: "The model's own relation, usually read by an incremental filter." });
      continue;
    }
    if (/^is_incremental\s*\(/i.test(compact)) {
      notes.push({
        title: "is_incremental",
        code,
        note: "True only while the Incremental switch is on.",
      });
      continue;
    }
    if (/^target\b/i.test(compact)) {
      notes.push({ title: "target", code, note: "Reads the Target field, including target.name." });
      continue;
    }
    if (/generate_surrogate_key|surrogate_key/i.test(compact)) {
      notes.push({
        title: "surrogate key",
        code,
        note: "Compiles to an md5 of the listed columns, joined with a hyphen. The hash function follows the dialect.",
      });
      continue;
    }
    notes.push({
      title: "expression",
      code,
      note: "Jinja expression. Strand evaluates the calls it knows.",
    });
  }
  return notes;
}

function columnPhrase(columns: ColumnDoc[]): string {
  if (!columns.length) return "";
  if (columns.length === 1 && columns[0].name === "*") return "Selects every column from its input.";
  const names = columns.map((column) => column.name).filter((name) => name && name !== "expr");
  if (!names.length) return `Projects ${columns.length} expressions.`;
  const shown = names.slice(0, 6);
  const extra = names.length - shown.length;
  return `Projects ${shown.join(", ")}${extra ? `, and ${extra} more` : ""}.`;
}

function transformationSteps(blocks: BlockDoc[], hasUnion: boolean): { title: string; detail: string }[] {
  const steps = blocks.map((block) => {
    const parts: string[] = [];
    const projection = columnPhrase(block.columns);
    if (projection) parts.push(projection);
    for (const join of block.joins) {
      parts.push(`${join.type} join to ${join.target}${join.predicate ? ` on ${shorten(join.predicate, 160)}` : ""}.`);
    }
    for (const filter of block.filters) parts.push(`Keeps rows where ${shorten(filter, 180)}.`);
    if (block.groupBy.length) {
      parts.push(
        `Groups by ${block.groupBy.join(", ")}${block.aggregates.length ? `, using ${block.aggregates.join(", ")}` : ""}.`,
      );
    } else if (block.aggregates.length) {
      parts.push(`Aggregates with ${block.aggregates.join(", ")}.`);
    }
    if (block.windows.length) parts.push(`Window: ${block.windows.map((item) => shorten(item, 80)).join("; ")}.`);
    return {
      title: block.name === "final select" ? "Final select" : `CTE ${block.name}`,
      detail: parts.join(" ") || "Passes rows through without an extra filter or join.",
    };
  });
  if (hasUnion) steps.push({ title: "Union", detail: "Stacks the branches with UNION." });
  return steps;
}

export function documentModel(
  name: string,
  description: string,
  compiled: CompileResult,
  project: Project,
): ModelDoc {
  const layerKey = inferLayer(name);
  const layer = LAYER_LABEL[layerKey];
  let blocks: BlockDoc[] = [];
  let ctes: string[] = [];
  let hasUnion = false;
  try {
    const split = splitCtes(compiled.sql);
    ctes = split.ctes.map((c) => c.name);
    hasUnion = /\bunion\b/i.test(split.finalSql);
    blocks = [
      ...split.ctes.map((c) => analyzeBlock(c.name, c.sql)),
      analyzeBlock("final select", split.finalSql || compiled.sql),
    ];
  } catch {
    blocks = [];
  }
  const finalBlock = blocks[blocks.length - 1];
  const yamlColumns = (project.models.find((model) => model.name === name)?.columns ?? []).filter(
    (column) => column.description.trim().length > 0,
  );
  if (finalBlock && yamlColumns.length) {
    const described = new Map(yamlColumns.map((column) => [column.name.toLowerCase(), column.description]));
    for (const column of finalBlock.columns) {
      const text = described.get(column.name.toLowerCase());
      if (text) column.description = text;
    }
  }
  const upstream = [
    ...compiled.refs.map((ref) => ({ id: ref, label: ref, kind: "model" as const })),
    ...compiled.sources.map((s) => {
      const found = project.sources.find((item) => item.source === s.source && item.table === s.table);
      return {
        id: `${s.source}.${s.table}`,
        label: `${s.source}.${s.table}`,
        kind: "source" as const,
        ...(found ? { detail: sourceNote(found) } : {}),
      };
    }),
    ...compiled.packages.map((item) => ({
      id: `${item.package}.${item.model}`,
      label: `${item.package}.${item.model}`,
      kind: "package" as const,
    })),
  ];
  const downstream = project.models
    .filter((model) => {
      if (model.name === name) return false;
      const deps = scanDependencies(model.sql);
      if (deps.refs.includes(name)) return true;
      return deps.packages.some((item) => item.model === name && item.package === project.name);
    })
    .map((model) => model.name);

  const grain = compiled.config.uniqueKey
    ? `One row per ${compiled.config.uniqueKey}.`
    : finalBlock && finalBlock.groupBy.length
      ? `One row per ${finalBlock.groupBy.join(", ")}.`
      : "No unique key is declared, so the grain follows the joined input rows.";

  const joins = blocks.flatMap((b) => b.joins);
  const filters = blocks.flatMap((b) => b.filters.map((f) => ({ where: b.name, text: f })));
  const aggs = blocks.filter((b) => b.aggregates.length || b.groupBy.length);
  const windows = blocks.filter((b) => b.windows.length);

  const sentences: string[] = [];
  sentences.push(
    `${name} is ${materialPhrase(compiled.config.materialized)} in the ${layer.toLowerCase()} layer, written to ${compiled.relation}.`,
  );
  if (upstream.length) {
    sentences.push(`It reads ${listPhrase(upstream.map((u) => u.label))}.`);
  }
  sentences.push(grain);
  if (joins.length) {
    const shown = joins.slice(0, 3).map((join) =>
      join.predicate ? `${join.type} joins ${join.target} on ${join.predicate}` : `${join.type} joins ${join.target}`,
    );
    const extra = joins.length - shown.length;
    sentences.push(`It ${listPhrase(shown)}${extra ? `, plus ${extra} more` : ""}.`);
  }
  if (aggs.length) {
    sentences.push(
      `${listPhrase(aggs.map((b) => b.name))} ${aggs.length === 1 ? "aggregates" : "aggregate"} with ${listPhrase(
        [...new Set(aggs.flatMap((b) => b.aggregates))],
      )}.`,
    );
  }
  if (windows.length) {
    sentences.push("Window functions add measures without collapsing the grain.");
  }
  if (compiled.sawIncremental) {
    sentences.push(
      compiled.config.incrementalStrategy
        ? `Incremental runs use ${compiled.config.incrementalStrategy} on ${compiled.config.uniqueKey ?? "the declared key"}.`
        : "An is_incremental() branch changes the scan once the relation exists.",
    );
  }
  if (filters.length && !compiled.sawIncremental) {
    sentences.push(
      filters.length === 1
        ? "A filter drops rows before the final projection."
        : `${filters.length} filters restrict which rows survive.`,
    );
  }
  if (compiled.packages.length) {
    sentences.push(
      `It also references ${listPhrase(compiled.packages.map((item) => `${item.package}.${item.model}`))} from another dbt project.`,
    );
  }

  const checks: string[] = [];
  if (compiled.config.uniqueKey) {
    for (const key of compiled.config.uniqueKey.split(",").map((k) => k.trim()).filter(Boolean)) {
      checks.push(`not_null and unique on ${key}`);
    }
  }
  for (const join of joins) {
    const eq = /^([\w.]+)\s*=\s*([\w.]+)$/.exec(join.predicate.trim());
    if (eq) checks.push(`relationship from ${eq[1]} to ${eq[2]}`);
  }
  if (finalBlock?.columns.some((c) => c.notes.includes("surrogate key"))) {
    checks.push("unique and not_null on the surrogate key");
  }

  let incremental: string | null = null;
  if (compiled.sawIncremental) {
    incremental = settingsLine(compiled);
  }

  return {
    name,
    description,
    layer,
    materialized: compiled.config.materialized,
    uniqueKey: compiled.config.uniqueKey,
    tags: compiled.config.tags,
    relation: compiled.relation,
    grain,
    narrative: sentences.join(" "),
    blocks,
    ctes,
    upstream,
    downstream,
    incremental,
    checks: [...new Set(checks)].slice(0, 8),
    warnings: compiled.warnings,
    hasUnion,
    yamlColumns,
    path: lineagePath(project, name),
    jinja: jinjaNotes(project.models.find((model) => model.name === name)?.sql ?? "", project),
    steps: transformationSteps(blocks, hasUnion),
  };
}

function settingsLine(compiled: CompileResult): string {
  const strategy = compiled.config.incrementalStrategy ?? "the default strategy";
  const key = compiled.config.uniqueKey ?? "no unique_key";
  return `is_incremental() is in the model. With the switch off, that branch is omitted. With it on, compile keeps the branch and ${strategy} matches on ${key}.`;
}

export function toMarkdown(doc: ModelDoc, compiledSql: string): string {
  const lines: string[] = [];
  lines.push(`# ${doc.name}`);
  lines.push("");
  if (doc.description) {
    lines.push(doc.description);
    lines.push("");
  }
  lines.push(doc.narrative);
  lines.push("");
  lines.push("## Grain");
  lines.push("");
  lines.push(doc.grain);
  lines.push("");
  lines.push("## Config");
  lines.push("");
  lines.push(`- Materialization: ${doc.materialized}`);
  lines.push(`- Relation: \`${doc.relation}\``);
  lines.push(`- Layer: ${doc.layer}`);
  if (doc.uniqueKey) lines.push(`- Unique key: ${doc.uniqueKey}`);
  if (doc.tags.length) lines.push(`- Tags: ${doc.tags.join(", ")}`);
  lines.push("");
  lines.push("## Lineage");
  lines.push("");
  lines.push(doc.upstream.length ? `- Reads: ${doc.upstream.map((u) => (u.detail ? `${u.label} (${u.detail})` : u.label)).join(", ")}` : "- Reads: none");
  lines.push(doc.downstream.length ? `- Feeds: ${doc.downstream.join(", ")}` : "- Feeds: nothing in this project");
  lines.push("");
  if (doc.path.length) {
    lines.push("## Full lineage");
    lines.push("");
    lines.push(lineageIntro(doc.path));
    lines.push("");
    for (const step of doc.path) {
      const role = step.place === "focus" ? "selected" : step.place;
      const mark = step.place === "focus" ? `**\`${step.label}\`**` : `\`${step.label}\``;
      lines.push(`- ${mark} (${step.kind}, ${role}) — ${step.summary}`);
    }
    lines.push("");
  }
  const finals = doc.blocks[doc.blocks.length - 1];
  if (finals && finals.columns.length) {
    lines.push("## Columns");
    lines.push("");
    lines.push("| Column | Expression | Notes |");
    lines.push("| --- | --- | --- |");
    for (const col of finals.columns) {
      const notes = col.description ? [col.description, ...col.notes] : col.notes;
      lines.push(`| ${col.name} | ${col.expression.replace(/\|/g, "\\|")} | ${notes.join(", ")} |`);
    }
    lines.push("");
  }
  const attached = new Set(
    (finals?.columns ?? []).filter((col) => col.description).map((col) => col.name.toLowerCase()),
  );
  const pending = doc.yamlColumns.filter((col) => !attached.has(col.name.toLowerCase()));
  if (pending.length) {
    lines.push("## Column descriptions");
    lines.push("");
    for (const col of pending) lines.push(`- \`${col.name}\`: ${col.description}`);
    lines.push("");
  }
  lines.push("## Jinja");
  lines.push("");
  if (!doc.jinja.length) lines.push("No Jinja in this model. The SQL is compiled as written.");
  for (const note of doc.jinja) {
    lines.push(note.code ? `- **${note.title}** \`${note.code}\` — ${note.note}` : `- ${note.note}`);
  }
  lines.push("");
  lines.push("## Transformation steps");
  lines.push("");
  if (!doc.steps.length) lines.push("No transformation steps were parsed from the compiled SQL.");
  doc.steps.forEach((step, index) => {
    lines.push(`${index + 1}. **${step.title}** — ${step.detail}`);
  });
  lines.push("");
  if (doc.incremental) {
    lines.push("");
    lines.push(doc.incremental);
  }
  if (doc.checks.length) {
    lines.push("");
    lines.push("## Worth testing");
    lines.push("");
    for (const check of doc.checks) lines.push(`- ${check}`);
  }
  lines.push("");
  lines.push("## Compiled SQL");
  lines.push("");
  lines.push("```sql");
  lines.push(compiledSql.trim());
  lines.push("```");
  lines.push("");
  return lines.join("\n");
}
