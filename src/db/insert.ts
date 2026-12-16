import type { InValue } from "@libsql/client";

type InsertStatement = { sql: string; args: InValue[] };

// Keep each statement below 999 bindings, even for 17-column roster rows.
// The caller submits all chunks in the same atomic batch as the deletes.
export const buildInsertStatements = (
  insert: string,
  rows: InValue[][],
  onConflict = "",
): InsertStatement[] => {
  const statements: InsertStatement[] = [];
  const chunkSize = 50;
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize);
    const tuple = `(${chunk[0].map(() => "?").join(",")})`;
    statements.push({
      sql: `${insert} VALUES ${chunk.map(() => tuple).join(",")}${onConflict}`,
      args: chunk.flat(),
    });
  }
  return statements;
};
