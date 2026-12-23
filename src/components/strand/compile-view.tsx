import { useEffect, useMemo, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { compileModel, inferLayer, isReadOnlyProject, LAYER_LABEL, splitCompileNote, type Project } from "@/lib/dbt/compile";
import { useStrand } from "@/lib/dbt/store";
import type { Inspect } from "./resource-view";
import { SqlText } from "./sql-text";
import { Button, useCopy } from "./ui";

const SPLIT_X = "strand.compile.splitX";
const SPLIT_Y = "strand.compile.splitY";

function clampSplit(value: number) {
  return Math.min(0.82, Math.max(0.18, value));
}

function readSplit(key: string, fallback: number) {
  try {
    const next = Number(localStorage.getItem(key));
    if (Number.isFinite(next)) return clampSplit(next);
  } catch {
    /* private mode */
  }
  return fallback;
}

function useSplit(key: string, fallback: number) {
  const [value, setValue] = useState(fallback);
  useEffect(() => {
    setValue(readSplit(key, fallback));
  }, [key, fallback]);
  const update = (next: number) => {
    const clamped = clampSplit(next);
    setValue(clamped);
    try {
      localStorage.setItem(key, String(clamped));
    } catch {
      /* private mode */
    }
  };
  return [value, update] as const;
}

function Splitter({
  orientation,
  label,
  value,
  onChange,
  reset,
}: {
  orientation: "vertical" | "horizontal";
  label: string;
  value: number;
  onChange: (next: number) => void;
  reset: number;
}) {
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const handle = event.currentTarget;
    const parent = handle.parentElement;
    if (!parent) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    const bounds = parent.getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      const ratio =
        orientation === "vertical" ? (ev.clientX - bounds.left) / bounds.width : (ev.clientY - bounds.top) / bounds.height;
      onChange(ratio);
    };
    const end = (ev: PointerEvent) => {
      if (handle.hasPointerCapture(ev.pointerId)) handle.releasePointerCapture(ev.pointerId);
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };

  return (
    <div
      role="separator"
      aria-orientation={orientation}
      aria-valuemin={18}
      aria-valuemax={82}
      aria-valuenow={Math.round(value * 100)}
      aria-label={label}
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      onPointerDown={onPointerDown}
      onDoubleClick={() => onChange(reset)}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 0.08 : 0.02;
        const grow = orientation === "vertical" ? event.key === "ArrowRight" : event.key === "ArrowDown";
        const shrink = orientation === "vertical" ? event.key === "ArrowLeft" : event.key === "ArrowUp";
        if (!grow && !shrink) return;
        event.preventDefault();
        onChange(value + (grow ? step : -step));
      }}
      className={
        orientation === "vertical"
          ? "group relative z-10 hidden w-3 shrink-0 cursor-col-resize touch-none items-stretch justify-center md:flex"
          : "group relative z-10 hidden h-3 shrink-0 cursor-row-resize touch-none items-stretch justify-center md:flex"
      }
    >
      <span
        aria-hidden
        className={
          orientation === "vertical"
            ? "w-px bg-border transition-[width,background-color] group-hover:w-0.5 group-hover:bg-line group-focus-visible:bg-accent"
            : "h-px w-full self-center bg-border transition-[height,background-color] group-hover:h-0.5 group-hover:bg-line group-focus-visible:bg-accent"
        }
      />
    </div>
  );
}

