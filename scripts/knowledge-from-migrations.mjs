import { readFileSync, readdirSync } from "node:fs";

/** A base como as migrações a deixaram: INSERT cria, UPDATE troca o texto só se ele ainda for o anterior (como no banco). */
export function knowledgeFromMigrations(dir = new URL("../drizzle/", import.meta.url)) {
  const lit = "'((?:[^']|'')*)'";
  const unq = (s) => s.replace(/''/g, "'");
  const docs = new Map();
  for (const file of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) {
    const sql = readFileSync(new URL(file, dir), "utf8").replace(/\r\n/g, "\n");
    if (!sql.includes('"knowledge_documents"')) continue;
    for (const m of sql.matchAll(new RegExp(`\\(${lit}, ${lit}, ${lit}, ${lit}, '(published|draft)'`, "g"))) {
      const id = unq(m[1]);
      if (!docs.has(id)) docs.set(id, { id, title: unq(m[2]), category: unq(m[3]), content: unq(m[4]), status: m[5], version: 1, validUntil: null, updatedAt: "" });
    }
    for (const m of sql.matchAll(new RegExp(`UPDATE "knowledge_documents"\\nSET ([\\s\\S]*?)\\nWHERE "id" = ${lit}(?:\\s+AND "content" = ${lit})?;`, "g"))) {
      const doc = docs.get(unq(m[2]));
      if (!doc || (m[3] !== undefined && doc.content !== unq(m[3]))) continue;
      const content = new RegExp(`"content" = ${lit}`).exec(m[1]);
      const title = new RegExp(`"title" = ${lit}`).exec(m[1]);
      if (content) doc.content = unq(content[1]);
      if (title) doc.title = unq(title[1]);
      doc.version++;
    }
  }
  return [...docs.values()];
}
