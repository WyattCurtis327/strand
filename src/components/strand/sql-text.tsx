import { useMemo } from "react";

const KEYWORDS = new Set(
  `select from where group by order having limit qualify window union all join left right full inner cross outer on using as and or not null case when then else end distinct with recursive insert overwrite merge into create replace table view incremental partition cast coalesce sum count avg min max md5 concat_ws to_hex`.split(
    /\s+/,
  ),
);

type Part = { kind: "text" | "kw" | "str" | "cmt"; text: string };

function highlight(sql: string): Part[] {
  const parts: Part[] = [];
  const re =
    /(--[^\n]*)|(\/\*[\s\S]*?\*\/)|('(?:''|[^'])*')|(`(?:[^`]|``)*`)|(\b[A-Za-z_][\w$]*\b)|(\s+)|([^\s])/g;
  for (const match of sql.matchAll(re)) {
    const [text, comment, block, str, ident, word] = match;
    if (comment || block) parts.push({ kind: "cmt", text });
    else if (str || ident) parts.push({ kind: "str", text });
    else if (word && KEYWORDS.has(word.toLowerCase())) parts.push({ kind: "kw", text });
    else parts.push({ kind: "text", text });
  }
  return parts;
}

export function SqlText({ sql, label }: { sql: string; label: string }) {
  const parts = useMemo(() => highlight(sql), [sql]);
  return (
    <pre
      aria-label={label}
      className="m-0 min-w-full w-max whitespace-pre p-4 font-mono text-sm leading-relaxed text-muted"
    >
      <code>
        {parts.map((part, index) => (
          <span
            key={index}
            className={
              part.kind === "kw" ? "text-fg" : part.kind === "cmt" ? "text-subtle" : part.kind === "str" ? "text-line" : undefined
            }
          >
            {part.text}
          </span>
        ))}
      </code>
    </pre>
  );
}