export function CompileView({ onInspect }: { onInspect?: (item: Inspect | null) => void }) {
  const project = useStrand((s) => s.project);
  const settings = useStrand((s) => s.settings);
  const selected = useStrand((s) => s.selected);
  const updateSql = useStrand((s) => s.updateSql);
  const model = project.models.find((item) => item.name === selected) ?? project.models[0] ?? null;
  const compiled = useMemo(
    () => (model ? compileModel(model.name, project, settings) : null),
    [model, project, settings],
  );
  const { copied, copy } = useCopy();
  const [splitX, setSplitX] = useSplit(SPLIT_X, 0.42);
  const [splitY, setSplitY] = useSplit(SPLIT_Y, 0.58);
  const showNotes = compiled ? compiled.warnings.length > 0 : false;

  if (!model || !compiled) {
    return <p className="p-6 text-muted">Add a model to compile it.</p>;
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-col md:h-full">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <p className="text-sm text-muted">
            {LAYER_LABEL[inferLayer(model.name)]} · {compiled.config.materialized}
            {compiled.config.uniqueKey ? ` · ${compiled.config.uniqueKey}` : ""}
          </p>
          <h1 className="truncate font-mono text-lg font-medium tracking-tight">{model.name}</h1>
          {model.unloaded ? (
            <p className="mt-1 max-w-xl text-sm text-muted">This model is listed so you can find it. Its SQL was not loaded.</p>
          ) : null}
        </div>
        <p className="max-w-xl text-sm text-subtle">
          {compiled.sawIncremental
            ? settings.incremental
              ? "Incremental branch is included."
              : "Incremental branch is omitted. Turn the switch on to keep it."
            : "Jinja is resolved against this project, then the warehouse SQL is what remains."}
        </p>
      </div>
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row"
        style={{ ["--split-x" as string]: `${splitX * 100}%`, ["--split-y" as string]: `${splitY * 100}%` }}
      >
        <section className="flex min-h-80 min-w-0 flex-col overflow-hidden border-b border-border md:h-full md:min-h-0 md:w-[var(--split-x)] md:shrink-0 md:border-b-0">
          <div className="flex h-12 items-center justify-between px-4">
            <h2 className="text-sm text-muted">Model SQL</h2>
          </div>
          <textarea
            value={model.sql}
            onChange={(event) => updateSql(model.name, event.target.value)}
            readOnly={isReadOnlyProject(project)}
            spellCheck={false}
            aria-label={`${model.name} SQL`}
            className="min-h-80 w-full flex-1 resize-none bg-bg px-4 pb-6 font-mono text-base leading-relaxed text-fg outline-none read-only:text-muted md:min-h-0 md:text-sm"
          />
        </section>
        <Splitter orientation="vertical" label="Resize model SQL and compiled SQL" value={splitX} onChange={setSplitX} reset={0.42} />
        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div className={showNotes ? "flex min-h-48 min-w-0 flex-col md:h-[var(--split-y)] md:min-h-0 md:shrink-0" : "flex min-h-64 min-w-0 flex-1 flex-col md:min-h-0"}>
            <div className="flex h-12 items-center justify-between gap-2 px-4">
              <h2 className="text-sm text-muted">Compiled SQL</h2>
              <Button variant="ghost" onClick={() => void copy("sql", compiled.sql)}>
                {copied === "sql" ? "Copied" : "Copy"}
              </Button>
            </div>
            <div className="min-h-40 flex-1 overflow-auto md:min-h-0">
              <SqlText sql={compiled.sql || "-- nothing compiled"} label="Compiled SQL" />
            </div>
          </div>
          {showNotes ? (
            <>
              <Splitter orientation="horizontal" label="Resize compiled SQL and notes" value={splitY} onChange={setSplitY} reset={0.58} />
              <div className="flex min-h-40 min-w-0 flex-1 flex-col overflow-hidden border-t border-border md:min-h-0 md:border-t-0">
                <div className="flex h-8 shrink-0 items-center px-4">
                  <h2 className="text-sm text-muted">Notes</h2>
                </div>
                <CompileNotes warnings={compiled.warnings} pane onInspect={onInspect} />
              </div>
            </>
          ) : null}
        </section>
      </div>
    </div>
  );
}

