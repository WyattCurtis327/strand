import { useEffect, useState } from "react";
import type { Dialect } from "@/lib/dbt/compile";
import { useStrand, type TabId } from "@/lib/dbt/store";
import { CompileView } from "./compile-view";
import { DocsView } from "./docs-view";
import { LineageView } from "./lineage-view";
import { Rail } from "./rail";
import { ResourceView, type Inspect } from "./resource-view";
import { Button, controlClass, cx } from "./ui";

const TABS: { id: TabId; label: string }[] = [
  { id: "compile", label: "Compile" },
  { id: "lineage", label: "Lineage" },
  { id: "docs", label: "Document" },
];

const DIALECTS: Dialect[] = ["databricks", "snowflake", "bigquery", "postgres"];

export function StrandApp() {
  const tab = useStrand((s) => s.tab);
  const setTab = useStrand((s) => s.setTab);
  const settings = useStrand((s) => s.settings);
  const updateSettings = useStrand((s) => s.updateSettings);
  const project = useStrand((s) => s.project);
  const selected = useStrand((s) => s.selected);
  const setSelected = useStrand((s) => s.setSelected);
  const setHydrated = useStrand((s) => s.setHydrated);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [tallRail, setTallRail] = useState(true);
  const [wideRail, setWideRail] = useState(false);
  const [inspect, setInspect] = useState<Inspect | null>(null);

  useEffect(() => {
    void Promise.resolve(useStrand.persist.rehydrate()).finally(() => setHydrated(true));
  }, [setHydrated]);

  useEffect(() => {
    if (selected && !project.models.some((model) => model.name === selected) && project.models[0]) {
      setSelected(project.models[0].name);
    }
  }, [project.models, selected, setSelected]);

  return (
    <div
      className={cx(
        "grid h-dvh min-h-0 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] bg-bg text-fg",
        wideRail ? "md:grid-cols-[42rem_minmax(0,1fr)]" : "md:grid-cols-[24rem_minmax(0,1fr)]",
      )}
    >
      <header
        className={cx(
          "min-w-0 border-b border-border md:row-start-1",
          tallRail ? "md:col-start-2" : "md:col-span-2",
        )}
      >
        <div className="flex items-start justify-between gap-3 px-4 pt-4">
          <div className="min-w-0">
            <div className="flex items-center gap-3">
              <span aria-hidden className="flex items-center gap-1 text-accent">
                <span className="size-2 rounded-full bg-fg" />
                <span className="h-px w-4 bg-line" />
                <span className="size-2 rounded-full bg-fg" />
              </span>
              <h1 className="text-lg font-semibold tracking-tight">Strand</h1>
            </div>
            <p className="mt-1 max-w-xl text-pretty text-sm text-muted">
              Compile dbt SQL, trace lineage, and write down what the model changes.
            </p>
            {project.reference ? (
              <p className="mt-1 max-w-xl truncate font-mono text-sm text-subtle">
                {project.reference.href ? (
                  <a href={project.reference.href} target="_blank" rel="noreferrer" className="underline-offset-4 hover:underline">
                    {project.reference.label}
                  </a>
                ) : (
                  project.reference.label
                )}
              </p>
            ) : null}
          </div>
          <Button className="md:hidden" onClick={() => setModelsOpen(true)}>
            Project
          </Button>
        </div>
        <div className="mt-3 flex gap-1 overflow-x-auto px-2" role="tablist" aria-label="Workspace">
          {TABS.map((item) => {
            const active = !inspect && tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setInspect(null);
                  setTab(item.id);
                }}
                className={cx(
                  "h-11 shrink-0 rounded-sm px-3 text-sm font-medium",
                  active ? "bg-surface-2 text-fg" : "text-muted hover:text-fg",
                )}
              >
                {item.label}
              </button>
            );
          })}
        </div>
        <div className="grid grid-cols-2 gap-2 px-4 py-3 sm:grid-cols-3 lg:grid-cols-5">
          <label className="min-w-0">
            <span className="text-sm text-muted">Dialect</span>
            <select
              value={settings.dialect}
              onChange={(event) => updateSettings({ dialect: event.target.value as Dialect })}
              className={cx(controlClass, "mt-1")}
            >
              {DIALECTS.map((dialect) => (
                <option key={dialect} value={dialect}>
                  {dialect}
                </option>
              ))}
            </select>
          </label>
          <label className="min-w-0">
            <span className="text-sm text-muted">Target</span>
            <input
              value={settings.targetName}
              onChange={(event) => updateSettings({ targetName: event.target.value })}
              className={cx(controlClass, "mt-1 font-mono")}
              aria-label="Target name"
            />
          </label>
          <label className="min-w-0">
            <span className="text-sm text-muted">Database</span>
            <input
              value={settings.database}
              onChange={(event) => updateSettings({ database: event.target.value })}
              className={cx(controlClass, "mt-1 font-mono")}
              aria-label="Database"
            />
          </label>
          <label className="min-w-0">
            <span className="text-sm text-muted">Schema</span>
            <input
              value={settings.schema}
              onChange={(event) => updateSettings({ schema: event.target.value })}
              className={cx(controlClass, "mt-1 font-mono")}
              aria-label="Schema"
            />
          </label>
          <div className="col-span-2 flex items-end sm:col-span-1 lg:col-span-1">
            <button
              type="button"
              role="switch"
              aria-checked={settings.incremental}
              onClick={() => updateSettings({ incremental: !settings.incremental })}
              className="flex h-11 w-full items-center justify-between gap-3 rounded-sm border border-border bg-surface-2 px-3 text-sm"
            >
              <span>Incremental</span>
              <span
                className={cx(
                  "relative h-5 w-9 shrink-0 rounded-full border border-border",
                  settings.incremental ? "bg-accent" : "bg-bg",
                )}
              >
                <span
                  className={cx(
                    "switch-knob absolute top-0.5 left-0.5 size-4 rounded-full",
                    settings.incremental ? "translate-x-4 bg-accent-fg" : "bg-fg",
                  )}
                />
              </span>
            </button>
          </div>
        </div>
        <div className="border-t border-border px-4 py-3 md:hidden">
          <label>
            <span className="text-sm text-muted">Model</span>
            <select
              value={project.models.some((model) => model.name === selected) ? selected : (project.models[0]?.name ?? "")}
              onChange={(event) => setSelected(event.target.value)}
              className={cx(controlClass, "mt-1 font-mono")}
            >
              {project.models.map((model) => (
                <option key={model.name} value={model.name}>
                  {model.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </header>
      <Rail
        open={modelsOpen}
        tall={tallRail}
        wide={wideRail}
        onToggleTall={() => setTallRail((value) => !value)}
        onToggleWide={() => setWideRail((value) => !value)}
        onClose={() => setModelsOpen(false)}
        inspect={inspect}
        onInspect={setInspect}
      />
      <main className="min-h-0 min-w-0 overflow-auto md:col-start-2 md:row-start-2">
          {inspect ? <ResourceView item={inspect} /> : null}
          {!inspect && tab === "compile" ? <CompileView onInspect={setInspect} /> : null}
          {!inspect && tab === "lineage" ? <LineageView /> : null}
          {!inspect && tab === "docs" ? <DocsView onInspect={setInspect} /> : null}
        </main>
    </div>
  );
}
