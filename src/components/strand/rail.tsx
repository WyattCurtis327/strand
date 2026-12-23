import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, UnfoldHorizontal, UnfoldVertical } from "lucide-react";
import { inferLayer, isReadOnlyProject, LAYER_LABEL, type ModelDef, type Project, type SourceDef } from "@/lib/dbt/compile";
import {
  directoryPermission,
  loadGithubProject,
  projectFromFiles,
  readChosenFiles,
  readDirectory,
  recalledDirectory,
  rememberDirectory,
  type DirectoryEntry,
  type LoadProgress,
} from "@/lib/dbt/project-import";
import { useStrand } from "@/lib/dbt/store";
import { Button, controlClass, cx } from "./ui";

export function Rail({
  open,
  onClose,
  tall,
  wide,
  onToggleTall,
  onToggleWide,
}: {
  open: boolean;
  onClose: () => void;
  tall: boolean;
  wide: boolean;
  onToggleTall: () => void;
  onToggleWide: () => void;
}) {
  const project = useStrand((s) => s.project);
  const selected = useStrand((s) => s.selected);
  const setSelected = useStrand((s) => s.setSelected);
  const setTab = useStrand((s) => s.setTab);
  const renameProject = useStrand((s) => s.renameProject);
  const addModel = useStrand((s) => s.addModel);
  const deleteModel = useStrand((s) => s.deleteModel);
  const importModels = useStrand((s) => s.importModels);
  const loadProject = useStrand((s) => s.loadProject);
  const settings = useStrand((s) => s.settings);
  const reset = useStrand((s) => s.reset);
  const updateVar = useStrand((s) => s.updateVar);
  const addVar = useStrand((s) => s.addVar);
  const removeVar = useStrand((s) => s.removeVar);
  const addSource = useStrand((s) => s.addSource);
  const removeSource = useStrand((s) => s.removeSource);
  const setEnv = useStrand((s) => s.setEnv);

  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [sourceDraft, setSourceDraft] = useState({ source: "erp", table: "", schema: "bronze_erp" });
  const fileRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const [locator, setLocator] = useState("");
  const [branch, setBranch] = useState("");
  const [loadStatus, setLoadStatus] = useState<string | null>(null);
  const [loadIssues, setLoadIssues] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<LoadProgress | null>(null);
  const progressAt = useRef(0);
  const keepOnLoad = useRef(false);
  const needle = query.trim().toLowerCase();
  const models = project.models.filter((model) => {
    if (!needle) return true;
    return model.name.toLowerCase().includes(needle) || (model.folder ?? "").toLowerCase().includes(needle);
  });
  const readOnly = isReadOnlyProject(project);
  const [projectOpen, setProjectOpen] = useState(() => !readOnly);
  const [referenceOpen, setReferenceOpen] = useState(() => !readOnly);
  const [showModels, setShowModels] = useState(true);
  const [showStructure, setShowStructure] = useState(false);
  const [showSources, setShowSources] = useState(false);
  const [showVars, setShowVars] = useState(false);
  const [showEnv, setShowEnv] = useState(false);
  const [envDraft, setEnvDraft] = useState("");
  const [openSource, setOpenSource] = useState<string | null>(null);

  function choose(name: string) {
    setSelected(name);
    onClose();
  }

  function report(next: LoadProgress) {
    const now = Date.now();
    const finished = next.total > 0 && next.done >= next.total;
    if (!finished && now - progressAt.current < 80) return;
    progressAt.current = now;
    setProgress(next);
  }

  function applyLoaded(loaded: Awaited<ReturnType<typeof loadGithubProject>>, keepPlace = false) {
    const currentEnv = settings.env ?? [];
    const known = new Set(loaded.envKeys);
    const env = [
      ...loaded.envKeys.map((key) => ({
        key,
        value: currentEnv.find((row) => row.key === key)?.value ?? "",
      })),
      ...(keepPlace ? currentEnv.filter((row) => row.key && !known.has(row.key)) : []),
    ];
    loadProject(loaded.project, { database: loaded.database, schema: loaded.schema, env }, keepPlace);
    setLoadIssues(loaded.issues);
    const total = loaded.project.models.length;
    const withSql = loaded.project.models.filter((model) => !model.unloaded).length;
    setLoadStatus(
      withSql === total
        ? `Loaded ${total} model${total === 1 ? "" : "s"} from ${loaded.project.name}.`
        : `Loaded SQL for ${withSql} of ${total} models from ${loaded.project.name}.`,
    );
  }

  async function onFolder(list: FileList | null) {
    if (!list?.length) return;
    setLoading(true);
    setLoadStatus(null);
    setLoadIssues([]);
    setProgress({ done: 0, total: list.length, label: `Reading 0 of ${list.length}…` });
    const keepPlace = keepOnLoad.current;
    keepOnLoad.current = false;
    try {
      const files = await readChosenFiles(list, report);
      const first = [...list].find((file) => (file as File & { webkitRelativePath?: string }).webkitRelativePath);
      const root = (first as File & { webkitRelativePath?: string } | undefined)?.webkitRelativePath?.split("/")[0];
      await finishFolder(files, root || "Local folder", undefined, keepPlace);
    } catch (error) {
      setLoadStatus(error instanceof Error ? error.message : "Could not read that folder.");
    } finally {
      setLoading(false);
      setProgress(null);
    }
  }

  async function finishFolder(files: { path: string; text: string }[], label: string, handleId?: string, keepPlace = false) {
    report({ done: files.length, total: Math.max(files.length, 1), label: "Reading the project…" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const loaded = projectFromFiles(files, { kind: "folder", label, ...(handleId ? { handleId } : {}) });
    if (!loaded.project.models.length && !loaded.project.sources.length) {
      setLoadIssues(loaded.issues);
      setLoadStatus(loaded.issues[0] ?? "No dbt project was found in that folder.");
      return;
    }
    applyLoaded(loaded, keepPlace);
  }

  async function chooseFolder(keepPlace = false) {
    const picker = (
      window as Window & {
        showDirectoryPicker?: (options?: { mode?: "read" }) => Promise<FileSystemDirectoryHandle>;
      }
    ).showDirectoryPicker;
    keepOnLoad.current = keepPlace;
    if (typeof picker !== "function") {
      folderRef.current?.click();
      return;
    }
    let handle: FileSystemDirectoryHandle;
    try {
      handle = await picker({ mode: "read" });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        keepOnLoad.current = false;
        return;
      }
      folderRef.current?.click();
      return;
    }
    keepOnLoad.current = false;
    setLoading(true);
    setLoadStatus(null);
    setLoadIssues([]);
    setProgress({ done: 0, total: 0, label: "Reading the folder…" });
    try {
      const files = await readDirectory(handle as unknown as DirectoryEntry, handle.name, [], report);
      const handleId = await rememberDirectory(handle).catch(() => undefined);
      await finishFolder(files, handle.name, handleId, keepPlace);
    } catch (error) {
      setLoadStatus(error instanceof Error ? error.message : "Could not read that folder.");
    } finally {
      setLoading(false);
      setProgress(null);
    }
  }

  async function reloadProject() {
    const reference = project.reference;
    if (!reference || reference.kind === "sample" || loading) return;
    if (reference.kind === "github") {
      if (!reference.href) {
        setLoadStatus("Load the repository again. Strand does not have its URL.");
        return;
      }
      setLoading(true);
      setLoadStatus(null);
      setLoadIssues([]);
      setProgress({ done: 0, total: 0, label: "Looking up the repository…" });
      try {
        applyLoaded(await loadGithubProject(reference.href, "", report), true);
      } catch (error) {
        setLoadStatus(error instanceof Error ? error.message : "Could not reload that repository.");
      } finally {
        setLoading(false);
        setProgress(null);
      }
      return;
    }
    const handle = reference.handleId ? await recalledDirectory().catch(() => null) : null;
    if (handle && (await directoryPermission(handle).catch(() => false))) {
      setLoading(true);
      setLoadStatus(null);
      setLoadIssues([]);
      setProgress({ done: 0, total: 0, label: "Reading the folder…" });
      try {
        const files = await readDirectory(handle as unknown as DirectoryEntry, handle.name, [], report);
        await finishFolder(files, handle.name, reference.handleId, true);
      } catch (error) {
        setLoadStatus(error instanceof Error ? error.message : "Could not reload that folder.");
      } finally {
        setLoading(false);
        setProgress(null);
      }
      return;
    }
    setLoadStatus("Choose the project folder to reload it.");
    await chooseFolder(true);
  }

  return (
    <aside
      className={cx(
        "z-20 min-h-0 flex-col border-border bg-surface",
        open ? "fixed inset-0 z-30 flex md:static md:inset-auto md:z-auto" : "hidden",
        "md:col-start-1 md:flex md:min-h-0 md:border-r",
        tall ? "md:row-span-2 md:row-start-1" : "md:row-start-2",
      )}
    >
      <div className="border-b border-border">
        <div className="flex items-center gap-2 px-3 py-2">
          <button
            type="button"
            aria-expanded={projectOpen}
            onClick={() => setProjectOpen((value) => !value)}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-sm px-1 text-left text-muted hover:text-fg"
          >
            <ChevronRight
              aria-hidden
              className={cx("size-4 shrink-0 text-subtle transition-transform", projectOpen && "rotate-90")}
              strokeWidth={1.75}
            />
            <span className="shrink-0 text-sm">Project</span>
            {projectOpen ? null : <span className="truncate font-mono text-sm text-fg">{project.name}</span>}
          </button>
          <Button className="hidden shrink-0 md:inline-flex" variant="ghost" aria-pressed={wide} onClick={onToggleWide}>
            <UnfoldHorizontal aria-hidden className="size-4" strokeWidth={1.75} />
            {wide ? "Narrower" : "Wider"}
          </Button>
          <Button className="hidden shrink-0 md:inline-flex" variant="ghost" aria-pressed={tall} onClick={onToggleTall}>
            <UnfoldVertical aria-hidden className="size-4" strokeWidth={1.75} />
            {tall ? "Shorter" : "Full height"}
          </Button>
          <Button className="md:hidden" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
        {projectOpen ? (
          <div className="px-4 pb-3">
            <input
              value={project.name}
              onChange={(event) => renameProject(event.target.value)}
              readOnly={readOnly}
              className={controlClass}
              aria-label="Project name"
            />
          </div>
        ) : null}
      </div>
      <div className="border-b border-border">
        <div className="flex items-center gap-1 pr-2">
          <button
            type="button"
            aria-expanded={referenceOpen}
            onClick={() => setReferenceOpen((value) => !value)}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-4 text-left text-muted hover:text-fg"
          >
            <ChevronRight
              aria-hidden
              className={cx("size-4 shrink-0 text-subtle transition-transform", referenceOpen && "rotate-90")}
              strokeWidth={1.75}
            />
            <span className="shrink-0 text-sm">Reference a dbt project</span>
            {referenceOpen || !project.reference ? null : (
              <span className="truncate font-mono text-sm text-fg">{project.reference.label}</span>
            )}
          </button>
          {project.reference && project.reference.kind !== "sample" ? (
            <Button variant="ghost" disabled={loading} onClick={() => void reloadProject()}>
              {loading ? "Reloading" : "Reload"}
            </Button>
          ) : null}
        </div>
        {progress || loadStatus ? (
          <div className="space-y-2 px-4 pb-3">
            {progress ? <LoadProgressBar progress={progress} /> : null}
            {loadStatus ? (
              <p role="status" className="text-sm text-muted">
                {loadStatus}
              </p>
            ) : null}
          </div>
        ) : null}
        {referenceOpen ? (
          <form
            className="space-y-2 px-4 pb-3"
            onSubmit={(event) => {
              event.preventDefault();
              setLoading(true);
              setLoadStatus(null);
              setLoadIssues([]);
              setProgress({ done: 0, total: 0, label: "Looking up the repository…" });
              void loadGithubProject(locator, branch, report)
                .then((loaded) => applyLoaded(loaded))
                .catch((error: unknown) => {
                  setLoadStatus(error instanceof Error ? error.message : "Could not load that repository.");
                })
                .finally(() => {
                  setLoading(false);
                  setProgress(null);
                });
            }}
          >
            <input
              value={locator}
              onChange={(event) => setLocator(event.target.value)}
              placeholder="owner/repo or github.com URL"
              aria-label="GitHub repository"
              className={cx(controlClass, "font-mono")}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
            <div className="flex gap-2">
              <input
                value={branch}
                onChange={(event) => setBranch(event.target.value)}
                placeholder="branch"
                aria-label="Branch"
                className={cx(controlClass, "min-w-0 flex-1 font-mono")}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
              <Button type="submit" variant="primary" disabled={loading}>
                {loading ? "Loading" : "Load"}
              </Button>
            </div>
            <input
              ref={(node) => {
                folderRef.current = node;
                node?.setAttribute("webkitdirectory", "");
              }}
              type="file"
              multiple
              className="sr-only"
              aria-label="dbt project folder"
              onChange={(event) => {
                void onFolder(event.target.files);
                event.target.value = "";
              }}
            />
            <Button className="w-full" disabled={loading} onClick={() => void chooseFolder()}>
              Choose folder
            </Button>
            <p className="text-sm text-subtle">
              Public repos load in the browser. A local folder is opened read only. Nothing is written back.
            </p>
            {project.reference ? (
              <p className="truncate font-mono text-sm text-muted">
                {project.reference.href ? (
                  <a href={project.reference.href} target="_blank" rel="noreferrer" className="underline-offset-4 hover:underline">
                    {project.reference.label}
                  </a>
                ) : (
                  project.reference.label
                )}
              </p>
            ) : null}
            {loadIssues.length ? (
              <ul className="space-y-1 text-sm text-subtle">
                {loadIssues.slice(0, 4).map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            ) : null}
          </form>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <PaneSection
          title="Structure"
          count={
            project.models.length +
            (project.macros?.length ?? 0) +
            project.sources.length +
            (project.nodes?.length ?? 0) +
            (project.docs?.length ?? 0)
          }
          open={showStructure}
          onToggle={() => setShowStructure((value) => !value)}
        >
          <StructureView project={project} onFilter={setQuery} onChoose={choose} />
        </PaneSection>
        <PaneSection
          title="Models"
          count={project.models.length}
          open={showModels}
          onToggle={() => setShowModels((value) => !value)}
          className={showModels ? "min-h-0 flex-1" : undefined}
        >
          <div className="min-h-0 flex-1 overflow-auto px-3 pb-3">
            <label className="block px-1">
              <span className="sr-only">Search models</span>
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search models"
                className={controlClass}
              />
            </label>
            <ModelTree models={models} selected={selected} filtering={needle.length > 0} onChoose={choose} />
            {readOnly ? (
              <p className="mt-3 px-1 text-sm text-subtle">Read only. Models, sources, and vars stay as they were loaded.</p>
            ) : (
              <form
                className="mt-3 flex gap-2 px-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  const error = addModel(draft);
                  setDraftError(error);
                  if (!error) {
                    setDraft("");
                    setTab("compile");
                    onClose();
                  }
                }}
              >
                <input
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setDraftError(null);
                  }}
                  placeholder="new_model"
                  aria-label="New model name"
                  className={cx(controlClass, "min-w-0 flex-1 font-mono")}
                />
                <Button type="submit" variant="primary">
                  Add
                </Button>
              </form>
            )}
            {draftError ? <p className="mt-2 px-1 text-sm text-muted">{draftError}</p> : null}
            {!readOnly && selected ? (
              <div className="mt-2 px-1">
                {confirming === selected ? (
                  <div className="flex gap-2">
                    <Button variant="quiet" onClick={() => deleteModel(selected)}>
                      Delete {selected}
                    </Button>
                    <Button variant="ghost" onClick={() => setConfirming(null)}>
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <Button variant="ghost" onClick={() => setConfirming(selected)}>
                    Delete model
                  </Button>
                )}
              </div>
            ) : null}
          </div>
        </PaneSection>
        <PaneSection title="Sources" count={project.sources.length} open={showSources} onToggle={() => setShowSources((value) => !value)}>
          <div className="max-h-96 overflow-auto px-3 pb-3">
            <ul>
              {project.sources.map((source) => {
                const key = `${source.source}.${source.table}`;
                const open = openSource === key;
                const described = (source.columns ?? []).filter((column) => column.description.trim());
                return (
                  <li key={key} className="border-b border-border last:border-b-0">
                    <div className="flex items-start gap-2">
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() => setOpenSource(open ? null : key)}
                        className="flex min-w-0 flex-1 items-start gap-2 px-2 py-2 text-left"
                      >
                        <ChevronRight
                          aria-hidden
                          className={cx("mt-0.5 size-4 shrink-0 text-subtle transition-transform", open && "rotate-90")}
                          strokeWidth={1.75}
                        />
                        <span className="min-w-0">
                          <span className="block truncate font-mono text-sm text-fg">{key}</span>
                          <span className="block truncate text-sm text-subtle">
                            {source.database}.{source.schema}
                            {source.identifier ? `.${source.identifier}` : ""}
                          </span>
                          {!open && source.description ? (
                            <span className="mt-1 block text-pretty text-sm leading-relaxed text-muted">{source.description}</span>
                          ) : null}
                        </span>
                      </button>
                      {!readOnly ? (
                        <Button variant="ghost" onClick={() => removeSource(source.source, source.table)} aria-label={`Remove ${source.table}`}>
                          Remove
                        </Button>
                      ) : null}
                    </div>
                    {open ? (
                      <div className="space-y-2 px-8 pb-3">
                        {source.description ? <p className="text-pretty text-sm leading-relaxed text-muted">{source.description}</p> : null}
                        {source.loadedAt ? <p className="text-sm text-subtle">Loaded at {source.loadedAt}.</p> : null}
                        {source.freshness ? <p className="text-sm text-subtle">{source.freshness}.</p> : null}
                        {described.length ? (
                          <ul className="space-y-1">
                            {described.map((column) => (
                              <li key={column.name} className="text-sm">
                                <span className="font-mono text-fg">{column.name}</span>
                                <span className="text-muted"> {column.description}</span>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        {!source.description && !source.loadedAt && !source.freshness && !described.length ? (
                          <p className="text-sm text-subtle">No description in the source YAML.</p>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {!readOnly ? (
              <form
                className="mt-2 grid grid-cols-2 gap-2 px-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  const source: SourceDef = {
                    source: sourceDraft.source.trim(),
                    table: sourceDraft.table.trim(),
                    schema: sourceDraft.schema.trim() || sourceDraft.source.trim(),
                    database: settings.database || "analytics",
                    description: "",
                  };
                  if (!/^[A-Za-z_]\w*$/.test(source.source) || !/^[A-Za-z_]\w*$/.test(source.table)) return;
                  addSource(source);
                  setSourceDraft({ ...sourceDraft, table: "" });
                }}
              >
                <input
                  value={sourceDraft.source}
                  onChange={(event) => setSourceDraft({ ...sourceDraft, source: event.target.value })}
                  aria-label="Source name"
                  placeholder="source"
                  className={cx(controlClass, "font-mono")}
                />
                <input
                  value={sourceDraft.table}
                  onChange={(event) => setSourceDraft({ ...sourceDraft, table: event.target.value })}
                  aria-label="Source table"
                  placeholder="table"
                  className={cx(controlClass, "font-mono")}
                />
                <input
                  value={sourceDraft.schema}
                  onChange={(event) => setSourceDraft({ ...sourceDraft, schema: event.target.value })}
                  aria-label="Source schema"
                  placeholder="schema"
                  className={cx(controlClass, "col-span-2 font-mono")}
                />
                <Button type="submit" className="col-span-2">
                  Add source
                </Button>
              </form>
            ) : null}
          </div>
        </PaneSection>
        <PaneSection title="Vars" count={project.vars.length} open={showVars} onToggle={() => setShowVars((value) => !value)}>
          <div className="max-h-64 overflow-auto px-3 pb-3">
            {readOnly ? (
              <ul className="space-y-1 px-2">
                {project.vars.map((row) => (
                  <li key={row.key} className="truncate font-mono text-sm text-muted">
                    {row.key} = {row.value}
                  </li>
                ))}
                {project.vars.length === 0 ? <li className="text-sm text-subtle">No vars.</li> : null}
              </ul>
            ) : (
              <>
                <ul className="space-y-2 px-1">
                  {project.vars.map((row, index) => (
                    <li key={index} className="flex gap-2">
                      <input
                        value={row.key}
                        onChange={(event) => updateVar(index, { key: event.target.value })}
                        aria-label={`Var ${index + 1} name`}
                        placeholder="name"
                        className={cx(controlClass, "min-w-0 flex-1 font-mono")}
                      />
                      <input
                        value={row.value}
                        onChange={(event) => updateVar(index, { value: event.target.value })}
                        aria-label={`Var ${index + 1} value`}
                        placeholder="value"
                        className={cx(controlClass, "min-w-0 flex-1 font-mono")}
                      />
                      <Button variant="ghost" onClick={() => removeVar(index)} aria-label={`Remove var ${row.key || index + 1}`}>
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>
                <div className="mt-2 px-1">
                  <Button variant="ghost" onClick={addVar}>
                    Add var
                  </Button>
                </div>
              </>
            )}
          </div>
        </PaneSection>
        <PaneSection
          title="Environment"
          count={(settings.env ?? []).length}
          open={showEnv}
          onToggle={() => setShowEnv((value) => !value)}
        >
          <div className="max-h-64 overflow-auto px-3 pb-3">
            <p className="px-1 text-sm text-subtle">Values for env_var(). They stay in this browser and are not written to the project.</p>
            <ul className="mt-2 space-y-2 px-1">
              {(settings.env ?? []).map((row) => (
                <li key={row.key} className="flex gap-2">
                  <span className="flex h-11 min-w-0 flex-1 items-center truncate font-mono text-sm text-muted">{row.key}</span>
                  <input
                    value={row.value}
                    onChange={(event) => setEnv(row.key, event.target.value)}
                    aria-label={`${row.key} value`}
                    placeholder="value"
                    className={cx(controlClass, "min-w-0 flex-1 font-mono")}
                  />
                </li>
              ))}
            </ul>
            {(settings.env ?? []).length === 0 ? <p className="mt-2 px-1 text-sm text-subtle">No env_var() calls were found.</p> : null}
            <form
              className="mt-2 flex gap-2 px-1"
              onSubmit={(event) => {
                event.preventDefault();
                const key = envDraft.trim();
                if (!key) return;
                setEnv(key, "");
                setEnvDraft("");
              }}
            >
              <input
                value={envDraft}
                onChange={(event) => setEnvDraft(event.target.value)}
                aria-label="Environment variable name"
                placeholder="DBT_LANDING_CATALOG"
                className={cx(controlClass, "min-w-0 flex-1 font-mono")}
              />
              <Button type="submit">Add</Button>
            </form>
          </div>
        </PaneSection>
      </div>
      <div className="flex gap-2 border-t border-border p-3">
        <input
          ref={fileRef}
          type="file"
          accept=".sql,text/plain"
          multiple
          className="sr-only"
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            void Promise.all(
              files.map(async (file) => ({
                name: file.name.replace(/\.sql$/i, ""),
                sql: await file.text(),
              })),
            ).then((imported) => {
              importModels(imported);
              onClose();
            });
            event.target.value = "";
          }}
        />
        {!readOnly ? (
          <Button className="flex-1" onClick={() => fileRef.current?.click()}>
            Upload SQL
          </Button>
        ) : null}
        <Button className="flex-1" onClick={reset}>
          Reset sample
        </Button>
      </div>
    </aside>
  );
}

type StructureRow = {
  key: string;
  label: string;
  detail: string;
  filter?: string;
  choose?: string;
  info?: string;
  children?: StructureRow[];
};

function describedLines(description: string, columns?: { name: string; description: string }[]): string {
  const lines: string[] = [];
  const text = description.trim();
  if (text && text !== "SQL was not loaded.") lines.push(text);
  for (const column of columns ?? []) {
    if (column.description.trim()) lines.push(`${column.name} — ${column.description.trim()}`);
  }
  return lines.join("\n");
}

function macroLabel(macro: NonNullable<Project["macros"]>[number]): string {
  const args = macro.params
    .map((param) => (param.defaultSql != null && param.defaultSql.trim() !== "" ? `${param.name}=${param.defaultSql.trim()}` : param.name))
    .join(", ");
  return `${macro.name}(${args})`;
}

function structureGroups(project: Project): { id: string; label: string; hint: string; rows: StructureRow[] }[] {
  const hint = (key: "models" | "macros" | "snapshots" | "seeds" | "tests" | "analyses") => project.layout?.[key]?.join(", ") ?? "";
  const byFolder = new Map<string, ModelDef[]>();
  for (const model of project.models) {
    const folder = model.folder || "(root)";
    const list = byFolder.get(folder) ?? [];
    list.push(model);
    byFolder.set(folder, list);
  }
  const byPackage = new Map<string, NonNullable<Project["macros"]>>();
  for (const macro of project.macros ?? []) {
    const name = macro.package || project.name;
    const list = byPackage.get(name) ?? [];
    list.push(macro);
    byPackage.set(name, list);
  }
  const bySource = new Map<string, SourceDef[]>();
  for (const source of project.sources) {
    const list = bySource.get(source.source) ?? [];
    list.push(source);
    bySource.set(source.source, list);
  }
  const nodes = new Map<string, { name: string; path: string; text?: string }[]>();
  for (const node of project.nodes ?? []) {
    const list = nodes.get(node.kind) ?? [];
    list.push(node);
    nodes.set(node.kind, list);
  }
  const listed = (kind: string): StructureRow[] =>
    (nodes.get(kind) ?? []).map((node) =>
      kind === "analysis"
        ? {
            key: node.path,
            label: node.name,
            detail: "",
            info: [node.path, node.text?.trim() || "SQL was not loaded. Reload the project to read analyses."].join("\n\n"),
          }
        : { key: node.path, label: node.path, detail: "" },
    );
  const groups = [
    {
      id: "models",
      label: "models",
      hint: hint("models"),
      rows: [...byFolder.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([folder, models]) => ({
          key: folder,
          label: folder,
          detail: String(models.length),
          ...(folder !== "(root)" ? { filter: folder } : {}),
          children: models
            .slice()
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((model) => ({
              key: model.name,
              label: model.name,
              detail: model.unloaded ? "not loaded" : "",
              choose: model.name,
              info: describedLines(model.description, model.columns) || (model.unloaded ? "SQL was not loaded." : ""),
            })),
        })),
    },
    {
      id: "macros",
      label: "macros",
      hint: hint("macros"),
      rows: [...byPackage.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([pkg, macros]) => ({
          key: pkg,
          label: pkg,
          detail: String(macros.length),
          children: macros
            .slice()
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((macro) => ({
              key: macro.name,
              label: macroLabel(macro),
              detail: "",
              info: macro.body.trim() || "This macro has an empty body.",
            })),
        })),
    },
    {
      id: "sources",
      label: "sources",
      hint: "",
      rows: [...bySource.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([name, tables]) => ({
          key: name,
          label: name,
          detail: String(tables.length),
          children: tables
            .slice()
            .sort((a, b) => a.table.localeCompare(b.table))
            .map((source) => {
              const place = [source.database, source.schema, source.identifier || source.table].filter(Boolean).join(".");
              const extra = [
                place,
                source.loadedAt ? `Loaded at ${source.loadedAt}.` : "",
                source.freshness ? `${source.freshness}.` : "",
                source.meta && Object.keys(source.meta).length
                  ? `meta: ${Object.entries(source.meta)
                      .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(", ") : String(value)}`)
                      .join("; ")}`
                  : "",
              ].filter(Boolean);
              return {
                key: source.table,
                label: source.table,
                detail: "",
                info: [describedLines(source.description, source.columns), ...extra].filter(Boolean).join("\n"),
              };
            }),
        })),
    },
    { id: "snapshots", label: "snapshots", hint: hint("snapshots"), rows: listed("snapshot") },
    { id: "seeds", label: "seeds", hint: hint("seeds"), rows: listed("seed") },
    { id: "tests", label: "tests", hint: hint("tests"), rows: listed("test") },
    { id: "analyses", label: "analyses", hint: hint("analyses"), rows: listed("analysis") },
    {
      id: "docs",
      label: "docs",
      hint: "",
      rows: (project.docs ?? []).map((doc) => ({
        key: doc.name,
        label: doc.name,
        detail: "",
        info: doc.body.trim() || "This doc block has no text.",
      })),
    },
    {
      id: "packages",
      label: "packages",
      hint: "",
      rows: (project.packages ?? []).map((name) => ({ key: name, label: name, detail: "" })),
    },
  ];
  return groups.filter((group) => group.rows.length > 0);
}

function rowCount(row: StructureRow): number {
  if (row.children?.length) return row.children.length;
  if (/^\d+$/.test(row.detail)) return Number(row.detail);
  return 1;
}

function StructureBranch({
  rows,
  path,
  open,
  onToggle,
  onFilter,
  onChoose,
}: {
  rows: StructureRow[];
  path: string;
  open: Set<string>;
  onToggle: (id: string) => void;
  onFilter: (folder: string) => void;
  onChoose: (name: string) => void;
}) {
  return (
    <ul>
      {rows.map((row) => {
        const id = `${path}/${row.key}`;
        const expanded = open.has(id);
        const canOpen = Boolean(row.info || row.children?.length);
        return (
          <li key={id}>
            <div className="flex min-w-0 items-start gap-1">
              {canOpen ? (
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-label={`${expanded ? "Hide" : "Show"} ${row.label}`}
                  onClick={() => onToggle(id)}
                  className="mt-1.5 shrink-0 text-subtle hover:text-fg"
                >
                  <ChevronRight aria-hidden className={cx("size-4 transition-transform", expanded && "rotate-90")} strokeWidth={1.75} />
                </button>
              ) : (
                <span className="mt-1.5 w-4 shrink-0" />
              )}
              {row.choose || row.filter ? (
                <button
                  type="button"
                  onClick={() => (row.choose ? onChoose(row.choose) : onFilter(row.filter ?? ""))}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-sm px-1 py-1 text-left hover:bg-surface-2"
                >
                  <span className="truncate font-mono text-sm text-fg">{row.label}</span>
                  {row.detail ? <span className="ml-auto shrink-0 text-sm text-subtle">{row.detail}</span> : null}
                </button>
              ) : (
                <button type="button" onClick={() => canOpen && onToggle(id)} className="flex min-w-0 flex-1 items-center gap-2 px-1 py-1 text-left">
                  <span className="truncate font-mono text-sm text-muted">{row.label}</span>
                  {row.detail ? <span className="ml-auto shrink-0 text-sm text-subtle">{row.detail}</span> : null}
                </button>
              )}
            </div>
            {expanded && row.info ? (
              <div className="mb-2 ml-5 max-h-48 overflow-auto whitespace-pre-wrap pr-2 text-sm leading-relaxed text-muted">{row.info}</div>
            ) : null}
            {expanded && row.children?.length ? (
              <div className="ml-4 border-l border-border pl-2">
                <StructureBranch rows={row.children} path={id} open={open} onToggle={onToggle} onFilter={onFilter} onChoose={onChoose} />
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function StructureView({
  project,
  onFilter,
  onChoose,
}: {
  project: Project;
  onFilter: (folder: string) => void;
  onChoose: (name: string) => void;
}) {
  const groups = useMemo(() => structureGroups(project), [project]);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  if (!groups.length) return <p className="px-2 py-3 text-sm text-subtle">Load a dbt project to see how it is laid out.</p>;
  return (
    <ul className="max-h-[32rem] overflow-auto px-3 pb-3">
      {groups.map((group) => {
        const expanded = open.has(group.id);
        return (
          <li key={group.id} className="border-b border-border last:border-b-0">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => toggle(group.id)}
              className="flex min-h-10 w-full items-center gap-2 px-1 text-left"
            >
              <ChevronRight
                aria-hidden
                className={cx("size-4 shrink-0 text-subtle transition-transform", expanded && "rotate-90")}
                strokeWidth={1.75}
              />
              <span className="font-mono text-sm text-fg">{group.label}</span>
              {group.hint ? <span className="truncate text-sm text-subtle">{group.hint}</span> : null}
              <span className="ml-auto shrink-0 text-sm text-subtle">{group.rows.reduce((sum, row) => sum + rowCount(row), 0)}</span>
            </button>
            {expanded ? (
              <div className="pb-2 pl-5">
                <StructureBranch rows={group.rows} path={group.id} open={open} onToggle={toggle} onFilter={onFilter} onChoose={onChoose} />
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function LoadProgressBar({ progress }: { progress: LoadProgress }) {
  const known = progress.total > 0;
  const pct = known ? Math.min(100, Math.max(4, Math.round((progress.done / progress.total) * 100))) : 0;
  return (
    <div>
      <div
        className="h-1 overflow-hidden rounded-sm bg-surface-2"
        role="progressbar"
        aria-label={progress.label}
        aria-valuemin={0}
        aria-valuemax={known ? progress.total : undefined}
        aria-valuenow={known ? progress.done : undefined}
      >
        {known ? (
          <div className="h-full bg-line transition-[width] duration-150" style={{ width: `${pct}%` }} />
        ) : (
          <div className="strand-progress h-full bg-line" />
        )}
      </div>
      <p className="mt-1 text-sm text-muted">{progress.label}</p>
    </div>
  );
}

function PaneSection({
  title,
  count,
  open,
  onToggle,
  className,
  children,
}: {
  title: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={cx("flex min-h-0 flex-col border-t border-border", className)}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex h-11 shrink-0 items-center gap-2 px-4 text-left text-muted hover:text-fg"
      >
        <ChevronRight
          aria-hidden
          className={cx("size-4 shrink-0 text-subtle transition-transform", open && "rotate-90")}
          strokeWidth={1.75}
        />
        <span className="text-sm">{title}</span>
        <span className="text-sm text-subtle">{count}</span>
      </button>
      {open ? children : null}
    </section>
  );
}

type FolderNode = {
  name: string;
  path: string;
  folders: FolderNode[];
  models: ModelDef[];
};

function buildModelTree(models: ModelDef[]): FolderNode {
  const root: FolderNode = { name: "", path: "", folders: [], models: [] };
  for (const model of models) {
    const parts = (model.folder ?? "").split("/").filter(Boolean);
    let node = root;
    let path = "";
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      let child = node.folders.find((folder) => folder.name === part);
      if (!child) {
        child = { name: part, path, folders: [], models: [] };
        node.folders.push(child);
      }
      node = child;
    }
    node.models.push(model);
  }
  const sort = (node: FolderNode) => {
    node.folders.sort((a, b) => a.name.localeCompare(b.name));
    node.models.sort((a, b) => a.name.localeCompare(b.name));
    node.folders.forEach(sort);
  };
  sort(root);
  return root;
}

function modelCount(node: FolderNode): number {
  return node.models.length + node.folders.reduce((sum, folder) => sum + modelCount(folder), 0);
}

function ancestorPaths(folder: string): string[] {
  const parts = folder.split("/").filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < parts.length; i++) paths.push(parts.slice(0, i + 1).join("/"));
  return paths;
}

function ModelTree({
  models,
  selected,
  filtering,
  onChoose,
}: {
  models: ModelDef[];
  selected: string;
  filtering: boolean;
  onChoose: (name: string) => void;
}) {
  const tree = useMemo(() => buildModelTree(models), [models]);
  const selectedFolder = models.find((model) => model.name === selected)?.folder ?? "";
  const [open, setOpen] = useState<Set<string>>(() => new Set(ancestorPaths(selectedFolder)));

  useEffect(() => {
    const paths = ancestorPaths(selectedFolder);
    if (!paths.length) return;
    setOpen((current) => {
      const next = new Set(current);
      for (const path of paths) next.add(path);
      return next;
    });
  }, [selectedFolder]);

  if (!models.length) return <p className="px-2 py-3 text-sm text-subtle">No models match.</p>;

  return (
    <ModelBranch
      node={tree}
      depth={0}
      selected={selected}
      open={open}
      filtering={filtering}
      onToggle={(path) =>
        setOpen((current) => {
          const next = new Set(current);
          if (next.has(path)) next.delete(path);
          else next.add(path);
          return next;
        })
      }
      onChoose={onChoose}
    />
  );
}

function ModelBranch({
  node,
  depth,
  selected,
  open,
  filtering,
  onToggle,
  onChoose,
}: {
  node: FolderNode;
  depth: number;
  selected: string;
  open: Set<string>;
  filtering: boolean;
  onToggle: (path: string) => void;
  onChoose: (name: string) => void;
}) {
  return (
    <ul className={depth ? "ml-2 border-l border-border pl-1" : "mt-1"}>
      {node.folders.map((folder) => {
        const expanded = filtering || open.has(folder.path);
        return (
          <li key={folder.path}>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => onToggle(folder.path)}
              className="flex min-h-11 w-full items-center gap-2 rounded-sm px-2 text-left text-muted hover:bg-surface-2 hover:text-fg"
            >
              <ChevronRight
                aria-hidden
                className={cx("size-4 shrink-0 text-subtle transition-transform", expanded && "rotate-90")}
                strokeWidth={1.75}
              />
              <span className="truncate text-sm">{folder.name}</span>
              <span className="ml-auto shrink-0 text-sm text-subtle">{modelCount(folder)}</span>
            </button>
            {expanded ? (
              <ModelBranch
                node={folder}
                depth={depth + 1}
                selected={selected}
                open={open}
                filtering={filtering}
                onToggle={onToggle}
                onChoose={onChoose}
              />
            ) : null}
          </li>
        );
      })}
      {node.models.map((model) => {
        const active = model.name === selected;
        return (
          <li key={model.name}>
            <button
              type="button"
              onClick={() => onChoose(model.name)}
              className={cx(
                "flex min-h-11 w-full items-center justify-between gap-2 rounded-sm px-2 text-left",
                active ? "bg-surface-2 text-fg" : "text-muted hover:bg-surface-2 hover:text-fg",
              )}
            >
              <span className="truncate font-mono text-sm">{model.name}</span>
              <span className="shrink-0 text-sm text-subtle">
                {model.unloaded ? "not loaded" : LAYER_LABEL[inferLayer(model.name)]}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