const LINK_RE =
  /\[\[(model|source|macro|doc):([^\]]+)\]\]|ref\(\s*['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?\s*\)|source\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)|doc\(\s*['"]([^'"]+)['"]\s*\)|\b([A-Za-z_][\w.]*)\s*(?=\()/g;

const BUILTIN_CALL = new Set([
  "ref",
  "source",
  "var",
  "config",
  "doc",
  "this",
  "env_var",
  "adapter",
  "log",
  "return",
  "exceptions",
  "api",
  "is_incremental",
  "namespace",
]);

function findMacro(project: Project, name: string) {
  const short = name.split(".").pop()?.toLowerCase() ?? name.toLowerCase();
  return project.macros?.find((macro) => macro.name.toLowerCase() === short || `${macro.package ?? ""}.${macro.name}`.toLowerCase() === name.toLowerCase());
}

function NoteText({
  text,
  project,
  onModel,
  onInspect,
  mono = false,
}: {
  text: string;
  project: Project;
  onModel: (name: string) => void;
  onInspect?: (item: Inspect) => void;
  mono?: boolean;
}) {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(LINK_RE)) {
    const index = match.index ?? 0;
    if (index > last) nodes.push(text.slice(last, index));
    const tokenKind = match[1];
    const tokenId = match[2];
    const refPkg = match[4] ? match[3] : "";
    const refModel = match[4] || match[3];
    const sourceName = match[5];
    const sourceTable = match[6];
    const docName = match[7];
    const callName = match[8];
    let button: ReactNode = match[0];
    if (tokenKind === "model" && project.models.some((model) => model.name === tokenId)) {
      button = (
        <button type="button" className="font-mono text-fg underline decoration-border underline-offset-2 hover:decoration-fg" onClick={() => onModel(tokenId)}>
          {tokenId}
        </button>
      );
    } else if (tokenKind === "source") {
      const [source, ...rest] = tokenId.split(".");
      const table = rest.join(".");
      if (source && table && project.sources.some((item) => item.source === source && item.table === table)) {
        button = (
          <button
            type="button"
            className="font-mono text-fg underline decoration-border underline-offset-2 hover:decoration-fg"
            onClick={() => onInspect?.({ kind: "source", source, table })}
          >
            {tokenId}
          </button>
        );
      } else button = tokenId;
    } else if (tokenKind === "macro") {
      const macro = findMacro(project, tokenId);
      button = macro ? (
        <button
          type="button"
          className="font-mono text-fg underline decoration-border underline-offset-2 hover:decoration-fg"
          onClick={() => onInspect?.({ kind: "macro", name: macro.name, ...(macro.package ? { package: macro.package } : {}) })}
        >
          {tokenId}
        </button>
      ) : (
        tokenId
      );
    } else if (tokenKind === "doc" && project.docs?.some((doc) => doc.name === tokenId)) {
      button = (
        <button
          type="button"
          className="font-mono text-fg underline decoration-border underline-offset-2 hover:decoration-fg"
          onClick={() => onInspect?.({ kind: "doc", name: tokenId })}
        >
          {tokenId}
        </button>
      );
    } else if (tokenKind) {
      button = tokenId;
    } else if (refModel && project.models.some((model) => model.name === refModel)) {
      button = (
        <button type="button" className="underline decoration-border underline-offset-2 hover:decoration-fg" onClick={() => onModel(refModel)}>
          {match[0]}
        </button>
      );
    } else if (sourceName && sourceTable && project.sources.some((item) => item.source === sourceName && item.table === sourceTable)) {
      button = (
        <button
          type="button"
          className="underline decoration-border underline-offset-2 hover:decoration-fg"
          onClick={() => onInspect?.({ kind: "source", source: sourceName, table: sourceTable })}
        >
          {match[0]}
        </button>
      );
    } else if (docName && project.docs?.some((doc) => doc.name === docName)) {
      button = (
        <button
          type="button"
          className="underline decoration-border underline-offset-2 hover:decoration-fg"
          onClick={() => onInspect?.({ kind: "doc", name: docName })}
        >
          {match[0]}
        </button>
      );
    } else if (callName && !BUILTIN_CALL.has(callName.split(".")[0] ?? callName)) {
      const macro = findMacro(project, callName);
      if (macro) {
        button = (
          <button
            type="button"
            className="underline decoration-border underline-offset-2 hover:decoration-fg"
            onClick={() => onInspect?.({ kind: "macro", name: macro.name, ...(macro.package ? { package: macro.package } : {}) })}
          >
            {callName}
          </button>
        );
      }
    }
    if (refPkg && refModel && !project.models.some((model) => model.name === refModel)) button = match[0];
    nodes.push(button);
    last = index + match[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return <span className={mono ? "font-mono text-xs leading-relaxed text-fg" : undefined}>{nodes}</span>;
}

export function CompileNotes({
  warnings,
  pane = false,
  onInspect,
}: {
  warnings: string[];
  pane?: boolean;
  onInspect?: (item: Inspect | null) => void;
}) {
  const project = useStrand((s) => s.project);
  const setSelected = useStrand((s) => s.setSelected);
  const setTab = useStrand((s) => s.setTab);
  if (!warnings.length) return null;
  const openModel = (name: string) => {
    setSelected(name);
    setTab("compile");
  };
  return (
    <ul className={pane ? "min-h-0 flex-1 overflow-auto px-4 py-1 text-sm text-muted" : "mt-3 space-y-3 text-sm text-muted"}>
      {warnings.map((warning) => {
        const note = splitCompileNote(warning);
        return (
          <li key={warning} className={pane ? "border-b border-border py-2 last:border-b-0" : ""}>
            {note.jinja ? (
              <p>
                <NoteText text={note.jinja} project={project} onModel={openModel} onInspect={onInspect} mono />
              </p>
            ) : null}
            <p className={note.jinja ? "mt-1 leading-relaxed" : "leading-relaxed"}>
              <NoteText text={note.message} project={project} onModel={openModel} onInspect={onInspect} />
            </p>
          </li>
        );
      })}
    </ul>
  );
}
