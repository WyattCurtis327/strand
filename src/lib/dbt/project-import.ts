import { parse, parseAllDocuments } from "yaml";
import { isColumnLineageParquet, type LineageFile } from "./column-lineage-file.ts";
import { extractConfig, renderSnippet, type MacroDef, type ModelDef, type Project, type ProjectReference, type SourceDef } from "./compile.ts";

export type TextFile = { path: string; text: string };
export type ScannedFiles = TextFile[] & { lineage: LineageFile[] };

export type GithubLocator = {
  owner: string;
  repo: string;
  ref: string;
  subdir: string;
};

export type LoadedProject = {
  project: Project;
  database: string;
  schema: string;
  issues: string[];
  envKeys: string[];
};

const MAX_SQL = 4000;
const MAX_SQL_BYTES = 16_000_000;
const MAX_BYTES = 250_000;
const SKIP_DIRS = new Set(["target", "node_modules", ".git", "logs", ".venv"]);
const PACKAGE_DIRS = new Set(["dbt_packages", "dbt_internal_packages"]);

/** Installed-package models stay out. Only macros under dbt_packages/<pkg>/macros are kept. */
export function packageMacroPath(path: string): boolean {
  const parts = path.split("/").filter(Boolean);
  const idx = parts.findIndex((part) => PACKAGE_DIRS.has(part));
  if (idx < 0) return false;
  return parts[idx + 2] === "macros" && /\.sql$/i.test(path);
}

function allowPackageDir(path: string): boolean {
  const parts = path.split("/").filter(Boolean);
  const idx = parts.findIndex((part) => PACKAGE_DIRS.has(part));
  if (idx < 0) return true;
  const rest = parts.slice(idx + 1);
  if (rest.length <= 1) return true;
  return rest[1] === "macros";
}

const SKIP_TARGET = new Set(["compiled", "data", "run", "snapshots", ".lsp", "dbt_cloud_defer", "ephemeral", "generic_tests", "index", "logs"]);
const LINEAGE_BYTES = 80_000_000;

function scanned(out: TextFile[]): ScannedFiles {
  const files = out as ScannedFiles;
  if (!files.lineage) files.lineage = [];
  return files;
}

async function readColumnLineageDir(entry: DirectoryEntry, prefix: string, lineage: LineageFile[], onProgress?: (progress: LoadProgress) => void): Promise<void> {
  const entries = entry.entries?.();
  if (!entries) return;
  for await (const [name, child] of entries) {
    if (SKIP_TARGET.has(name)) continue;
    const path = prefix ? `${prefix}/${name}` : name;
    if (child.kind === "directory") {
      await readColumnLineageDir(child, path, lineage, onProgress);
      continue;
    }
    if (!isColumnLineageParquet(path)) continue;
    const file = await child.getFile?.();
    if (!file || file.size > LINEAGE_BYTES) continue;
    lineage.push({ path, bytes: await file.arrayBuffer() });
    onProgress?.({ done: lineage.length, total: 0, label: "Reading dbt column lineage…" });
  }
}

function keepLoadedFile(path: string): boolean {
  const parts = path.split("/");
  if (parts.includes("target")) return false;
  if (parts.some((part) => PACKAGE_DIRS.has(part))) return packageMacroPath(path);
  return true;
}

export function parseProjectLocator(input: string, branch = ""): GithubLocator | { error: string } {
  const raw = input.trim();
  if (!raw) return { error: "Paste a GitHub repository, or choose a local dbt folder." };
  const forcedBranch = branch.trim();
  let url: URL | null = null;
  try {
    url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    url = null;
  }
  if (url && /(^|\.)github\.com$/i.test(url.hostname)) {
    const parts = url.pathname.split("/").filter(Boolean);
    const owner = parts[0];
    const repo = parts[1]?.replace(/\.git$/i, "");
    if (!owner || !repo) return { error: "That GitHub URL needs an owner and a repository." };
    let ref = forcedBranch;
    let subdir = "";
    if (parts[2] === "tree" || parts[2] === "blob") {
      ref = ref || decodeURIComponent(parts[3] ?? "");
      subdir = parts.slice(4).map(decodeURIComponent).join("/");
      if (parts[2] === "blob") subdir = subdir.split("/").slice(0, -1).join("/");
    }
    return { owner, repo, ref, subdir };
  }
  const bits = raw.replace(/\.git$/i, "").split("/").filter(Boolean);
  if (bits.length >= 2 && !raw.includes(" ") && !raw.includes("\\")) {
    return { owner: bits[0], repo: bits[1], ref: forcedBranch, subdir: bits.slice(2).join("/") };
  }
  return { error: "Use owner/repo, a github.com URL, or choose a folder." };
}

type Spec = {
  name: string;
  modelPaths: string[];
  macroPaths: string[];
  snapshotPaths: string[];
  seedPaths: string[];
  testPaths: string[];
  analysisPaths: string[];
  vars: { key: string; value: string }[];
  schema: string | null;
  database: string | null;
  modelConfig: Record<string, unknown> | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return items.length ? items : null;
}

