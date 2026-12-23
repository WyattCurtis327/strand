import { inferLayer, LAYER_LABEL, scanDependencies, type Project } from "./compile.ts";

export type NodeKind = "model" | "source" | "package";

export type NodeStyle = "full" | "name" | "wrap" | "rail";

export type GNode = {
  id: string;
  kind: NodeKind;
  title: string;
  sub: string;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type Graph = {
  nodes: GNode[];
  edges: { from: string; to: string }[];
  headers: { x: number; label: string }[];
  width: number;
  height: number;
};

export type PathNode = {
  id: string;
  label: string;
  kind: NodeKind;
  place: "upstream" | "focus" | "downstream";
  summary: string;
};

const NODE_W = 188;
const NODE_H = 56;
const GAP_X = 64;
const GAP_Y = 14;
const HEADER = 28;

function nodeWidth(label: string): number {
  return Math.max(NODE_W, Math.ceil(label.length * 8.6) + 36);
}

function cardSize(style: NodeStyle, labels: string[]): { w: (label: string) => number; h: number } {
  if (style === "wrap") {
    const lines = Math.max(1, ...labels.map((label) => Math.ceil(label.length / 24)));
    return { w: () => 240, h: 18 + Math.min(4, lines) * 18 };
  }
  if (style === "name" || style === "rail") return { w: nodeWidth, h: 40 };
  return { w: nodeWidth, h: NODE_H };
}

type NodeInfo = { id: string; label: string; kind: NodeKind; sub: string };

function columnLabel(nodes: GNode[]): string {
  if (nodes.length && nodes.every((node) => node.kind === "source")) return "Sources";
  if (nodes.length && nodes.every((node) => node.kind === "package")) return "Projects";
  const subs = new Set(nodes.filter((node) => node.kind === "model").map((node) => node.sub));
  if (nodes.every((node) => node.kind === "model") && subs.size === 1) return [...subs][0] ?? "Models";
  if (nodes.some((node) => node.kind === "source" || node.kind === "package")) return "Inputs";
  return "Models";
}

function collect(project: Project) {
  const info = new Map<string, NodeInfo>();
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  const edges: { from: string; to: string }[] = [];

  const touch = (node: NodeInfo) => {
    if (!info.has(node.id)) info.set(node.id, node);
    if (!parents.has(node.id)) parents.set(node.id, []);
    if (!children.has(node.id)) children.set(node.id, []);
  };

  const link = (from: NodeInfo, toId: string) => {
    touch(from);
    if (edges.some((edge) => edge.from === from.id && edge.to === toId)) return;
    edges.push({ from: from.id, to: toId });
    parents.get(toId)?.push(from.id);
    children.get(from.id)?.push(toId);
  };

  for (const model of project.models) {
    touch({ id: model.name, label: model.name, kind: "model", sub: LAYER_LABEL[inferLayer(model.name)] });
  }
  for (const source of project.sources) {
    touch({
      id: `source:${source.source}.${source.table}`,
      label: source.table,
      kind: "source",
      sub: source.source,
    });
  }

  for (const model of project.models) {
    const deps = scanDependencies(model.sql);
    for (const ref of deps.refs) {
      link({ id: ref, label: ref, kind: "model", sub: LAYER_LABEL[inferLayer(ref)] }, model.name);
    }
    for (const ext of deps.packages) {
      if (ext.package === project.name) {
        link({ id: ext.model, label: ext.model, kind: "model", sub: LAYER_LABEL[inferLayer(ext.model)] }, model.name);
      } else {
        link(
          { id: `package:${ext.package}.${ext.model}`, label: ext.model, kind: "package", sub: ext.package },
          model.name,
        );
      }
    }
    for (const source of deps.sources) {
      const known = project.sources.find((item) => item.source === source.source && item.table === source.table);
      link(
        {
          id: `source:${source.source}.${source.table}`,
          label: source.table,
          kind: "source",
          sub: known?.source ?? source.source,
        },
        model.name,
      );
    }
  }

  return { info, parents, children, edges };
}

export function relatedIds(selected: string, edges: { from: string; to: string }[]): Set<string> {
  const up = new Map<string, string[]>();
  const down = new Map<string, string[]>();
  for (const edge of edges) {
    down.set(edge.from, [...(down.get(edge.from) ?? []), edge.to]);
    up.set(edge.to, [...(up.get(edge.to) ?? []), edge.from]);
  }
  const walk = (start: string, map: Map<string, string[]>) => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length) {
      const current = stack.pop();
      if (!current || seen.has(current)) continue;
      seen.add(current);
      for (const next of map.get(current) ?? []) stack.push(next);
    }
    return seen;
  };
  return new Set([...walk(selected, up), ...walk(selected, down)]);
}

