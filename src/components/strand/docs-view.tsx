import { useMemo } from "react";
import { documentModel, toMarkdown } from "@/lib/dbt/analyze";
import { compileModel, isReadOnlyProject } from "@/lib/dbt/compile";
import { lineageIntro } from "@/lib/dbt/lineage";
import { useStrand } from "@/lib/dbt/store";
import { CompileNotes } from "./compile-view";
import type { Inspect } from "./resource-view";
import { Button, controlClass, cx, useCopy } from "./ui";

function saveMarkdown(name: string, markdown: string) {
  const blob = new Blob([markdown], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function DocsView({ onInspect }: { onInspect?: (item: Inspect | null) => void }) {
  const project = useStrand((s) => s.project);
  const settings = useStrand((s) => s.settings);
  const selected = useStrand((s) => s.selected);
  const updateDescription = useStrand((s) => s.updateDescription);
  const setSelected = useStrand((s) => s.setSelected);
  const setTab = useStrand((s) => s.setTab);
  const model = project.models.find((item) => item.name === selected) ?? project.models[0] ?? null;
  const compiled = useMemo(
    () => (model ? compileModel(model.name, project, settings) : null),
    [model, project, settings],
  );
  const doc = useMemo(
    () => (model && compiled ? documentModel(model.name, model.description, compiled, project) : null),
    [model, compiled, project],
  );
  const markdown = useMemo(() => (doc && compiled ? toMarkdown(doc, compiled.sql) : ""), [doc, compiled]);
  const fileName = `${(doc?.name ?? model?.name ?? "model").replace(/[^\w.-]+/g, "_")}.md`;
  const { copied, copy } = useCopy();

  if (!model || !compiled || !doc) {
    return <p className="p-6 text-muted">Add a model to document it.</p>;
  }

  const finalColumns = doc.blocks[doc.blocks.length - 1]?.columns ?? [];

  return (
    <article className="mx-auto w-full max-w-3xl px-4 py-6 md:px-8 md:py-8">
      <p className="text-sm text-muted">
        {doc.layer} · {doc.materialized}
        {doc.tags.length ? ` · ${doc.tags.join(", ")}` : ""}
      </p>
      <div className="mt-1 flex flex-wrap items-start justify-between gap-3">
        <h1 className="font-mono text-xl font-medium tracking-tight text-balance">{doc.name}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => saveMarkdown(fileName, markdown)}
            className="inline-flex h-11 items-center justify-center rounded-sm bg-accent px-3 font-mono text-sm font-medium text-accent-fg hover:opacity-90"
          >
            {fileName}
          </button>
          <Button variant="quiet" onClick={() => void copy("md", markdown)}>
            {copied === "md" ? "Copied" : "Copy markdown"}
          </Button>
        </div>
      </div>
      <label className="mt-4 block">
        <span className="text-sm text-muted">Author note</span>
        <textarea
          value={model.description}
          onChange={(event) => updateDescription(model.name, event.target.value)}
          readOnly={isReadOnlyProject(project)}
          rows={2}
          placeholder="What this model is for."
          className={cx(controlClass, "mt-1 h-auto py-3 leading-normal read-only:text-muted")}
        />
      </label>
      <p className="mt-4 text-pretty text-base leading-relaxed">{doc.narrative}</p>
      <p className="mt-3 font-mono text-sm break-all text-muted">{doc.relation}</p>

      <h2 className="mt-8 text-lg font-medium tracking-tight">Grain</h2>
      <p className="mt-2 text-pretty leading-relaxed text-muted">{doc.grain}</p>
      {doc.incremental ? <p className="mt-2 text-pretty leading-relaxed text-muted">{doc.incremental}</p> : null}

      <h2 className="mt-8 text-lg font-medium tracking-tight">Lineage</h2>
      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        <div>
          <h3 className="text-sm text-subtle">Reads</h3>
          <ul className="mt-2">
            {doc.upstream.length === 0 ? <li className="text-sm text-muted">Nothing referenced.</li> : null}
            {doc.upstream.map((item) => (
              <li key={item.id}>
                {item.kind === "model" ? (
                  <button
                    type="button"
                    className="h-11 font-mono text-sm text-fg underline-offset-4 hover:underline"
                    onClick={() => {
                      setSelected(item.id);
                      setTab("docs");
                    }}
                  >
                    {item.label}
                  </button>
                ) : (
                  <span className="inline-flex min-h-11 items-center font-mono text-sm text-muted">{item.label}</span>
                )}
                {item.detail ? <p className="pb-2 text-pretty text-sm leading-relaxed text-subtle">{item.detail}</p> : null}
              </li>
            ))}
          </ul>
        </div>
        <div>
          <h3 className="text-sm text-subtle">Feeds</h3>
          <ul className="mt-2">
            {doc.downstream.length === 0 ? <li className="text-sm text-muted">No downstream model in this project.</li> : null}
            {doc.downstream.map((name) => (
              <li key={name}>
                <button
                  type="button"
                  className="h-11 font-mono text-sm text-fg underline-offset-4 hover:underline"
                  onClick={() => setSelected(name)}
                >
                  {name}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <h2 className="mt-8 text-lg font-medium tracking-tight">Full lineage</h2>
      <p className="mt-2 text-pretty leading-relaxed text-muted">{lineageIntro(doc.path)}</p>
      <ol className="mt-3 space-y-2">
        {doc.path.map((step) => (
          <li
            key={step.id}
            className={cx("rounded-sm border px-3 py-3", step.place === "focus" ? "border-accent bg-surface-2" : "border-border")}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              {step.kind === "model" ? (
                <button
                  type="button"
                  className="h-11 font-mono text-sm text-fg underline-offset-4 hover:underline"
                  onClick={() => setSelected(step.id)}
                >
                  {step.label}
                </button>
              ) : (
                <span className="inline-flex h-11 items-center font-mono text-sm text-fg">{step.label}</span>
              )}
              <span className="text-sm text-subtle">
                {step.place === "focus"
                  ? "Selected"
                  : step.place === "downstream"
                    ? "Downstream"
                    : step.kind === "package"
                      ? "Other project"
                      : step.kind === "source"
                        ? "Source"
                        : "Upstream"}
              </span>
            </div>
            <p className="text-pretty text-sm text-muted">{step.summary}</p>
          </li>
        ))}
      </ol>

      <h2 className="mt-8 text-lg font-medium tracking-tight">Columns</h2>
      <p className="mt-2 text-sm text-subtle">Final select{doc.ctes.length ? `, after ${doc.ctes.join(", ")}` : ""}.</p>
      <ul className="mt-3 divide-y divide-border border-y border-border">
        {finalColumns.map((column, index) => (
          <li key={`${column.name}-${index}`} className="py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-mono text-sm text-fg">{column.name}</span>
              {column.notes.length ? <span className="text-sm text-subtle">{column.notes.join(" · ")}</span> : null}
            </div>
            {column.description ? <p className="mt-1 text-pretty text-sm text-muted">{column.description}</p> : null}
            <p className="mt-1 font-mono text-sm break-words text-muted">{column.expression}</p>
          </li>
        ))}
        {finalColumns.length === 0 ? <li className="py-3 text-sm text-muted">No select list detected.</li> : null}
      </ul>
      {doc.yamlColumns.some(
        (column) => !finalColumns.some((item) => item.name.toLowerCase() === column.name.toLowerCase() && item.description),
      ) ? (
        <ul className="mt-3 space-y-2">
          {doc.yamlColumns
            .filter(
              (column) =>
                !finalColumns.some((item) => item.name.toLowerCase() === column.name.toLowerCase() && item.description),
            )
            .map((column) => (
              <li key={column.name}>
                <span className="font-mono text-sm text-fg">{column.name}</span>
                <p className="text-pretty text-sm text-muted">{column.description}</p>
              </li>
            ))}
        </ul>
      ) : null}

      <h2 className="mt-8 text-lg font-medium tracking-tight">Jinja</h2>
      {doc.jinja.length === 0 ? (
        <p className="mt-2 text-sm text-muted">No Jinja in this model. The SQL is compiled as written.</p>
      ) : (
        <ol className="mt-3 space-y-3">
          {doc.jinja.map((note, index) => (
            <li key={`${note.title}-${index}`} className="border-l border-border pl-3">
              <p className="text-sm font-medium text-fg">{note.title}</p>
              {note.code ? <p className="mt-1 font-mono text-sm break-words text-muted">{note.code}</p> : null}
              <p className="mt-1 text-pretty text-sm leading-relaxed text-muted">{note.note}</p>
            </li>
          ))}
        </ol>
      )}

      <h2 className="mt-8 text-lg font-medium tracking-tight">Transformation steps</h2>
      <ol className="mt-3 space-y-4">
        {doc.steps.map((step, index) => (
          <li key={`${step.title}-${index}`} className="flex gap-3">
            <span className="w-6 shrink-0 font-mono text-sm text-subtle">{index + 1}</span>
            <div className="min-w-0">
              <p className="text-sm font-medium text-fg">{step.title}</p>
              <p className="mt-1 text-pretty text-sm leading-relaxed text-muted">{step.detail}</p>
            </div>
          </li>
        ))}
        {doc.steps.length === 0 ? <li className="text-sm text-muted">No transformation steps were parsed from the compiled SQL.</li> : null}
      </ol>

      {doc.checks.length ? (
        <>
          <h2 className="mt-8 text-lg font-medium tracking-tight">Worth testing</h2>
          <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-muted">
            {doc.checks.map((check) => (
              <li key={check}>{check}</li>
            ))}
          </ul>
        </>
      ) : null}

      {doc.warnings.length ? (
        <>
          <h2 className="mt-8 text-lg font-medium tracking-tight">Compile notes</h2>
          <CompileNotes warnings={doc.warnings} onInspect={onInspect} />
        </>
      ) : null}

      <p className="mt-10 text-sm text-subtle">
        This is a dbt Jinja subset: config, ref, source, var, this, target, is_incremental, if / for / set, and
        dbt_utils.generate_surrogate_key. It does not run the warehouse or a full dbt project.
      </p>
    </article>
  );
}
