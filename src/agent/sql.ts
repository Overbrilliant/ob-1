// execute_sql — database tooling (gap 8.5). A real, zero-dependency SQLite engine via bun:sqlite (the
// same primitive the memory store uses), plus a statement classifier that powers the DB-safety contract:
// reads run freely, writes are approval-gated (mutating), and DESTRUCTIVE statements (DROP / TRUNCATE /
// DELETE-or-UPDATE without a WHERE) are blocked unless the call explicitly opts in — mirroring Replit's
// "never DELETE/UPDATE destructively unless requested" rule. The classifier is pure and exported so a
// smoke can exhaustively assert it without touching a database.
import { Database } from "bun:sqlite";
import { resolve } from "node:path";

export type SqlKind = "read" | "ddl" | "write" | "destructive" | "empty" | "unknown";

/** Strip SQL comments and blank out string/quoted-identifier payloads ('…', "…", `…`, […]) in a
 *  single pass so keyword / WHERE detection cannot be spoofed by literals (e.g. `SET note = 'where'`)
 *  or corrupted by comment markers inside strings (e.g. `SET s = '--' WHERE id = 1`). */
function maskSql(sql: string): string {
  let out = "";
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      out += " ";
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      out += " ";
      if (close === -1) break;
      i = close + 1;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      const q = c;
      out += " ";
      i++;
      for (; i < sql.length; i++) {
        if (sql[i] === q) {
          if (sql[i + 1] === q) { i++; continue; }
          break;
        }
      }
      out += " ";
      continue;
    }
    if (c === "[") {
      const close = sql.indexOf("]", i + 1);
      out += " ";
      if (close === -1) break;
      i = close;
      out += " ";
      continue;
    }
    out += c;
  }
  return out.trim();
}

/** A masked statement's leading keyword, upper-cased. */
function leadingKeyword(masked: string): string {
  const m = masked.match(/^([a-zA-Z]+)/);
  return m ? m[1].toUpperCase() : "";
}

/** True when `masked` (comments + literals already blanked) contains a `WHERE` keyword at paren depth 0.
 *  A `WHERE` inside a subquery `(SELECT ... WHERE ...)` does NOT scope an outer DELETE/UPDATE. */
function hasTopLevelWhere(masked: string): boolean {
  let depth = 0;
  let top = "";
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c === "(") { depth++; top += " "; }
    else if (c === ")") { depth = Math.max(0, depth - 1); top += " "; }
    else if (depth === 0) top += c;
  }
  return /\bwhere\b/i.test(top);
}

/** Given a masked statement starting with `WITH`, skip its CTE definitions (`name [(cols)] AS (...) [, ...]`)
 *  and return the main statement that follows (e.g. `SELECT …`, `DELETE FROM …`, `UPDATE …`). */
