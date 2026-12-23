import { useEffect, useMemo, useRef, useState } from "react";
import { columnLineage, type ColumnStep, type ColumnVia } from "@/lib/dbt/columns";
import { buildLineage, lineageIntro, lineagePath, relatedIds } from "@/lib/dbt/lineage";
import { useStrand } from "@/lib/dbt/store";
import { Button, controlClass, cx } from "./ui";

const VIA: Record<ColumnVia, string> = {
  direct: "passed through",
  rename: "renamed",
  expression: "calculated",
  star: "select *",
  here: "defined here",
};

function columnLabel(step: ColumnStep): string {
  return `${step.label}.${step.column}`;
}

export function LineageView() {
  const project = useStrand((s) => s.project);
  const selected = useStrand((s) => s.selected);
  const setSelected = useStrand((s) => s.setSelected);
  const setTab = useStrand((s) => s.setTab);
  const settings = useStrand((s) => s.settings);
  const [scope, setScope] = useState<"model" | "project">("model");
  const [column, setColumn] = useState("");
  const focus = selected || project.models[0]?.name || "";
  const graph = useMemo(
    () => buildLineage(project, scope === "model" ? focus : undefined),
    [project, scope, focus],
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
    setColumn("");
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

  return (
    <div className="flex min-h-0 min-w-0 flex-col md:h-full">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h1 className="text-lg font-medium tracking-tight">Lineage</h1>
          <p className="max-w-xl text-sm text-muted">
            Select a model, then a column, to follow that field from its source through every rename.
          </p>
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
        <p className="text-sm text-muted">Drag to pan.</p>
      </div>
      {column && trace ? (
        <div className="max-h-52 space-y-3 overflow-auto border-b border-border px-4 py-3">
          {trace.paths.length === 0 ? <p className="text-sm text-muted">This column is calculated here, with no upstream column named in the SQL.</p> : null}
          {trace.paths.slice(0, 4).map((steps) => (
            <ol key={steps.map(columnLabel).join(">")} className="flex flex-wrap items-center gap-1">
              {steps.map((step, index) => (
                <li key={`${step.id}.${step.column}.${index}`} className="flex items-center gap-1">
                  {index > 0 ? <span className="text-sm text-subtle">→</span> : null}
                  {step.kind === "model" ? (
                    <button
                      type="button"
                      onClick={() => setSelected(step.id)}
                      className={cx(
                        "h-9 max-w-72 truncate rounded-sm border px-2 font-mono text-sm",
                        step.id === focus ? "border-accent bg-surface-2 text-fg" : "border-border text-muted hover:text-fg",
                      )}
                      title={step.via === "here" ? undefined : `${VIA[step.via]}${step.expression ? `: ${step.expression}` : ""}`}
                    >
                      {columnLabel(step)}
                    </button>
                  ) : (
                    <span className="inline-flex h-9 items-center font-mono text-sm text-subtle">{columnLabel(step)}</span>
                  )}
                </li>
              ))}
            </ol>
          ))}
          {trace.downstream.length ? (
            <div className="text-sm text-muted">
              Continues into{" "}
              {trace.downstream.map((step, index) => (
                <button
                  key={`${step.id}.${step.column}`}
                  type="button"
                  onClick={() => setSelected(step.id)}
                  className="font-mono text-fg underline-offset-4 hover:underline"
                  title={`${VIA[step.via]}${step.expression ? `: ${step.expression}` : ""}`}
                >
                  {columnLabel(step)}
                  {index < trace.downstream.length - 1 ? ", " : ""}
                </button>
              ))}
              .
            </div>
          ) : null}
        </div>
      ) : null}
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
                const onColumn = !column || (columnNodes.has(edge.from) && columnNodes.has(edge.to));
                const x1 = from.x + 188;
                const y1 = from.y + 28;
                const x2 = to.x;
                const y2 = to.y + 28;
                const bend = Math.max(28, (x2 - x1) / 2);
                return (
                  <path
                    key={`${edge.from}->${edge.to}`}
                    d={`M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={active ? 1.6 : 1}
                    className={active && onColumn ? "text-line" : "text-border"}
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
              return (
                <button
                  key={node.id}
                  type="button"
                  data-node
                  onClick={() => {
                    if (node.kind === "model") setSelected(node.id);
                  }}
                  className={cx(
                    "absolute flex flex-col justify-center rounded-md border px-3 text-left",
                    active ? "border-accent bg-surface-2" : "border-border bg-surface",
                    dim && "opacity-35",
                  )}
                  style={{ left: node.x, top: node.y, width: 188, height: 56 }}
                >
                  <span className="truncate font-mono text-sm text-fg">{node.title}</span>
                  <span className="truncate text-sm text-subtle">
                    {node.kind === "source" ? `${node.sub} source` : node.kind === "package" ? `${node.sub} project` : node.sub}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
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
                  "h-11 max-w-64 shrink-0 truncate rounded-sm border px-3 font-mono text-sm",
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
    </div>
  );
}
