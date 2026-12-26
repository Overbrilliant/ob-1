import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifySql, runSqlite } from "./sql.ts";

test("a CTE with a quoted or an accented name still returns its rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob1-sql-"));
  runSqlite(dir, "t.db", "CREATE TABLE users (id INTEGER)"); // a read never makes the file
  for (const sql of ['WITH "my cte" AS (SELECT 1 AS n) SELECT * FROM "my cte"', "WITH café AS (SELECT 1 AS n) SELECT * FROM café"]) {
    expect(classifySql(sql)).toBe(classifySql("SELECT 1"));
    expect(runSqlite(dir, "t.db", sql).rows).toEqual([[1]]);
  }
  expect(classifySql('WITH "my cte" AS (SELECT 1) DELETE FROM users')).toBe(classifySql("DELETE FROM users"));
});