function cteMainStatement(masked: string): string {
  let i = masked.search(/\bwith\b/i);
  if (i === -1) return masked;
  i += 4;
  const skipWs = () => { while (i < masked.length && /\s/.test(masked[i])) i++; };
  const skipWord = (re: RegExp): boolean => {
    skipWs();
    const m = re.exec(masked.slice(i));
    if (!m) return false;
    i += m[0].length;
    return true;
  };
  const skipBalancedParens = (): boolean => {
    skipWs();
    if (masked[i] !== "(") return false;
    let depth = 0;
    for (; i < masked.length; i++) {
      if (masked[i] === "(") depth++;
      else if (masked[i] === ")") { depth--; if (depth === 0) { i++; return true; } }
    }
    return false;
  };
  skipWord(/^recursive\b/i);
  for (;;) {
    skipWs();
    skipWord(/^(?!as\b)[^\s(,]+/i); // also accented names, and a quoted name that is already masked
    skipWs();
    if (masked[i] === "(" && !skipBalancedParens()) return "";
    if (!skipWord(/^as\b/i)) return "";
    skipWord(/^not\b/i);
    skipWord(/^materialized\b/i);
    if (!skipBalancedParens()) return "";
    skipWs();
    if (masked[i] === ",") { i++; continue; }
    break;
  }
  return masked.slice(i).trim();
}

/** Split a script into its individual statements on `;`, IGNORING semicolons inside string literals
 *  ('…' / "…", incl. doubled-quote escapes) and -- / block comments. The safety gate must see EVERY
 *  statement — `db.exec()` runs the whole script, so a classifier that only looked at the first statement
 *  let "UPDATE … WHERE …; DROP TABLE users" pass as an ordinary write while the DROP still executed. */
function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {                 // -- line comment → to EOL
      const nl = sql.indexOf("\n", i); const end = nl === -1 ? sql.length : nl;
      cur += sql.slice(i, end); i = end - 1; continue;
    }
    if (c === "/" && sql[i + 1] === "*") {                 // /* block comment */
      const close = sql.indexOf("*/", i + 2); const end = close === -1 ? sql.length : close + 2;
      cur += sql.slice(i, end); i = end - 1; continue;
    }
    if (c === "'" || c === '"' || c === "`") {             // string / quoted-identifier literal ('' / "" / `` escapes)
      const q = c; cur += c; i++;
      for (; i < sql.length; i++) {
        cur += sql[i];
        if (sql[i] === q) { if (sql[i + 1] === q) { cur += sql[++i]; continue; } break; }
      }
      continue;
    }
    if (c === "[") {                                       // [bracket-quoted identifier]
      const close = sql.indexOf("]", i + 1); const end = close === -1 ? sql.length : close + 1;
      cur += sql.slice(i, end); i = end - 1; continue;
    }
    if (c === ";") { if (cur.trim()) out.push(cur); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** A DELETE/UPDATE is "destructive" only when it has NO top-level WHERE clause (whole-table mutation).
 *  Operates on ONE masked statement (comments and literals already stripped). */
function unscopedMutation(masked: string): boolean {
  if (!/^\s*(delete|update)\b/i.test(masked)) return false;
  return !hasTopLevelWhere(masked);
}

/** Classify a SINGLE masked statement for the safety gate. */
function classifyMasked(s: string): SqlKind {
  if (!s) return "empty";
  const kw = leadingKeyword(s);
  if (kw === "SELECT" || kw === "EXPLAIN" || kw === "VALUES") return "read";
  // PRAGMA read (`PRAGMA table_info(t)`) vs PRAGMA assignment (`PRAGMA journal_mode = WAL`).
  if (kw === "PRAGMA") return /=/.test(s) ? "write" : "read";
  // WITH (CTE): classify the main statement AFTER the CTE definitions so an unscoped CTE-wrapped
  // DELETE/UPDATE (even when the CTE itself has a WHERE) still triggers the destructive gate, and a
  // string literal inside the CTE cannot misclassify a read.
  if (kw === "WITH") {
    const main = cteMainStatement(s);
    if (main && !/^with\b/i.test(main)) return classifyMasked(main);
    if (/\b(delete|update)\b/i.test(s)) return "destructive";
    if (/\b(insert|replace)\b/i.test(s)) return "write";
    return "unknown";
  }
  if (kw === "DROP" || kw === "TRUNCATE") return "destructive";
  if (kw === "DELETE" || kw === "UPDATE") return unscopedMutation(s) ? "destructive" : "write";
  if (kw === "CREATE" || kw === "ALTER" || kw === "REINDEX" || kw === "VACUUM" || kw === "ANALYZE" || kw === "ATTACH" || kw === "DETACH") return "ddl";
  if (kw === "INSERT" || kw === "REPLACE" || kw === "MERGE" || kw === "UPSERT") return "write";
  return "unknown";
}

/** Classify a SINGLE statement for the safety gate. */
function classifyOne(stmt: string): SqlKind {
  return classifyMasked(maskSql(stmt));
}

/** Severity used to fold a multi-statement script down to ONE kind: a script is as dangerous as its most
 *  dangerous statement, so the destructive gate fires when ANY statement is destructive. */
const SQL_RANK: Record<SqlKind, number> = { empty: 0, read: 1, unknown: 2, write: 3, ddl: 4, destructive: 5 };

/** Classify SQL (one statement OR a multi-statement script) for the safety gate. Returns the most
 *  dangerous statement's kind. Pure + exported for tests. */
export function classifySql(sql: string): SqlKind {
  const stmts = splitStatements(sql);
  if (stmts.length === 0) return "empty";
  let worst: SqlKind = "empty";
  for (const st of stmts) { const k = classifyOne(st); if (SQL_RANK[k] > SQL_RANK[worst]) worst = k; }
  return worst;
}

/** Does this statement need a write (i.e. is NOT a pure read)? Fail-closed: matches runSqlite(), which
 *  opens the DB read-write for anything other than "read". */
export function sqlMutates(sql: string): boolean {
  const k = classifySql(sql);
  return k !== "read" && k !== "empty";
}

export interface SqlRunResult { kind: SqlKind; columns: string[]; rows: unknown[][]; changes: number; lastInsertRowid?: number | bigint }

/** Run SQL against a SQLite file. A single read statement returns rows; anything else is executed and we
 *  report the affected-row count. `dbPath` is resolved against `cwd`. Throws on SQL/IO errors (surfaced
 *  as a tool error upstream). */
export function runSqlite(cwd: string, dbFile: string, sql: string): SqlRunResult {
  const path = resolve(cwd, dbFile);
  const kind = classifySql(sql);
  const db = new Database(path, kind === "read" ? { readonly: true } : undefined); // writes create if absent; reads never do
  try {
    if (kind === "read") {
      const q = db.query(sql);
      const rows = q.all() as Record<string, unknown>[];
      const columns = rows.length ? Object.keys(rows[0]) : (q.columnNames ?? []);
      return { kind, columns, rows: rows.map((r) => columns.map((c) => r[c])), changes: rows.length };
    }
    // Non-read (incl. multi-statement scripts): exec and report the connection's change count.
    db.exec(sql);
    const changes = (db.query("SELECT changes() AS c").get() as { c: number } | null)?.c ?? 0;
    const last = (db.query("SELECT last_insert_rowid() AS r").get() as { r: number } | null)?.r;
    return { kind, columns: [], rows: [], changes, lastInsertRowid: last };
  } finally {
    db.close();
  }
}

/** Render a result set as a compact text table (capped), or a one-line status for a write. */
export function formatSqlResult(r: SqlRunResult, maxRows = 50): string {
  if (r.kind !== "read") {
    const idNote = r.kind === "write" && r.lastInsertRowid ? ` (last_insert_rowid=${r.lastInsertRowid})` : "";
    return `OK — ${r.kind} statement; ${r.changes} row(s) affected${idNote}.`;
  }
  if (!r.rows.length) return "OK — 0 rows.";
  const shown = r.rows.slice(0, maxRows);
  const cell = (v: unknown) => (v === null || v === undefined ? "NULL" : String(v));
  const widths = r.columns.map((c, i) => Math.max(c.length, ...shown.map((row) => cell(row[i]).length)));
  const line = (cells: string[]) => cells.map((s, i) => s.padEnd(widths[i])).join("  ");
  const out = [
    line(r.columns),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...shown.map((row) => line(row.map(cell))),
  ];
  if (r.rows.length > maxRows) out.push(`… ${r.rows.length - maxRows} more row(s) (showing first ${maxRows})`);
  else out.push(`(${r.rows.length} row${r.rows.length === 1 ? "" : "s"})`);
  return out.join("\n");
}
