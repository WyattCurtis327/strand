import { useEffect, useMemo, useRef, useState } from "react";
import { columnLineage, searchFields, type ColumnStep, type ColumnVia, type FieldMatch } from "@/lib/dbt/columns";
import { buildLineage, lineageIntro, lineagePath, relatedIds, type NodeStyle } from "@/lib/dbt/lineage";
import { useStrand } from "@/lib/dbt/store";
import { Button, controlClass, cx } from "./ui";

const VIA: Record<ColumnVia, string> = {
  direct: "passed through",
  rename: "renamed",
  expression: "calculated",
  star: "select *",
  here: "defined here",
  join: "used in the join",
  filter: "used in the filter",
  group: "used in the group",
};

const VIA_STROKE: Record<ColumnVia, string> = {
  direct: "var(--color-pass)",
  rename: "var(--color-rename)",
  expression: "var(--color-calc)",
  star: "var(--color-star)",
  here: "var(--color-subtle)",
  join: "var(--color-use)",
  filter: "var(--color-use)",
  group: "var(--color-use)",
};

function viaLabel(step: ColumnStep): string {
  if (step.kind === "source") return "source column";
  if (step.via === "here" && !step.expression) return "defined in this model";
  if (step.from && step.via === "rename") return `renamed from ${step.from}`;
  if (step.from && step.via === "expression") return `calculated from ${step.from}`;
  if (step.from && step.via === "star") return `carried from ${step.from}`;
  if (step.via === "join") return step.from ? `used in the join, from ${step.from}` : "used in the join";
  if (step.via === "filter") return step.from ? `used in the filter, from ${step.from}` : "used in the filter";
  if (step.via === "group") return step.from ? `used in the group, from ${step.from}` : "used in the group";
  return VIA[step.via];
}