function layout(info: Map<string, NodeInfo>, parents: Map<string, string[]>, edges: { from: string; to: string }[], style: NodeStyle = "full"): Graph {
  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const cached = memo.get(id);
    if (cached != null) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let depth = 0;
    for (const pred of parents.get(id) ?? []) depth = Math.max(depth, depthOf(pred) + 1);
    visiting.delete(id);
    memo.set(id, depth);
    return depth;
  };

  const layers = new Map<number, string[]>();
  for (const id of [...info.keys()].sort()) {
    const depth = depthOf(id);
    const bucket = layers.get(depth) ?? [];
    bucket.push(id);
    layers.set(depth, bucket);
  }
  const keys = [...layers.keys()].sort((a, b) => a - b);
  const nodes: GNode[] = [];
  const headers: { x: number; label: string }[] = [];
  const size = cardSize(style, [...info.values()].map((node) => node.label));
  let height = HEADER + size.h;
  let x = 0;
  let width = NODE_W;
  keys.forEach((key) => {
    const ids = layers.get(key) ?? [];
    const colW = Math.max(NODE_W, ...ids.map((id) => size.w(info.get(id)?.label ?? id)));
    const colNodes: GNode[] = ids.map((id, row) => {
      const node = info.get(id)!;
      return { id, kind: node.kind, title: node.label, sub: node.sub, x, y: HEADER + row * (size.h + GAP_Y), w: colW, h: size.h };
    });
    headers.push({ x, label: columnLabel(colNodes) });
    nodes.push(...colNodes);
    height = Math.max(height, HEADER + ids.length * (size.h + GAP_Y) - GAP_Y);
    x += colW + GAP_X;
    width = x - GAP_X;
  });
  return { nodes, edges, headers, width: width + 8, height: height + 8 };
}

export function buildLineage(project: Project, focus?: string, style: NodeStyle = "full"): Graph {
  const graph = collect(project);
  if (!focus || !graph.info.has(focus)) return layout(graph.info, graph.parents, graph.edges, style);
  const keep = relatedIds(focus, graph.edges);
  const info = new Map([...graph.info].filter(([id]) => keep.has(id)));
  const parents = new Map<string, string[]>();
  for (const [id, list] of graph.parents) {
    if (keep.has(id)) parents.set(id, list.filter((parent) => keep.has(parent)));
  }
  const edges = graph.edges.filter((edge) => keep.has(edge.from) && keep.has(edge.to));
  return layout(info, parents, edges, style);
}

function walkIds(start: string, next: (id: string) => string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...next(start)];
  while (stack.length) {
    const current = stack.pop();
    if (!current || seen.has(current) || current === start) continue;
    seen.add(current);
    for (const id of next(current)) stack.push(id);
  }
  return seen;
}

function summarize(node: NodeInfo, project: Project): string {
  if (node.kind === "source") {
    const found = project.sources.find((source) => `source:${source.source}.${source.table}` === node.id);
    if (found?.description) return found.description;
    return found ? `${found.database}.${found.schema}` : "Source table.";
  }
  if (node.kind === "package") return `From the ${node.sub} project. That model is not loaded here.`;
  const model = project.models.find((item) => item.name === node.id);
  if (!model) return "Referenced, but this model is not in the project.";
  if (model.description.trim()) return model.description.trim();
  const deps = scanDependencies(model.sql);
  const reads = [
    ...deps.refs,
    ...deps.sources.map((source) => `${source.source}.${source.table}`),
    ...deps.packages.filter((item) => item.package !== project.name).map((item) => `${item.package}.${item.model}`),
  ];
  const materialized = /materialized\s*=\s*['"](\w+)['"]/i.exec(model.sql)?.[1] ?? "view";
  const key = /unique_key\s*=\s*['"]([^'"]+)['"]/i.exec(model.sql)?.[1];
  const grain = key ? ` One row per ${key}.` : "";
  const read = reads.length ? ` Reads ${reads.join(", ")}.` : "";
  return `${node.sub} ${materialized}.${grain}${read}`;
}

export function lineagePath(project: Project, focus: string): PathNode[] {
  const graph = collect(project);
  if (!graph.info.has(focus)) return [];
  const upstream = walkIds(focus, (id) => graph.parents.get(id) ?? []);
  const downstream = walkIds(focus, (id) => graph.children.get(id) ?? []);
  const allowed = new Set([focus, ...upstream]);
  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const cached = memo.get(id);
    if (cached != null) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let depth = 0;
    for (const parent of graph.parents.get(id) ?? []) {
      if (allowed.has(parent)) depth = Math.max(depth, depthOf(parent) + 1);
    }
    visiting.delete(id);
    memo.set(id, depth);
    return depth;
  };
  const distance = new Map<string, number>([[focus, 0]]);
  const queue = [focus];
  while (queue.length) {
    const current = queue.shift() ?? "";
    for (const child of graph.children.get(current) ?? []) {
      if (distance.has(child)) continue;
      distance.set(child, (distance.get(current) ?? 0) + 1);
      queue.push(child);
    }
  }
  const toNode = (id: string, place: PathNode["place"]): PathNode => {
    const node = graph.info.get(id) ?? { id, label: id, kind: "model" as const, sub: "Model" };
    return { id, label: node.kind === "source" ? `${node.sub}.${node.label}` : node.kind === "package" ? `${node.sub}.${node.label}` : node.label, kind: node.kind, place, summary: summarize(node, project) };
  };
  const up = [...upstream].sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b)).map((id) => toNode(id, "upstream"));
  const down = [...downstream]
    .sort((a, b) => (distance.get(a) ?? 0) - (distance.get(b) ?? 0) || a.localeCompare(b))
    .map((id) => toNode(id, "downstream"));
  return [...up, toNode(focus, "focus"), ...down];
}

export function lineageIntro(path: PathNode[]): string {
  const focus = path.find((node) => node.place === "focus");
  const name = focus?.label ?? "This model";
  const up = path.filter((node) => node.place === "upstream").length;
  const down = path.filter((node) => node.place === "downstream").length;
  const upstream = up === 0 ? "no upstream nodes" : up === 1 ? "1 upstream node" : `${up} upstream nodes`;
  const downstream = down === 0 ? "nothing else in this project" : down === 1 ? "1 downstream model" : `${down} downstream models`;
  return `${name} sits on ${upstream} and feeds ${downstream}.`;
}
