function namesIn(sql: string, pattern: RegExp): string[] {
  const found: string[] = [];
  for (const match of sql.matchAll(pattern)) {
    const name = match[1];
    if (name && !found.includes(name)) found.push(name);
  }
  return found;
}

export function describeTest(sql: string): string[] {
  if (!sql.trim()) return ["The test file is listed, but its SQL was not loaded."];
  const lines = ["A singular test. The rows it returns are failures. No rows means it passed."];
  const models = namesIn(sql, /\{\{\s*ref\s*\(\s*(?:['"][\w]+['"]\s*,\s*)?['"]([\w]+)['"]/gi);
  const sources = [
    ...new Set(
      [...sql.matchAll(/\{\{\s*source\s*\(\s*['"]([\w]+)['"]\s*,\s*['"]([\w]+)['"]/gi)].map((match) => `${match[1]}.${match[2]}`),
    ),
  ];
  if (models.length) lines.push(`Checks ${models.join(", ")}.`);
  if (sources.length) lines.push(`Reads ${sources.join(", ")}.`);
  return lines;
}