export function LineageView() {
  const project = useStrand((s) => s.project);
  const selected = useStrand((s) => s.selected);
  const setSelected = useStrand((s) => s.setSelected);
  const setTab = useStrand((s) => s.setTab);
  const settings = useStrand((s) => s.settings);
  const [scope, setScope] = useState<"model" | "project">("model");
  const [nodeStyle, setNodeStyle] = useState<NodeStyle>(() => {
    try {
      const saved = localStorage.getItem("strand.lineage.nodes");
      if (saved === "name" || saved === "wrap" || saved === "rail" || saved === "full") return saved;
    } catch {
      /* ignore */
    }
    return "full";
  });
  const [column, setColumn] = useState("");
  const [fieldQuery, setFieldQuery] = useState("");
  const [pathIndex, setPathIndex] = useState(0);
  const columnLock = useRef(false);
  const focus = selected || project.models[0]?.name || "";
  const graph = useMemo(
    () => buildLineage(project, scope === "model" ? focus : undefined, nodeStyle),
    [project, scope, focus, nodeStyle],
  );
  const path = useMemo(() => (focus ? lineagePath(project, focus) : []), [project, focus]);
  const keep = useMemo(() => (focus ? relatedIds(focus, graph.edges) : new Set<string>()), [focus, graph.edges]);
  const trace = useMemo(
    () => (focus ? columnLineage(project, settings, focus, column || null) : null),
    [project, settings, focus, column],
  );
  const columnNodes = useMemo(() => {
    const ids = new Set<string>();
    for (const steps of trace?.paths ?? []) for (const step of steps) if (step.id) ids.add(step.id);
    for (const step of trace?.downstream ?? []) ids.add(step.id);
    return ids;
  }, [trace]);
  const byId = useMemo(() => new Map(graph.nodes.map((node) => [node.id, node])), [graph.nodes]);
  const frame = useRef<HTMLDivElement>(null);
  const board = useRef<HTMLDivElement>(null);
  const viewRef = useRef({ x: 24, y: 24, k: 1 });
  const graphRef = useRef(graph);
  graphRef.current = graph;
  const [view, setView] = useState(viewRef.current);

  function paint(next: { x: number; y: number; k: number }) {
    viewRef.current = next;
    const el = board.current;
    if (el) el.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.k})`;
  }

  function commit(next: { x: number; y: number; k: number }) {
    const prev = viewRef.current;
    paint(next);
    if (Math.abs(prev.x - next.x) < 0.5 && Math.abs(prev.y - next.y) < 0.5 && Math.abs(prev.k - next.k) < 0.002) return;
    setView(next);
  }

  function fit() {
    const el = frame.current;
    const current = graphRef.current;
    if (!el || current.nodes.length === 0) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    const k = Math.min(1.1, (w - 32) / current.width, (h - 32) / current.height);
    const safe = Number.isFinite(k) ? Math.max(0.35, k) : 1;
    commit({ k: safe, x: Math.max(16, (w - current.width * safe) / 2), y: Math.max(16, (h - current.height * safe) / 2) });
  }

  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    let raf = 0;
    const run = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => fit());
    };
    run();
    const observer = new ResizeObserver(run);
    observer.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [graph.width, graph.height, graph.nodes.length]);

  useEffect(() => {
    if (columnLock.current) {
      columnLock.current = false;
      return;
    }
    setColumn("");
    setPathIndex(0);
  }, [focus]);

  useEffect(() => {
    paint(view);
  }, [view]);

  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    let commitTimer = 0;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const current = viewRef.current;
      const k = Math.min(1.7, Math.max(0.35, current.k * (event.deltaY > 0 ? 0.92 : 1.08)));
      const ratio = k / current.k;
      paint({ k, x: px - (px - current.x) * ratio, y: py - (py - current.y) * ratio });
      window.clearTimeout(commitTimer);
      commitTimer = window.setTimeout(() => setView({ ...viewRef.current }), 120);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.clearTimeout(commitTimer);
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);
  const shownPath = trace?.paths[Math.min(pathIndex, Math.max(0, (trace?.paths.length ?? 1) - 1))] ?? [];
  const hopById = useMemo(() => {
    const map = new Map<string, ColumnStep>();
    for (const step of shownPath) if (step.id) map.set(step.id, step);
    for (const step of trace?.downstream ?? []) if (step.id && !map.has(step.id)) map.set(step.id, step);
    return map;
  }, [shownPath, trace]);
  const edgeVia = (from: string, to: string): ColumnVia | null => {
    for (let index = 1; index < shownPath.length; index += 1) {
      if (shownPath[index - 1]?.id === from && shownPath[index]?.id === to) return shownPath[index]?.via ?? null;
    }
    if (from === focus) return trace?.downstream.find((step) => step.id === to)?.via ?? null;
    return null;
  };
  const columnOn = (id: string) => {
    const names: string[] = [];
    for (const step of shownPath) if (step.id === id && !names.includes(step.column)) names.push(step.column);
    for (const step of trace?.downstream ?? []) if (step.id === id && !names.includes(step.column)) names.push(step.column);
    return names;
  };
  const fieldHits = useMemo(() => searchFields(project, fieldQuery), [project, fieldQuery]);
  function openField(hit: FieldMatch) {
    columnLock.current = true;
    setColumn(hit.column);
    setPathIndex(0);
    setFieldQuery("");
    setSelected(hit.model);
  }
  function openColumn(step: ColumnStep) {
    columnLock.current = true;
    setColumn(step.column);
    setPathIndex(0);
    if (step.kind === "model") setSelected(step.id);
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-col md:h-full">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h1 className="text-lg font-medium tracking-tight">Lineage</h1>
          <p className="max-w-xl text-sm text-muted">
            {project.columnEdges?.length
              ? "Column lineage is dbt's, read from the column_lineage file in target. No token."
              : "Select a model, then a column, to follow that field from its source through every rename."}
          </p>
          {project.columnLineageNote ? <p className="max-w-xl text-sm text-subtle">{project.columnLineageNote}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="min-w-40">
            <span className="sr-only">Model</span>
            <select
              value={project.models.some((model) => model.name === focus) ? focus : ""}
              onChange={(event) => setSelected(event.target.value)}
              className={cx(controlClass, "font-mono")}
              aria-label="Lineage model"
            >
              {project.models.map((model) => (
                <option key={model.name} value={model.name}>
                  {model.name}
                </option>
              ))}
            </select>
          </label>
          <Button variant={scope === "model" ? "primary" : "quiet"} onClick={() => setScope("model")}>
            This model
          </Button>
          <Button variant={scope === "project" ? "primary" : "quiet"} onClick={() => setScope("project")}>
            Whole project
          </Button>
          <label className="min-w-40">
            <span className="sr-only">Column</span>
            <select
              value={trace?.columns.some((name) => name === column) ? column : ""}
              onChange={(event) => setColumn(event.target.value)}
              className={cx(controlClass, "font-mono")}
              aria-label="Lineage column"
            >
              <option value="">All columns</option>
              {(trace?.columns ?? []).map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="min-w-40">
            <span className="sr-only">Find a field</span>
            <input
              value={fieldQuery}
              onChange={(event) => setFieldQuery(event.target.value)}
              placeholder="Find a field"
              className={cx(controlClass, "font-mono")}
              aria-label="Find a field"
            />
          </label>
          <Button variant="quiet" onClick={() => setTab("docs")}>
            Document lineage
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <Button variant="quiet" onClick={fit}>
          Fit
        </Button>
        <Button variant="quiet" onClick={() => commit({ ...viewRef.current, k: Math.min(1.7, viewRef.current.k * 1.12) })}>
          Zoom in
        </Button>
        <Button variant="quiet" onClick={() => commit({ ...viewRef.current, k: Math.max(0.35, viewRef.current.k / 1.12) })}>
          Zoom out
        </Button>
        {(["full", "name", "wrap", "rail"] as const).map((style) => (
          <Button
            key={style}
            variant={nodeStyle === style ? "primary" : "quiet"}
            onClick={() => {
              setNodeStyle(style);
              try {
                localStorage.setItem("strand.lineage.nodes", style);
              } catch {
                /* ignore */
              }
            }}
          >
            {style === "full" ? "Full" : style === "name" ? "Name" : style === "wrap" ? "Wrap" : "Rail"}
          </Button>
        ))}
        <p className="text-sm text-muted">Drag to pan.</p>
        {column ? (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-subtle">
            {(["direct", "rename", "expression", "star", "join"] as ColumnVia[]).map((via) => (
              <span key={via} className="inline-flex items-center gap-1.5">
                <span aria-hidden className="h-0.5 w-4 rounded-full" style={{ background: VIA_STROKE[via] }} />
                {via === "join" ? "used, not selected" : VIA[via]}
              </span>
            ))}
          </p>
        ) : null}
      </div>
      {fieldQuery.trim().length >= 2 ? (
        <div className="max-h-52 overflow-auto border-b border-border">
          {fieldHits.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted">No field matches {fieldQuery.trim()}.</p>
          ) : (
            <ul>
              {fieldHits.map((hit) => (
                <li key={`${hit.model}.${hit.column}`}>
                  <button type="button" onClick={() => openField(hit)} className="flex w-full flex-col px-4 py-2 text-left hover:bg-surface-2">
                    <span className="font-mono text-sm text-fg">{hit.column}</span>
                    <span className="text-sm text-subtle">
                      {hit.model}
                      {hit.from ? ` · from ${hit.from}` : ""}
                    </span>
                    {hit.description ? <span className="line-clamp-2 text-sm text-muted">{hit.description}</span> : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <div
        ref={frame}
        className="relative h-[52dvh] min-h-64 overflow-hidden bg-bg md:h-auto md:min-h-0 md:flex-1"
        onPointerDown={(event) => {
          if ((event.target as HTMLElement).closest("[data-node]")) return;
          drag.current = { x: event.clientX, y: event.clientY, vx: viewRef.current.x, vy: viewRef.current.y };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!drag.current) return;
          const next = drag.current;
          paint({
            ...viewRef.current,
            x: next.vx + (event.clientX - next.x),
            y: next.vy + (event.clientY - next.y),
          });
        }}
        onPointerUp={() => {
          if (drag.current) setView({ ...viewRef.current });
          drag.current = null;
        }}
        onPointerCancel={() => {
          if (drag.current) setView({ ...viewRef.current });
          drag.current = null;
        }}
      >
        {graph.nodes.length === 0 ? (
          <p className="p-6 text-muted">Add a model that refs or sources something.</p>
        ) : (
          <div
            ref={board}
            className="absolute top-0 left-0"
            style={{
              width: graph.width,
              height: graph.height,
              transformOrigin: "0 0",
            }}
          >
            <svg width={graph.width} height={graph.height} className="absolute top-0 left-0">
              {graph.edges.map((edge) => {
                const from = byId.get(edge.from);
                const to = byId.get(edge.to);
                if (!from || !to) return null;
                const active = keep.has(edge.from) && keep.has(edge.to);
                const onColumn = Boolean(column && columnNodes.has(edge.from) && columnNodes.has(edge.to));
                const via = column ? edgeVia(edge.from, edge.to) : null;
                const x1 = from.x + from.w;
                const y1 = from.y + from.h / 2;
                const x2 = to.x;
                const y2 = to.y + to.h / 2;
                const bend = Math.max(28, (x2 - x1) / 2);
                return (
                  <path
                    key={`${edge.from}->${edge.to}`}
                    d={`M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`}
                    fill="none"
                    stroke={via ? VIA_STROKE[via] : "currentColor"}
                    strokeWidth={via ? 2.25 : onColumn ? 1.6 : active ? 1.4 : 1}
                    strokeDasharray={via === "join" || via === "filter" || via === "group" ? "4 3" : undefined}
                    className={via ? undefined : onColumn || active ? "text-line" : "text-border"}
                  />
                );
              })}
            </svg>
            {graph.headers.map((header) => (
              <p key={header.label + header.x} className="absolute text-sm text-subtle" style={{ left: header.x, top: 0 }}>
                {header.label}
              </p>
            ))}
            {graph.nodes.map((node) => {
              const active = node.id === focus;
              const dim = column ? !columnNodes.has(node.id) : scope === "project" && focus ? !keep.has(node.id) : false;
              const hop = column ? hopById.get(node.id) : undefined;
              const names = column ? columnOn(node.id) : [];
              const subtitle = names.length
                ? `${names.join(", ")}${hop ? ` · ${viaLabel(hop)}` : ""}`
                : node.kind === "source"
                  ? `${node.sub} source`
                  : node.kind === "package"
                    ? `${node.sub} project`
                    : node.sub;
              const hideSub = nodeStyle === "name" || ((nodeStyle === "wrap" || nodeStyle === "rail") && subtitle === "Model" && !names.length);
              const kindBar = node.kind === "source" ? "var(--color-pass)" : node.kind === "package" ? "var(--color-star)" : undefined;
              const bar = hop ? VIA_STROKE[hop.via] : nodeStyle === "rail" ? kindBar : undefined;
              return (
                <button
                  key={node.id}
                  type="button"
                  data-node
                  onClick={() => {
                    if (node.kind === "model") setSelected(node.id);
                  }}
                  title={node.title}
                  className={cx(
                    "absolute flex flex-col justify-center rounded-md border px-3 text-left",
                    active ? "border-accent bg-surface-2" : "border-border bg-surface",
                    dim && "opacity-35",
                  )}
                  style={{
                    left: node.x,
                    top: node.y,
                    width: node.w,
                    height: node.h,
                    boxShadow: bar ? `inset 3px 0 0 ${bar}` : undefined,
                  }}
                >
                  <span className={cx("font-mono text-sm text-fg", nodeStyle === "wrap" ? "leading-snug break-words" : "whitespace-nowrap")}>{node.title}</span>
                  {hideSub ? null : <span className="truncate text-sm text-subtle">{subtitle}</span>}
                </button>
              );
            })}
          </div>
        )}
      </div>
      {column && trace ? (
        <aside className="max-h-72 overflow-auto border-t border-border md:max-h-none md:w-80 md:shrink-0 md:border-t-0 md:border-l">
          <div className="flex items-center justify-between gap-2 px-4 pt-3">
            <h2 className="text-sm font-medium text-fg">Where {column} comes from</h2>
            {trace.paths.length > 1 ? (
              <div className="flex items-center gap-1">
                <Button variant="quiet" onClick={() => setPathIndex((index) => Math.max(0, index - 1))} aria-label="Previous column path">
                  Prev
                </Button>
                <span className="text-sm text-subtle">
                  {Math.min(pathIndex, trace.paths.length - 1) + 1}/{trace.paths.length}
                </span>
                <Button
                  variant="quiet"
                  onClick={() => setPathIndex((index) => Math.min(trace.paths.length - 1, index + 1))}
                  aria-label="Next column path"
                >
                  Next
                </Button>
              </div>
            ) : null}
          </div>
          {shownPath.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted">This column is calculated here, with no upstream column named in the SQL.</p>
          ) : (
            <ColumnTrail steps={shownPath} focus={focus} onOpen={openColumn} />
          )}
          <h2 className="px-4 pt-2 text-sm font-medium text-fg">Where it goes</h2>
          {trace.downstream.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted">No later model in this project carries this column.</p>
          ) : (
            <ColumnTrail steps={trace.downstream} focus={focus} linked={false} onOpen={openColumn} />
          )}
        </aside>
      ) : null}
      </div>
      {column ? null : (
      <div className="border-t border-border px-4 py-3">
        <p className="text-sm text-muted">{path.length ? lineageIntro(path) : "Select a model to document its lineage."}</p>
        <div className="mt-2 flex gap-2 overflow-x-auto pb-1">
          {path.map((step) =>
            step.kind === "model" ? (
              <button
                key={step.id}
                type="button"
                onClick={() => setSelected(step.id)}
                className={cx(
                  "h-11 shrink-0 whitespace-nowrap rounded-sm border px-3 font-mono text-sm",
                  step.place === "focus" ? "border-accent bg-surface-2 text-fg" : "border-border text-muted hover:text-fg",
                )}
              >
                {step.label}
              </button>
            ) : (
              <span key={step.id} className="inline-flex h-11 shrink-0 items-center font-mono text-sm text-subtle">
                {step.label}
              </span>
            ),
          )}
        </div>
      </div>
      )}
    </div>
  );
}

function ColumnTrail({
  steps,
  focus,
  linked = true,
  onOpen,
}: {
  steps: ColumnStep[];
  focus: string;
  linked?: boolean;
  onOpen: (step: ColumnStep) => void;
}) {
  return (
    <ol className="px-4 py-3">
      {steps.map((step, index) => {
        const showExpr = step.expression && !["direct", "star", "join", "filter", "group"].includes(step.via) && !(step.via === "here" && !step.expression);
        return (
          <li key={`${step.id}.${step.column}.${index}`} className="relative pb-3 pl-4 last:pb-0">
            {linked && index < steps.length - 1 ? <span aria-hidden className="absolute top-3 bottom-0 left-[5px] w-px bg-border" /> : null}
            <span
              aria-hidden
              className="absolute top-1.5 left-0 size-2.5 rounded-full border border-transparent"
              style={{ background: VIA_STROKE[step.via] }}
            />
            {step.kind === "model" ? (
              <button type="button" onClick={() => onOpen(step)} className="block max-w-full text-left">
                <span className={cx("block truncate font-mono text-sm", step.id === focus ? "text-fg" : "text-muted hover:text-fg")}>{step.column}</span>
                <span className="block truncate text-sm text-subtle">{step.label}</span>
              </button>
            ) : (
              <p>
                <span className="block truncate font-mono text-sm text-subtle">{step.column}</span>
                <span className="block truncate text-sm text-subtle">{step.label}</span>
              </p>
            )}
            <p className="text-sm" style={{ color: VIA_STROKE[step.kind === "source" ? "direct" : step.via] }}>{viaLabel(step)}</p>
            {step.description ? <p className="line-clamp-3 text-sm leading-relaxed text-muted">{step.description}</p> : null}
            {step.note ? <p className="text-sm leading-relaxed text-subtle">{step.note}</p> : null}
            {showExpr ? <pre className="mt-1 max-h-24 overflow-auto font-mono text-sm leading-relaxed whitespace-pre-wrap text-subtle">{step.expression}</pre> : null}
          </li>
        );
      })}
    </ol>
  );
}
