import { parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import type { ColumnEdge } from "./compile.ts";

export type LineageFile = { path: string; bytes: ArrayBuffer };

const NODE_FIELDS = ["to_node_unique_id", "child_node_unique_id", "unique_id", "node_unique_id", "model_unique_id", "output_unique_id", "resource_unique_id", "node_id"];
const COLUMN_FIELDS = ["to_column_name", "child_column_name", "column_name", "column", "output_column", "output_column_name", "name"];
const PARENT_NODE_FIELDS = ["from_node_unique_id", "parent_node_unique_id", "parent_unique_id", "input_unique_id", "source_unique_id", "depends_on_unique_id", "upstream_unique_id"];
const PARENT_COLUMN_FIELDS = ["from_column_name", "parent_column_name", "parent_column", "input_column_name", "input_column", "source_column_name", "source_column", "upstream_column_name"];
const VIA_FIELDS = ["lineage_kind", "evolution", "relationship", "transformation_type", "lineage_type", "change_type", "transform_type", "dependency_type"];
const PARENT_LIST_FIELDS = ["parent_columns", "parents", "input_columns", "inputs", "upstream_columns"];

export function isColumnLineageParquet(path: string): boolean {
  return /column_lineage/i.test(path.replace(/\\/g, "/")) && /\.parquet$/i.test(path);
}

function field(row: Record<string, unknown>, names: string[]): unknown {
  for (const name of names) {
    for (const key of Object.keys(row)) {
      if (key.toLowerCase() === name && row[key] != null && row[key] !== "") return row[key];
    }
  }
  return undefined;
}

function text(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value instanceof Uint8Array) return new TextDecoder().decode(value).trim();
  return "";
}

function nodeOf(unique: string): { id: string; kind: "model" | "source" } | null {
  const parts = unique.split(".").filter(Boolean);
  if (!parts.length) return null;
  if (parts[0] === "source") {
    if (parts.length >= 4) return { id: `source:${parts[2]}.${parts.slice(3).join(".")}`, kind: "source" };
    if (parts.length === 3) return { id: `source:${parts[1]}.${parts[2]}`, kind: "source" };
  }
  let name = parts[parts.length - 1] ?? unique;
  if (/^v\d+$/i.test(name) && parts.length >= 3) name = parts[parts.length - 2] ?? name;
  return { id: name, kind: "model" };
}

function viaOf(raw: string, column: string, parentColumn: string): ColumnEdge["via"] {
  const value = raw.toLowerCase().replace(/[\s-]+/g, "_");
  if (value.includes("star") || value === "*" || value.includes("wildcard")) return "star";
  if (value.includes("rename") || value === "alias") return "rename";
  if (/(transform|formula|calcul|deriv|aggregat|expression|complex)/.test(value)) return "expression";
  if (!value || /^(direct|identity|copy|passthrough|pass_through|same)$/.test(value)) {
    return column.toLowerCase() === parentColumn.toLowerCase() ? "direct" : "rename";
  }
  return column.toLowerCase() === parentColumn.toLowerCase() ? "direct" : "expression";
}

function asRows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item));
}

export function edgesFromRows(rows: Record<string, unknown>[]): { edges: ColumnEdge[]; mapped: boolean } {
  const edges: ColumnEdge[] = [];
  let mapped = false;
  for (const row of rows) {
    const node = nodeOf(text(field(row, NODE_FIELDS)));
    const column = text(field(row, COLUMN_FIELDS));
    if (!node || !column) continue;
    mapped = true;
    const listed = asRows(field(row, PARENT_LIST_FIELDS));
    const directParent = text(field(row, PARENT_NODE_FIELDS));
    const directColumn = text(field(row, PARENT_COLUMN_FIELDS));
    const parents = listed.length
      ? listed.map((item) => ({
          id: text(field(item, [...PARENT_NODE_FIELDS, ...NODE_FIELDS])),
          column: text(field(item, [...PARENT_COLUMN_FIELDS, ...COLUMN_FIELDS])),
          via: text(field(item, VIA_FIELDS)),
        }))
      : directParent
        ? [{ id: directParent, column: directColumn || column, via: text(field(row, VIA_FIELDS)) }]
        : [];
    if (!parents.length) {
      edges.push({ node: node.id, column, parent: "", parentColumn: "", via: "here", parentKind: "model" });
      continue;
    }
    for (const parent of parents) {
      const resolved = nodeOf(parent.id);
      if (!resolved || !parent.column) continue;
      edges.push({
        node: node.id,
        column,
        parent: resolved.id,
        parentColumn: parent.column,
        via: viaOf(parent.via || text(field(row, VIA_FIELDS)), column, parent.column),
        parentKind: resolved.kind,
      });
    }
  }
  return { edges, mapped };
}

export async function readColumnLineageFiles(files: LineageFile[]): Promise<{ edges: ColumnEdge[]; note: string }> {
  const edges: ColumnEdge[] = [];
  const notes: string[] = [];
  for (const file of files) {
    try {
      const rows = (await parquetReadObjects({ file: file.bytes, compressors })) as Record<string, unknown>[];
      const parsed = edgesFromRows(rows);
      if (!parsed.mapped) {
        const names = rows[0] ? Object.keys(rows[0]).join(", ") : "no rows";
        notes.push(`Could not read column names from ${file.path} (${names}).`);
        continue;
      }
      edges.push(...parsed.edges);
      notes.push(`${parsed.edges.length.toLocaleString()} column edges from ${file.path.split("/").slice(-3).join("/")}.`);
    } catch (error) {
      notes.push(`${file.path.split("/").slice(-3).join("/")}: ${error instanceof Error ? error.message : "could not read parquet"}`);
    }
  }
  return { edges, note: notes.join(" ") };
}