function flattenVars(value: unknown, prefix = ""): { key: string; value: string }[] {
  const record = asRecord(value);
  if (!record) return [];
  const rows: { key: string; value: string }[] = [];
  for (const [key, item] of Object.entries(record)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (item == null) continue;
    if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
      rows.push({ key: name, value: String(item) });
    } else if (Array.isArray(item)) {
      rows.push({ key: name, value: item.map((part) => String(part)).join(",") });
    } else {
      rows.push(...flattenVars(item, name));
    }
  }
  return rows;
}

function plusString(block: Record<string, unknown> | null, key: string): string | null {
  if (!block) return null;
  const value = block[`+${key}`] ?? block[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseDocuments(text: string): unknown[] {
  try {
    return parseAllDocuments(text).map((doc) => doc.toJS());
  } catch {
    try {
      return [parse(text)];
    } catch {
      return [];
    }
  }
}

function parseDbtProject(text: string): Spec {
  const doc = asRecord(parseDocuments(text)[0]) ?? {};
  const name = typeof doc.name === "string" && doc.name.trim() ? doc.name.trim() : "project";
  const models = asRecord(doc.models);
  const projectModels = models ? asRecord(models[name]) : null;
  return {
    name,
    modelPaths: stringList(doc["model-paths"] ?? doc["source-paths"]) ?? ["models"],
    macroPaths: stringList(doc["macro-paths"]) ?? ["macros"],
    snapshotPaths: stringList(doc["snapshot-paths"]) ?? ["snapshots"],
    seedPaths: stringList(doc["seed-paths"]) ?? ["seeds"],
    testPaths: stringList(doc["test-paths"]) ?? ["tests"],
    analysisPaths: stringList(doc["analysis-paths"]) ?? ["analyses"],
    vars: flattenVars(doc.vars),
    schema: plusString(projectModels, "schema") ?? plusString(models, "schema"),
    database: plusString(projectModels, "database") ?? plusString(projectModels, "catalog") ?? plusString(models, "database"),
    modelConfig: projectModels,
  };
}

function parsePackages(text: string): string[] {
  const names: string[] = [];
  for (const doc of parseDocuments(text)) {
    const root = asRecord(doc);
    const list = root && Array.isArray(root.packages) ? root.packages : [];
    for (const item of list) {
      const record = asRecord(item);
      if (!record) continue;
      if (typeof record.package === "string") names.push(record.package);
      else if (typeof record.git === "string") names.push(record.git);
    }
  }
  return names;
}

type YamlModel = {
  description: string;
  columns: { name: string; description: string }[];
  schema?: string;
  database?: string;
  meta?: Record<string, unknown>;
};

function columnDocs(value: unknown): { name: string; description: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((column) => {
    const row = asRecord(column);
    if (!row || typeof row.name !== "string") return [];
    return [{ name: row.name, description: typeof row.description === "string" ? row.description.trim() : "" }];
  });
}

function readMeta(block: Record<string, unknown> | null): Record<string, unknown> | undefined {
  if (!block) return undefined;
  const top = asRecord(block.meta) ?? {};
  const nested = asRecord(asRecord(block.config)?.meta) ?? {};
  const merged = { ...top, ...nested };
  return Object.keys(merged).length ? merged : undefined;
}

function freshnessText(block: Record<string, unknown> | null): string | undefined {
  const freshness = asRecord(block?.freshness);
  if (!freshness) return undefined;
  const phrase = (key: string, label: string) => {
    const row = asRecord(freshness[key]);
    if (!row || typeof row.count !== "number" || typeof row.period !== "string" || !row.period.trim()) return "";
    const count = row.count;
    const period = row.period.trim();
    return `${label} after ${count} ${period}${count === 1 ? "" : "s"}`;
  };
  const parts = [phrase("warn_after", "warn"), phrase("error_after", "error")].filter(Boolean);
  return parts.length ? parts.join(", ") : undefined;
}

function readSchemaDocs(text: string): { sources: SourceDef[]; models: Map<string, YamlModel> } {
  const sources: SourceDef[] = [];
  const models = new Map<string, YamlModel>();
  for (const doc of parseDocuments(text)) {
    const root = asRecord(doc);
    if (!root) continue;
    if (Array.isArray(root.sources)) {
      for (const source of root.sources) {
        const block = asRecord(source);
        if (!block || typeof block.name !== "string") continue;
        const database = typeof block.database === "string" ? block.database : "";
        const schema = typeof block.schema === "string" ? block.schema : block.name;
        const sourceDescription = typeof block.description === "string" ? block.description.trim() : "";
        const sourceFreshness = freshnessText(block);
        const sourceLoaded = typeof block.loaded_at_field === "string" ? block.loaded_at_field.trim() : "";
        const tables = Array.isArray(block.tables) ? block.tables : [];
        for (const table of tables) {
          const row = asRecord(table);
          if (!row || typeof row.name !== "string") continue;
          const identifier =
            typeof row.identifier === "string" && row.identifier.trim() && row.identifier.trim() !== row.name
              ? row.identifier.trim()
              : undefined;
          const description = typeof row.description === "string" && row.description.trim() ? row.description.trim() : sourceDescription;
          const columns = columnDocs(row.columns);
          const loadedAt =
            typeof row.loaded_at_field === "string" && row.loaded_at_field.trim() ? row.loaded_at_field.trim() : sourceLoaded;
          const freshness = freshnessText(row) || sourceFreshness;
          const meta = { ...(readMeta(block) ?? {}), ...(readMeta(row) ?? {}) };
          sources.push({
            source: block.name,
            table: row.name,
            database,
            schema,
            description,
            ...(identifier ? { identifier } : {}),
            ...(columns.length ? { columns } : {}),
            ...(loadedAt ? { loadedAt } : {}),
            ...(freshness ? { freshness } : {}),
            ...(Object.keys(meta).length ? { meta } : {}),
          });
        }
      }
    }
    if (Array.isArray(root.seeds)) {
      for (const seed of root.seeds) {
        const block = asRecord(seed);
        if (!block || typeof block.name !== "string") continue;
        const columns = columnDocs(block.columns);
        models.set(`seed:${block.name}`, {
          description: typeof block.description === "string" ? block.description.trim() : "",
          columns,
        });
      }
    }
    if (Array.isArray(root.models)) {
      for (const model of root.models) {
        const block = asRecord(model);
        if (!block || typeof block.name !== "string") continue;
        const columns = columnDocs(block.columns);
        const config = asRecord(block.config);
        const schema = plusString(config, "schema") ?? undefined;
        const database = plusString(config, "database") ?? plusString(config, "catalog") ?? undefined;
        const meta = readMeta(block);
        models.set(block.name, {
          description: typeof block.description === "string" ? block.description.trim() : "",
          columns,
          ...(schema ? { schema } : {}),
          ...(database ? { database } : {}),
          ...(meta ? { meta } : {}),
        });
      }
    }
  }
  return { sources, models };
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function chooseRoot(files: TextFile[], hinted: string): { root: string; projectText: string | null } {
  const projects = files.filter((file) => /(^|\/)dbt_project\.ya?ml$/i.test(file.path));
  const hint = hinted.replace(/\/+$/, "");
  const dirOf = (path: string) => path.replace(/\/?dbt_project\.ya?ml$/i, "");
  if (projects.length) {
    const ranked = projects
      .map((file) => ({ file, dir: dirOf(file.path) }))
      .sort((a, b) => a.dir.length - b.dir.length);
    const exact = ranked.find((item) => item.dir === hint);
    if (exact) return { root: exact.dir, projectText: exact.file.text };
    if (hint) {
      const child = ranked.find((item) => item.dir.startsWith(`${hint}/`));
      if (child) return { root: child.dir, projectText: child.file.text };
      const parent = [...ranked].reverse().find((item) => hint === item.dir || hint.startsWith(item.dir ? `${item.dir}/` : ""));
      if (parent) return { root: parent.dir, projectText: parent.file.text };
    }
    return { root: ranked[0].dir, projectText: ranked[0].file.text };
  }
  const modelFile = files.find((file) => /(^|\/)models\//.test(file.path));
  if (modelFile) {
    const index = modelFile.path.indexOf("/models/");
    return { root: index > 0 ? modelFile.path.slice(0, index) : "", projectText: null };
  }
  return { root: hint, projectText: null };
}

function underRoot(path: string, root: string): boolean {
  if (!root) return true;
  return path === root || path.startsWith(`${root}/`);
}

function relative(path: string, root: string): string {
  if (!root) return path;
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

function inPaths(path: string, roots: string[]): boolean {
  return roots.some((root) => {
    const clean = root.replace(/^\.?\//, "").replace(/\/+$/, "");
    return path === clean || path.startsWith(`${clean}/`);
  });
}

function previewText(text: string): { text: string; rows: number } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim());
  const rows = Math.max(0, lines.length - 1);
  const limit = 8_000;
  if (trimmed.length <= limit) return { text: trimmed, rows };
  const cut = trimmed.slice(0, limit);
  const line = cut.lastIndexOf("\n");
  return { text: `${(line > 200 ? cut.slice(0, line) : cut).trimEnd()}\n… truncated`, rows };
}

function resourceKind(rel: string, spec: Spec): "model" | "snapshot" | "macro" | "seed" | "test" | "analysis" | "other" {
  if (/\.csv$/i.test(rel) && inPaths(rel, spec.seedPaths)) return "seed";
  if (/\.sql$/i.test(rel) && inPaths(rel, spec.snapshotPaths)) return "snapshot";
  if (/\.sql$/i.test(rel) && inPaths(rel, spec.testPaths)) return "test";
  if (/\.sql$/i.test(rel) && inPaths(rel, spec.analysisPaths)) return "analysis";
  if (/\.sql$/i.test(rel) && inPaths(rel, spec.macroPaths)) return "macro";
  if (/\.sql$/i.test(rel) && inPaths(rel, spec.modelPaths)) return "model";
  return "other";
}

export function projectFromFiles(
  rawFiles: TextFile[],
  reference: ProjectReference,
  hintedDir = "",
  options?: { modelLimit?: number; byteBudget?: number },
): LoadedProject {
  const files = rawFiles
    .map((file) => ({ path: normalizePath(file.path), text: file.text }))
    .filter((file) => file.path && keepLoadedFile(file.path));
  const issues: string[] = [];
  const { root, projectText } = chooseRoot(files, hintedDir);
  const spec = projectText
    ? parseDbtProject(projectText)
    : {
        name: (root.split("/").filter(Boolean).pop() || reference.label.split("/").filter(Boolean).pop() || "project").replace(
          /[^A-Za-z0-9_]/g,
          "_",
        ),
        modelPaths: ["models"],
        macroPaths: ["macros"],
        snapshotPaths: ["snapshots"],
        seedPaths: ["seeds"],
        testPaths: ["tests"],
        analysisPaths: ["analyses"],
        vars: [],
        schema: null,
        database: null,
        modelConfig: null,
      };
  if (!/^[A-Za-z_]/.test(spec.name)) spec.name = `project_${spec.name}`;

  const packageFile = files.find((file) => underRoot(file.path, root) && /(^|\/)packages\.ya?ml$/i.test(file.path));
  const packageNames = packageFile ? parsePackages(packageFile.text) : [];

  const relevant = files.filter((file) => underRoot(file.path, root));
  const docPaths = [...spec.modelPaths, ...spec.snapshotPaths];
  const sources: SourceDef[] = [];
  const described = new Map<string, YamlModel>();
  for (const file of relevant) {
    const rel = relative(file.path, root);
    if (!/\.ya?ml$/i.test(rel) || /dbt_project\.ya?ml$/i.test(rel) || /packages\.ya?ml$/i.test(rel)) continue;
    if (!inPaths(rel, [...docPaths, ...spec.seedPaths])) continue;
    const docs = readSchemaDocs(file.text);
    sources.push(...docs.sources);
    for (const [name, model] of docs.models) described.set(name, model);
  }

  const sql = relevant
    .filter((file) => {
      const rel = relative(file.path, root);
      return /\.sql$/i.test(rel) && inPaths(rel, spec.modelPaths) && !inPaths(rel, spec.snapshotPaths);
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  const picked = pickSqlFiles(sql, options?.modelLimit ?? MAX_SQL, options?.byteBudget ?? MAX_SQL_BYTES);
  const docBodies = new Map<string, string>();
  const projectMacros: MacroDef[] = [];
  const packageMacros: MacroDef[] = [];
  const envKeys = new Set<string>();
  for (const file of relevant) {
    const fromPackage = packageMacroPath(file.path);
    if (!fromPackage) {
      readDocBlocks(file.text, docBodies);
      envKeysIn(file.text, envKeys);
    }
    const rel = relative(file.path, root);
    if (!/\.sql$/i.test(rel)) continue;
    if (fromPackage) {
      const parts = file.path.split("/");
      const idx = parts.findIndex((part) => PACKAGE_DIRS.has(part));
      const pkg = idx >= 0 ? parts[idx + 1] : "";
      packageMacros.push(...parseMacros(file.text).map((macro) => ({ ...macro, ...(pkg ? { package: pkg } : {}) })));
    } else if (inPaths(rel, spec.macroPaths)) {
      projectMacros.push(...parseMacros(file.text));
    }
  }
  const macros = [...projectMacros, ...packageMacros];
  if (packageMacros.length) {
    issues.push(`Loaded ${packageMacros.length} macros from installed packages. Package models stay out of this project.`);
  } else if (packageNames.length) {
    issues.push(`Depends on ${packageNames.join(", ")}. Those packages are not installed here, so their macros stay as calls.`);
  }
  for (const source of sources) {
    source.description = fillDoc(source.description, docBodies);
    if (source.columns) source.columns = source.columns.map((column) => ({ ...column, description: fillDoc(column.description, docBodies) }));
    const database = settleLocation(source.database, issues);
    const schema = settleLocation(source.schema, issues);
    if (database.text) source.database = database.text;
    if (database.template) source.databaseTemplate = database.template;
    if (schema.text) source.schema = schema.text;
    if (schema.template) source.schemaTemplate = schema.template;
  }
  if (picked.omitted > 0) {
    issues.push(
      `Loaded ${picked.files.length} of ${sql.length} models with SQL. The rest are listed so search can find them, without their SQL.`,
    );
  }
  const taken = new Set<string>();
  const models: ModelDef[] = [];
  const pickedSet = new Set(picked.files);
  for (const file of sql) {
    const loaded = pickedSet.has(file);
    const stem = file.path.split("/").pop()?.replace(/\.sql$/i, "") ?? "model";
    let name = /^[A-Za-z_][A-Za-z0-9_]*$/.test(stem) ? stem : stem.replace(/[^A-Za-z0-9_]/g, "_");
    if (!/^[A-Za-z_]/.test(name)) name = `model_${name}`;
    if (taken.has(name)) {
      let n = 2;
      while (taken.has(`${name}_${n}`)) n += 1;
      if (loaded) issues.push(`${name} is defined more than once. The extra file is loaded as ${name}_${n}.`);
      name = `${name}_${n}`;
    }
    taken.add(name);
    const doc = described.get(stem) ?? described.get(name);
    const folder = modelFolder(relative(file.path, root), docPaths);
    if (!loaded) {
      models.push({
        name,
        sql: "",
        description: doc ? fillDoc(doc.description, docBodies) : "SQL was not loaded.",
        folder,
        unloaded: true,
      });
      continue;
    }
    const fromPath = locationAlong(spec.modelConfig, folder);
    const fromSql = extractConfig(file.text, {
      dialect: "databricks",
      targetName: "dev",
      database: spec.database || "",
      schema: spec.schema || "",
      incremental: false,
      env: [],
    });
    const schema = settleLocation(fromSql.schema || doc?.schema || fromPath.schema || spec.schema, issues);
    const catalog = settleLocation(fromSql.database || doc?.database || fromPath.database || spec.database, issues);
    const columns = doc?.columns?.map((column) => ({ ...column, description: fillDoc(column.description, docBodies) }));
    models.push({
      name,
      sql: file.text,
      description: fillDoc(doc?.description ?? "", docBodies),
      columns: columns?.length ? columns : undefined,
      folder,
      ...(schema.text ? { schema: schema.text } : {}),
      ...(schema.template ? { schemaTemplate: schema.template } : {}),
      ...(catalog.text ? { database: catalog.text } : {}),
      ...(catalog.template ? { databaseTemplate: catalog.template } : {}),
      ...(doc?.meta ? { meta: doc.meta } : {}),
    });
  }

  const nodes: NonNullable<Project["nodes"]> = [];
  for (const file of relevant) {
    if (packageMacroPath(file.path)) continue;
    const rel = relative(file.path, root);
    const kind = resourceKind(rel, spec);
    if (kind !== "snapshot" && kind !== "seed" && kind !== "test" && kind !== "analysis") continue;
    const stem = rel.split("/").pop()?.replace(/\.(sql|csv)$/i, "") || rel;
    const seedDoc = kind === "seed" ? described.get(`seed:${stem}`) : undefined;
    const preview = kind === "seed" || kind === "analysis" || kind === "test" ? previewText(file.text) : null;
    nodes.push({
      kind,
      name: stem,
      path: rel,
      ...(preview?.text ? { text: preview.text } : {}),
      ...(preview && kind === "seed" ? { rows: preview.rows } : {}),
      ...(seedDoc?.description ? { description: fillDoc(seedDoc.description, docBodies) } : {}),
      ...(seedDoc?.columns?.length
        ? { columns: seedDoc.columns.map((column) => ({ ...column, description: fillDoc(column.description, docBodies) })) }
        : {}),
    });
  }
  nodes.sort((a, b) => a.path.localeCompare(b.path));

  if (!models.length && !sources.length) {
    issues.unshift("No models or sources were found. Point at the folder that contains dbt_project.yml.");
  }

  const database = settleLocation(spec.database || sources.find((source) => source.database)?.database || spec.name, issues);
  const schema = settleLocation(spec.schema, issues);
  for (const source of sources) {
    if (!source.database) source.database = database.text || spec.name;
  }

  return {
    project: {
      name: spec.name,
      models,
      sources,
      vars: spec.vars,
      macros,
      docs: [...docBodies].map(([name, body]) => ({ name, body })),
      packages: packageNames,
      layout: {
        models: spec.modelPaths,
        macros: spec.macroPaths,
        snapshots: spec.snapshotPaths,
        seeds: spec.seedPaths,
        tests: spec.testPaths,
        analyses: spec.analysisPaths,
      },
      nodes,
      ...(database.template ? { databaseTemplate: database.template } : {}),
      ...(schema.template ? { schemaTemplate: schema.template } : {}),
      reference,
    },
    database: database.text || spec.name,
    schema: schema.text || "analytics",
    issues,
    envKeys: [...envKeys].sort(),
  };
}

/** Take models from every directory before any one directory fills the cap. */
export function pickSqlFiles(files: TextFile[], limit = MAX_SQL, byteBudget = MAX_SQL_BYTES): { files: TextFile[]; omitted: number } {
  const byDir = new Map<string, TextFile[]>();
  for (const file of files) {
    const dir = file.path.split("/").slice(0, -1).join("/");
    const list = byDir.get(dir) ?? [];
    list.push(file);
    byDir.set(dir, list);
  }
  for (const list of byDir.values()) list.sort((a, b) => a.path.localeCompare(b.path));
  const dirs = [...byDir.keys()].sort((a, b) => a.localeCompare(b));
  const queues = dirs.map((dir) => byDir.get(dir) ?? []);
  const picked: TextFile[] = [];
  let bytes = 0;
  let remaining = files.length;
  while (remaining > 0 && picked.length < limit) {
    let progressed = false;
    for (const queue of queues) {
      if (!queue.length || picked.length >= limit) continue;
      const next = queue[0];
      if (bytes + next.text.length > byteBudget && picked.length > 0) {
        remaining -= queue.length;
        queue.length = 0;
        continue;
      }
      queue.shift();
      picked.push(next);
      bytes += next.text.length;
      remaining -= 1;
      progressed = true;
    }
    if (!progressed) break;
  }
  picked.sort((a, b) => a.path.localeCompare(b.path));
  return { files: picked, omitted: files.length - picked.length };
}

function settleLocation(value: string | null | undefined, issues: string[]): { text: string | null; template?: string } {
  if (!value) return { text: null };
  if (!value.includes("{{") && !value.includes("{%")) return { text: value };
  const rendered = renderSnippet(value, {
    dialect: "databricks",
    targetName: "dev",
    database: "",
    schema: "",
    incremental: false,
    env: [],
  });
  for (const warning of rendered.warnings) {
    if (!issues.includes(warning)) issues.push(warning);
  }
  return { text: rendered.text || null, template: value };
}

export function parseMacros(text: string): MacroDef[] {
  const found: MacroDef[] = [];
  const re = /\{%-?\s*macro\s+([A-Za-z_][\w]*)\s*(?:\(([\s\S]*?)\))?\s*-?%\}([\s\S]*?)\{%-?\s*endmacro\s*-?%\}/gi;
  for (const match of text.matchAll(re)) {
    found.push({ name: match[1], params: splitMacroParams(match[2] ?? ""), body: match[3] });
  }
  return found;
}

function splitMacroParams(raw: string): { name: string; defaultSql?: string }[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (const c of raw) {
    if (quote) {
      current += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      current += c;
      continue;
    }
    if (c === "(" || c === "[") depth += 1;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    if (c === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += c;
  }
  if (current.trim()) parts.push(current);
  return parts.flatMap((part) => {
    const eq = part.indexOf("=");
    const name = (eq === -1 ? part : part.slice(0, eq)).trim();
    if (!/^[A-Za-z_]\w*$/.test(name)) return [];
    const defaultSql = eq === -1 ? undefined : part.slice(eq + 1).trim();
    return [{ name, ...(defaultSql ? { defaultSql } : {}) }];
  });
}

function readDocBlocks(text: string, into: Map<string, string>) {
  const re = /\{%-?\s*docs\s+([A-Za-z_][\w]*)\s*-?%\}([\s\S]*?)\{%-?\s*enddocs\s*-?%\}/gi;
  for (const match of text.matchAll(re)) into.set(match[1], match[2].trim());
}

function fillDoc(text: string, docs: Map<string, string>): string {
  if (!text.includes("doc(")) return text;
  return text.replace(/\{\{\s*doc\(\s*['"]([A-Za-z_][\w]*)['"]\s*\)\s*\}\}/g, (whole, name: string) => docs.get(name) ?? whole);
}

function envKeysIn(text: string, into: Set<string>) {
  for (const match of text.matchAll(/env_var\(\s*['"]([^'"]+)['"]/g)) into.add(match[1]);
}

function locationAlong(
  node: Record<string, unknown> | null,
  folder: string,
): { schema: string | null; database: string | null } {
  let schema: string | null = null;
  let database: string | null = null;
  const apply = (block: Record<string, unknown> | null) => {
    const nextSchema = plusString(block, "schema");
    const nextDatabase = plusString(block, "database") ?? plusString(block, "catalog");
    if (nextSchema) schema = nextSchema;
    if (nextDatabase) database = nextDatabase;
  };
  apply(node);
  if (!node) return { schema, database };
  for (const part of folder.split("/").filter(Boolean)) {
    const next = asRecord(node[part]);
    if (!next) break;
    node = next;
    apply(node);
  }
  return { schema, database };
}

function modelFolder(rel: string, roots: string[]): string {
  const dir = rel.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
  const prefixes = roots
    .map((root) => root.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (dir === prefix) return "";
    if (dir.startsWith(`${prefix}/`)) return dir.slice(prefix.length + 1);
  }
  return dir;
}

function rawUrl(locator: GithubLocator, sha: string, path: string): string {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `https://raw.githubusercontent.com/${locator.owner}/${locator.repo}/${sha}/${encoded}`;
}

function projectFileForRoot(path: string, root: string): boolean {
  return /dbt_project\.ya?ml$/i.test(path) && path.replace(/\/?dbt_project\.ya?ml$/i, "") === root;
}

type TreeEntry = { path?: string; type?: string; size?: number; sha?: string };

async function listGithubTree(repoUrl: string, sha: string): Promise<TreeEntry[]> {
  const body = asRecord(await githubJson(`${repoUrl}/git/trees/${sha}?recursive=1`));
  const entries = Array.isArray(body?.tree) ? (body.tree as TreeEntry[]) : [];
  if (body?.truncated !== true) return entries;
  return walkGithubTree(repoUrl, sha, "");
}

async function walkGithubTree(repoUrl: string, sha: string, prefix: string): Promise<TreeEntry[]> {
  const body = asRecord(await githubJson(`${repoUrl}/git/trees/${sha}`));
  const entries = Array.isArray(body?.tree) ? (body.tree as TreeEntry[]) : [];
  const out: TreeEntry[] = [];
  for (const item of entries) {
    const name = item.path ?? "";
    const path = prefix ? `${prefix}/${name}` : name;
    if (item.type === "tree" && item.sha) {
      if (SKIP_DIRS.has(name)) continue;
      out.push(...(await walkGithubTree(repoUrl, item.sha, path)));
      continue;
    }
    if (item.type === "blob") out.push({ ...item, path });
  }
  return out;
}

async function githubJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (response.status === 404) throw new Error("That repository is not public, or the path is wrong. Private projects need a folder upload.");
  if (response.status === 403) {
    throw new Error("GitHub rate-limited this browser. Wait a little, or choose the project folder instead.");
  }
  if (!response.ok) throw new Error(`GitHub returned ${response.status} for that repository.`);
  return response.json();
}

export type LoadProgress = { done: number; total: number; label: string };

export async function loadGithubProject(
  input: string,
  branch = "",
  onProgress?: (progress: LoadProgress) => void,
): Promise<LoadedProject> {
  const locator = parseProjectLocator(input, branch);
  if ("error" in locator) throw new Error(locator.error);
  onProgress?.({ done: 0, total: 0, label: "Looking up the repository…" });
  const resolved: GithubLocator = locator;
  const repoUrl = `https://api.github.com/repos/${resolved.owner}/${resolved.repo}`;
  const meta = asRecord(await githubJson(repoUrl));
  const defaultBranch = meta && typeof meta.default_branch === "string" ? meta.default_branch : "main";
  const ref = resolved.ref || defaultBranch;
  onProgress?.({ done: 0, total: 0, label: "Listing files…" });
  const commit = asRecord(await githubJson(`${repoUrl}/commits/${encodeURIComponent(ref)}`));
  const sha = commit && typeof commit.sha === "string" ? commit.sha : ref;
  const tree = await listGithubTree(repoUrl, sha);
  const wanted = tree.filter((item) => {
    if (item.type !== "blob" || !item.path) return false;
    if ((item.size ?? 0) > MAX_BYTES) return false;
    const path = item.path;
    if (path.split("/").includes("target")) return false;
    if (path.split("/").some((part) => PACKAGE_DIRS.has(part)) && !packageMacroPath(path)) return false;
    return /(^|\/)dbt_project\.ya?ml$/i.test(path) || /(^|\/)packages\.ya?ml$/i.test(path) || /\.(sql|ya?ml|md)$/i.test(path);
  });
  const rootGuess = chooseRoot(
    wanted.filter((item) => item.path && /dbt_project\.ya?ml$/i.test(item.path)).map((item) => ({ path: item.path ?? "", text: "" })),
    resolved.subdir,
  );
  const root = rootGuess.root;
  const projectPath = wanted.find((item) => item.path && projectFileForRoot(item.path, root))?.path;
  const seed: TextFile[] = [];
  if (projectPath) {
    const response = await fetch(rawUrl(resolved, sha, projectPath));
    if (response.ok) seed.push({ path: projectPath, text: await response.text() });
  }
  const spec = seed[0] ? parseDbtProject(seed[0].text) : null;
  const keep = spec
    ? [...spec.modelPaths, ...spec.snapshotPaths, ...spec.macroPaths, ...spec.analysisPaths, ...spec.testPaths]
    : ["models", "snapshots", "macros", "analyses", "tests"];
  const fetchPaths = wanted
    .map((item) => item.path ?? "")
    .filter((path) => path && underRoot(path, root) && path !== projectPath)
    .filter((path) => {
      const rel = relative(path, root);
      if (/packages\.ya?ml$/i.test(rel) || /\.md$/i.test(rel) || packageMacroPath(path)) return true;
      return /\.(sql|ya?ml)$/i.test(rel) && inPaths(rel, keep);
    });
  const seedPaths = spec?.seedPaths ?? ["seeds"];
  for (const item of tree) {
    if (item.type !== "blob" || !item.path || (item.size ?? 0) > MAX_BYTES || item.path === projectPath) continue;
    if (!underRoot(item.path, root)) continue;
    const rel = relative(item.path, root);
    if (inPaths(rel, seedPaths) && /\.(csv|ya?ml|md)$/i.test(rel)) fetchPaths.push(item.path);
  }
  const files: TextFile[] = [...seed];
  let cursor = 0;
  let fetched = seed.length;
  const total = fetchPaths.length + seed.length;
  onProgress?.({ done: fetched, total, label: total ? `Fetching ${fetched} of ${total}…` : "Reading the project…" });
  async function worker() {
    while (cursor < fetchPaths.length) {
      const index = cursor;
      cursor += 1;
      const path = fetchPaths[index];
      const response = await fetch(rawUrl(resolved, sha, path));
      if (response.ok) files.push({ path, text: await response.text() });
      fetched += 1;
      onProgress?.({ done: fetched, total, label: `Fetching ${fetched} of ${total}…` });
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, fetchPaths.length) }, () => worker()));
  const have = new Set(files.map((file) => file.path));
  const testPaths = spec?.testPaths ?? ["tests"];
  const analysisPaths = spec?.analysisPaths ?? ["analyses"];
  for (const item of tree) {
    if (item.type !== "blob" || !item.path || have.has(item.path) || !underRoot(item.path, root)) continue;
    const rel = relative(item.path, root);
    if (/\.csv$/i.test(rel) && inPaths(rel, seedPaths)) files.push({ path: item.path, text: "" });
    else if (/\.sql$/i.test(rel) && (inPaths(rel, testPaths) || inPaths(rel, analysisPaths))) files.push({ path: item.path, text: "" });
  }
  onProgress?.({ done: total, total: Math.max(total, 1), label: "Reading the project…" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const sub = resolved.subdir ? `/${resolved.subdir}` : "";
  const loaded = projectFromFiles(files, {
    kind: "github",
    label: `${resolved.owner}/${resolved.repo}${sub}`,
    href: `https://github.com/${resolved.owner}/${resolved.repo}/tree/${ref}${sub}`,
  }, root);
  if (!loaded.project.models.length && !loaded.project.sources.length) {
    throw new Error(loaded.issues[0] ?? "No dbt project was found there.");
  }
  return loaded;
}

export type DirectoryEntry = {
  kind: "file" | "directory";
  name: string;
  getFile?: () => Promise<File>;
  entries?: () => AsyncIterable<[string, DirectoryEntry]>;
};

/** Depth-first scan. Skips build output. Inside installed packages, only macros are read. */
export async function readDirectory(
  entry: DirectoryEntry,
  prefix: string,
  out: TextFile[] = [],
  onProgress?: (progress: LoadProgress) => void,
): Promise<ScannedFiles> {
  const files = scanned(out);
  const entries = entry.entries?.();
  if (!entries) return files;
  for await (const [name, child] of entries) {
    if (child.kind === "directory") {
      const next = prefix ? `${prefix}/${name}` : name;
      if (name === "target") {
        await readColumnLineageDir(child, next, files.lineage, onProgress);
        continue;
      }
      if (SKIP_DIRS.has(name)) continue;
      if (!allowPackageDir(next)) continue;
      await readDirectory(child, next, files, onProgress);
      continue;
    }
    const path = prefix ? `${prefix}/${name}` : name;
    if (/\.csv$/i.test(path)) {
      if (!keepLoadedFile(path)) continue;
      const file = await child.getFile?.();
      out.push({ path, text: file && file.size <= MAX_BYTES ? await file.text() : "" });
      onProgress?.({
        done: out.length,
        total: 0,
        label: `Reading ${out.length} file${out.length === 1 ? "" : "s"}…`,
      });
      continue;
    }
    if (!/\.(sql|ya?ml|md)$/i.test(path)) continue;
    if (!keepLoadedFile(path)) continue;
    const file = await child.getFile?.();
    if (!file || file.size > MAX_BYTES) continue;
    out.push({ path, text: await file.text() });
    onProgress?.({
      done: out.length,
      total: 0,
      label: `Reading ${out.length} file${out.length === 1 ? "" : "s"}…`,
    });
  }
  return files;
}

export async function readChosenFiles(list: FileList, onProgress?: (progress: LoadProgress) => void): Promise<ScannedFiles> {
  const files = [...list];
  const out = scanned([]);
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const named = file as File & { webkitRelativePath?: string };
    const path = named.webkitRelativePath || file.name;
    if (isColumnLineageParquet(path) && file.size <= LINEAGE_BYTES) out.lineage.push({ path, bytes: await file.arrayBuffer() });
    else if (/\.csv$/i.test(path)) out.push({ path, text: file.size <= MAX_BYTES ? await file.text() : "" });
    else if (/\.(sql|ya?ml|md)$/i.test(path) && file.size <= MAX_BYTES && keepLoadedFile(path)) out.push({ path, text: await file.text() });
    onProgress?.({
      done: index + 1,
      total: files.length,
      label: `Reading ${index + 1} of ${files.length}…`,
    });
  }
  return out;
}

const FOLDER_HANDLE = "folder";

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("strand-folder", 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("handles")) request.result.createObjectStore("handles");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open folder storage."));
  });
}

/** Remember a folder so Reload can read it again. Returns the storage key. */
export async function rememberDirectory(handle: FileSystemDirectoryHandle): Promise<string> {
  const db = await openHandleDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("handles", "readwrite");
    tx.objectStore("handles").put(handle, FOLDER_HANDLE);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Could not remember that folder."));
  });
  db.close();
  return FOLDER_HANDLE;
}

export async function recalledDirectory(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof indexedDB === "undefined") return null;
  const db = await openHandleDb();
  const handle = await new Promise<FileSystemDirectoryHandle | null>((resolve, reject) => {
    const request = db.transaction("handles", "readonly").objectStore("handles").get(FOLDER_HANDLE);
    request.onsuccess = () => resolve((request.result as FileSystemDirectoryHandle | undefined) ?? null);
    request.onerror = () => reject(request.error ?? new Error("Could not read the saved folder."));
  });
  db.close();
  return handle;
}

export async function directoryPermission(handle: FileSystemDirectoryHandle): Promise<boolean> {
  const mode = { mode: "read" as const };
  const permitted = handle as FileSystemDirectoryHandle & {
    queryPermission?: (descriptor: { mode: "read" }) => Promise<PermissionState>;
    requestPermission?: (descriptor: { mode: "read" }) => Promise<PermissionState>;
  };
  try {
    if (!permitted.queryPermission || !permitted.requestPermission) return false;
    if ((await permitted.queryPermission(mode)) === "granted") return true;
    return (await permitted.requestPermission(mode)) === "granted";
  } catch {
    return false;
  }
}
