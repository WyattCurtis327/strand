import type { Project } from "@/lib/dbt/compile";
import { describeTest } from "@/lib/dbt/test-doc";
import { useStrand } from "@/lib/dbt/store";
import { cx } from "./ui";

export type Inspect =
  | { kind: "doc"; name: string }
  | { kind: "macro"; name: string; package?: string }
  | { kind: "source"; source: string; table: string }
  | { kind: "analysis"; path: string }
  | { kind: "seed"; path: string }
  | { kind: "test"; path: string };

export function sameInspect(a: Inspect | null, b: Inspect | null): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "doc" && b.kind === "doc") return a.name === b.name;
  if (a.kind === "macro" && b.kind === "macro") return a.name === b.name && (a.package ?? "") === (b.package ?? "");
  if (a.kind === "source" && b.kind === "source") return a.source === b.source && a.table === b.table;
  if (a.kind === "analysis" && b.kind === "analysis") return a.path === b.path;
  if (a.kind === "seed" && b.kind === "seed") return a.path === b.path;
  if (a.kind === "test" && b.kind === "test") return a.path === b.path;
  return false;
}

function described(description: string, columns?: { name: string; description: string }[]): string[] {
  const lines: string[] = [];
  if (description.trim()) lines.push(description.trim());
  for (const column of columns ?? []) {
    if (column.description.trim()) lines.push(`${column.name} — ${column.description.trim()}`);
  }
  return lines;
}

export function ResourceView({ item }: { item: Inspect }) {
  const project = useStrand((s) => s.project);
  const body = renderInspect(project, item);
  return (
    <article className={cx("w-full px-4 py-6 md:px-8 md:py-8", body.wide ? "max-w-none" : "mx-auto max-w-3xl")}>
      <p className="text-sm text-muted">{body.kicker}</p>
      <h1 className="mt-1 font-mono text-xl font-medium tracking-tight text-balance">{body.title}</h1>
      {body.meta ? <p className="mt-2 font-mono text-sm break-all text-subtle">{body.meta}</p> : null}
      {body.prose.length ? (
        <div className="mt-6 space-y-3">
          {body.prose.map((line, index) => (
            <p key={`${index}-${line.slice(0, 24)}`} className="text-pretty text-base leading-relaxed text-muted">
              {line}
            </p>
          ))}
        </div>
      ) : null}
      {body.code != null && body.proseBlock ? (
        <div className="mt-6 min-h-[50vh] whitespace-pre-wrap text-base leading-7 text-pretty text-fg">{body.code}</div>
      ) : body.code != null ? (
        <pre className="mt-6 overflow-auto rounded-sm border border-border bg-surface-2 p-4 font-mono text-sm leading-relaxed whitespace-pre text-fg">
          {body.code || "Nothing was loaded for this item."}
        </pre>
      ) : null}
      {!body.prose.length && body.code == null ? <p className="mt-6 text-muted">Nothing else was declared for this item.</p> : null}
    </article>
  );
}

function renderInspect(project: Project, item: Inspect): { kicker: string; title: string; meta?: string; prose: string[]; code?: string; wide?: boolean; proseBlock?: boolean } {
  if (item.kind === "doc") {
    const doc = project.docs?.find((entry) => entry.name === item.name);
    return { kicker: "Doc", title: item.name, prose: [], code: doc?.body.trim() || "This doc block has no text.", wide: true, proseBlock: true };
  }
  if (item.kind === "macro") {
    const macro = project.macros?.find((entry) => entry.name === item.name && (entry.package ?? "") === (item.package ?? ""));
    const args = (macro?.params ?? [])
      .map((param) => (param.defaultSql != null && param.defaultSql.trim() !== "" ? `${param.name}=${param.defaultSql.trim()}` : param.name))
      .join(", ");
    return {
      kicker: item.package ? `Macro · ${item.package}` : "Macro",
      title: `${item.name}(${args})`,
      prose: [],
      code: macro?.body.trim() || "This macro has an empty body.",
    };
  }
  if (item.kind === "source") {
    const source = project.sources.find((entry) => entry.source === item.source && entry.table === item.table);
    if (!source) return { kicker: "Source", title: `${item.source}.${item.table}`, prose: ["This source is not in the loaded project."], code: undefined };
    const place = [source.database, source.schema, source.identifier || source.table].filter(Boolean).join(".");
    const prose = [
      ...described(source.description, source.columns),
      source.loadedAt ? `Loaded at ${source.loadedAt}.` : "",
      source.freshness ? `${source.freshness}.` : "",
      source.meta && Object.keys(source.meta).length
        ? `meta: ${Object.entries(source.meta)
            .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(", ") : String(value)}`)
            .join("; ")}`
        : "",
    ].filter(Boolean);
    return { kicker: "Source", title: `${source.source}.${source.table}`, meta: place, prose };
  }
  if (item.kind === "seed") {
    const node = project.nodes?.find((entry) => entry.kind === "seed" && entry.path === item.path);
    const prose = [
      node?.description ?? "",
      node?.rows != null ? `${node.rows} data row${node.rows === 1 ? "" : "s"}.` : "",
      ...(node?.columns ?? []).filter((column) => column.description.trim()).map((column) => `${column.name} — ${column.description.trim()}`),
    ].filter(Boolean);
    return {
      kicker: "Seed",
      title: node?.name || item.path.split("/").pop()?.replace(/\.csv$/i, "") || item.path,
      meta: item.path,
      prose,
      code: node?.text?.trim() || "CSV was not loaded. Reload the project to read seeds.",
    };
  }
  if (item.kind === "test") {
    const node = project.nodes?.find((entry) => entry.kind === "test" && entry.path === item.path);
    const sql = node?.text?.trim() ?? "";
    return {
      kicker: "Test",
      title: node?.name || item.path.split("/").pop()?.replace(/\.sql$/i, "") || item.path,
      meta: item.path,
      prose: describeTest(sql),
      code: sql || "SQL was not loaded. Reload the project to read tests.",
    };
  }
  const node = project.nodes?.find((entry) => entry.kind === "analysis" && entry.path === item.path);
  return {
    kicker: "Analysis",
    title: node?.name || item.path.split("/").pop() || item.path,
    meta: item.path,
    prose: [],
    code: node?.text?.trim() || "SQL was not loaded. Reload the project to read analyses.",
  };
}
