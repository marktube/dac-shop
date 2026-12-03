// Quote-aware SQL splitting (M8). The Cloudflare D1 query API takes
// one statement per call, but migration and seed files hold many
// statements — some with semicolons inside string literals (product
// descriptions, JSON option groups). A naive split(";") breaks those
// statements. This splitter only splits on a ";" that is outside
// single-quoted strings, double-quoted strings, backtick identifiers,
// line comments (-- ...) and block comments (/* */), and it honours
// the SQL '' escape inside single-quoted strings.

/** Splits a SQL script into individual statements (no trailing ";",
 *  empty statements dropped). */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let current = "";
  let i = 0;
  const n = sql.length;
  let state: "code" | "single" | "double" | "backtick" | "lineComment" | "blockComment" = "code";
  while (i < n) {
    const ch = sql[i] as string;
    const next = i + 1 < n ? (sql[i + 1] as string) : "";
    if (state === "code") {
      if (ch === "'") {
        state = "single";
        current += ch;
      } else if (ch === '"') {
        state = "double";
        current += ch;
      } else if (ch === "`") {
        state = "backtick";
        current += ch;
      } else if (ch === "-" && next === "-") {
        state = "lineComment";
        current += ch + next;
        i += 2;
        continue;
      } else if (ch === "/" && next === "*") {
        state = "blockComment";
        current += ch + next;
        i += 2;
        continue;
      } else if (ch === ";") {
        const stmt = current.trim();
        if (stmt !== "") out.push(stmt);
        current = "";
      } else {
        current += ch;
      }
    } else if (state === "single") {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i += 2;
          continue;
        }
        state = "code";
      }
    } else if (state === "double") {
      current += ch;
      if (ch === '"') state = "code";
    } else if (state === "backtick") {
      current += ch;
      if (ch === "`") state = "code";
    } else if (state === "lineComment") {
      current += ch;
      if (ch === "\n") state = "code";
    } else {
      // blockComment
      current += ch;
      if (ch === "*" && next === "/") {
        current += next;
        i += 2;
        state = "code";
        continue;
      }
    }
    i += 1;
  }
  const tail = current.trim();
  if (tail !== "") out.push(tail);
  return out;
}
