import { useMemo } from "react";
import { compileModel, inferLayer, isReadOnlyProject, LAYER_LABEL, splitCompileNote } from "@/lib/dbt/compile";
import { useStrand } from "@/lib/dbt/store";
import { SqlText } from "./sql-text";
import { Button, useCopy } from "./ui";

export function CompileView() {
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
      <div className="grid min-h-0 min-w-0 flex-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section className="flex min-h-0 min-w-0 flex-col overflow-hidden border-b border-border md:border-r md:border-b-0">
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
        <section className="flex min-h-0 min-w-0 flex-col overflow-hidden">
          <div className="flex h-12 items-center justify-between gap-2 px-4">
            <h2 className="text-sm text-muted">Compiled SQL</h2>
            <Button variant="ghost" onClick={() => void copy("sql", compiled.sql)}>
              {copied === "sql" ? "Copied" : "Copy"}
            </Button>
          </div>
          <div className="min-h-64 flex-1 overflow-auto md:min-h-0">
            <SqlText sql={compiled.sql || "-- nothing compiled"} label="Compiled SQL" />
          </div>
          {compiled.warnings.length ? <CompileNotes warnings={compiled.warnings} pane /> : null}
        </section>
      </div>
    </div>
  );
}

export function CompileNotes({ warnings, pane = false }: { warnings: string[]; pane?: boolean }) {
  if (!warnings.length) return null;
  return (
    <ul className={pane ? "max-h-52 overflow-auto border-t border-border px-4 py-1 text-sm text-muted" : "mt-3 space-y-3 text-sm text-muted"}>
      {warnings.map((warning) => {
        const note = splitCompileNote(warning);
        return (
          <li key={warning} className={pane ? "border-b border-border py-2 last:border-b-0" : ""}>
            {note.jinja ? <p className="font-mono text-xs leading-relaxed text-fg">{note.jinja}</p> : null}
            <p className={note.jinja ? "mt-1 leading-relaxed" : "leading-relaxed"}>{note.message}</p>
          </li>
        );
      })}
    </ul>
  );
}
