import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { isReadOnlyProject, renderSnippet, type CompileSettings, type ModelDef, type Project, type SourceDef } from "./compile";
import { DEFAULT_SETTINGS, sampleProject } from "./sample";

export type TabId = "compile" | "lineage" | "docs";

type StrandState = {
  project: Project;
  settings: CompileSettings;
  selected: string;
  tab: TabId;
  hydrated: boolean;
  setHydrated: (value: boolean) => void;
  setTab: (tab: TabId) => void;
  setSelected: (name: string) => void;
  updateSettings: (patch: Partial<CompileSettings>) => void;
  renameProject: (name: string) => void;
  updateSql: (name: string, sql: string) => void;
  updateDescription: (name: string, description: string) => void;
  addModel: (name: string) => string | null;
  deleteModel: (name: string) => void;
  importModels: (models: { name: string; sql: string }[]) => void;
  loadProject: (project: Project, patch?: Partial<CompileSettings>, keepPlace?: boolean) => void;
  setEnv: (key: string, value: string) => void;
  updateVar: (index: number, patch: { key?: string; value?: string }) => void;
  addVar: () => void;
  removeVar: (index: number) => void;
  addSource: (source: SourceDef) => void;
  removeSource: (source: string, table: string) => void;
  reset: () => void;
};

const memoryStorage: Storage = {
  length: 0,
  clear() {},
  getItem() {
    return null;
  },
  key() {
    return null;
  },
  removeItem() {},
  setItem() {},
};

function storage(): Storage {
  if (typeof window === "undefined") return memoryStorage;
  const local = window.localStorage;
  return {
    get length() {
      return local.length;
    },
    clear: () => local.clear(),
    getItem: (key) => local.getItem(key),
    key: (index) => local.key(index),
    removeItem: (key) => local.removeItem(key),
    setItem: (key, value) => {
      try {
        local.setItem(key, value);
      } catch {
        // A large scanned project can exceed the browser quota. Keep the session.
      }
    },
  };
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function applyTemplates(project: Project, settings: CompileSettings): { project: Project; settings: CompileSettings } {
  const render = (template?: string) => (template ? renderSnippet(template, settings, project.vars).text : "");
  const nextSettings = { ...settings };
  if (project.databaseTemplate) {
    const rendered = render(project.databaseTemplate);
    if (rendered) nextSettings.database = rendered;
  }
  if (project.schemaTemplate) {
    const rendered = render(project.schemaTemplate);
    if (rendered) nextSettings.schema = rendered;
  }
  return {
    settings: nextSettings,
    project: {
      ...project,
      models: project.models.map((model) => ({
        ...model,
        ...(model.databaseTemplate ? { database: render(model.databaseTemplate) || model.database } : {}),
        ...(model.schemaTemplate ? { schema: render(model.schemaTemplate) || model.schema } : {}),
      })),
      sources: project.sources.map((source) => ({
        ...source,
        ...(source.databaseTemplate ? { database: render(source.databaseTemplate) || source.database } : {}),
        ...(source.schemaTemplate ? { schema: render(source.schemaTemplate) || source.schema } : {}),
      })),
    },
  };
}

function settingsForModel(settings: CompileSettings, model: ModelDef | undefined): CompileSettings {
  if (!model) return settings;
  return {
    ...settings,
    ...(model.database ? { database: model.database } : {}),
    ...(model.schema ? { schema: model.schema } : {}),
  };
}

export const useStrand = create<StrandState>()(
  persist(
    (set, get) => ({
      project: sampleProject(),
      settings: { ...DEFAULT_SETTINGS },
      selected: "fct_order_lines",
      tab: "compile",
      hydrated: false,
      setHydrated: (hydrated) => set({ hydrated }),
      setTab: (tab) => set({ tab }),
      setSelected: (selected) => {
        const model = get().project.models.find((item) => item.name === selected);
        set({ selected, settings: settingsForModel(get().settings, model) });
      },
      updateSettings: (patch) => set({ settings: { ...get().settings, ...patch } }),
      renameProject: (name) => {
        if (isReadOnlyProject(get().project)) return;
        set({ project: { ...get().project, name } });
      },
      updateSql: (name, sql) => {
        if (isReadOnlyProject(get().project)) return;
        set({
          project: {
            ...get().project,
            models: get().project.models.map((model) => (model.name === name ? { ...model, sql } : model)),
          },
        });
      },
      updateDescription: (name, description) => {
        if (isReadOnlyProject(get().project)) return;
        set({
          project: {
            ...get().project,
            models: get().project.models.map((model) =>
              model.name === name ? { ...model, description } : model,
            ),
          },
        });
      },
      addModel: (raw) => {
        if (isReadOnlyProject(get().project)) return "This project is read only.";
        const name = raw.trim();
        if (!NAME_RE.test(name)) return "Use a letter or underscore, then letters, numbers, or underscores.";
        if (get().project.models.some((model) => model.name === name)) return "That model name is already in the project.";
        const model: ModelDef = {
          name,
          description: "",
          sql: `{{ config(materialized='view') }}\n\nselect\n    *\nfrom {{ ref('stg_orders') }}\n`,
        };
        set({
          project: { ...get().project, models: [...get().project.models, model] },
          selected: name,
          tab: "compile",
        });
        return null;
      },
      deleteModel: (name) => {
        if (isReadOnlyProject(get().project)) return;
        const models = get().project.models.filter((model) => model.name !== name);
        const selected = get().selected === name ? (models[0]?.name ?? "") : get().selected;
        set({ project: { ...get().project, models }, selected });
      },
      importModels: (incoming) => {
        if (!incoming.length || isReadOnlyProject(get().project)) return;
        const models = [...get().project.models];
        for (const item of incoming) {
          const name = item.name.trim();
          if (!NAME_RE.test(name)) continue;
          const index = models.findIndex((model) => model.name === name);
          if (index >= 0) models[index] = { ...models[index], sql: item.sql };
          else models.push({ name, sql: item.sql, description: "" });
        }
        set({
          project: { ...get().project, models },
          selected: incoming[0] ? incoming[0].name.replace(/\.sql$/i, "") : get().selected,
          tab: "compile",
        });
      },
      loadProject: (project, patch, keepPlace) => {
        const previous = get().selected;
        const selected =
          keepPlace && project.models.some((model) => model.name === previous)
            ? previous
            : (project.models.find((model) => !model.unloaded && /^(fct_|dim_|mart_|rpt_)/.test(model.name))?.name ??
              project.models.find((model) => !model.unloaded)?.name ??
              project.models[0]?.name ??
              "");
        const model = project.models.find((item) => item.name === selected);
        const base = patch ? { ...get().settings, ...patch, env: patch.env ?? get().settings.env ?? [] } : get().settings;
        const applied = applyTemplates(project, { ...base, env: base.env ?? [] });
        const settings = settingsForModel(applied.settings, model);
        set({
          project: applied.project,
          selected,
          tab: keepPlace ? get().tab : "compile",
          settings,
        });
      },
      setEnv: (key, value) => {
        const current = get().settings.env ?? [];
        const env = current.some((row) => row.key === key)
          ? current.map((row) => (row.key === key ? { ...row, value } : row))
          : [...current, { key, value }];
        const applied = applyTemplates(get().project, { ...get().settings, env });
        const model = applied.project.models.find((item) => item.name === get().selected);
        set({ project: applied.project, settings: settingsForModel(applied.settings, model) });
      },
      updateVar: (index, patch) => {
        if (isReadOnlyProject(get().project)) return;
        const vars = get().project.vars.map((row, i) => (i === index ? { ...row, ...patch } : row));
        set({ project: { ...get().project, vars } });
      },
      addVar: () => {
        if (isReadOnlyProject(get().project)) return;
        set({ project: { ...get().project, vars: [...get().project.vars, { key: "", value: "" }] } });
      },
      removeVar: (index) => {
        if (isReadOnlyProject(get().project)) return;
        set({ project: { ...get().project, vars: get().project.vars.filter((_, i) => i !== index) } });
      },
      addSource: (source) => {
        if (isReadOnlyProject(get().project)) return;
        const sources = get().project.sources.filter(
          (item) => !(item.source === source.source && item.table === source.table),
        );
        set({ project: { ...get().project, sources: [...sources, source] } });
      },
      removeSource: (source, table) => {
        if (isReadOnlyProject(get().project)) return;
        set({
          project: {
            ...get().project,
            sources: get().project.sources.filter((item) => !(item.source === source && item.table === table)),
          },
        });
      },
      reset: () =>
        set({
          project: sampleProject(),
          settings: { ...DEFAULT_SETTINGS },
          selected: "fct_order_lines",
          tab: "compile",
        }),
    }),
    {
      name: "strand-project-v1",
      skipHydration: true,
      storage: createJSONStorage(storage),
      partialize: (state) => ({
        project: state.project.columnEdges || state.project.columnLineageNote
          ? { ...state.project, columnEdges: undefined, columnLineageNote: undefined }
          : state.project,
        settings: state.settings,
        selected: state.selected,
        tab: state.tab,
      }),
    },
  ),
);
