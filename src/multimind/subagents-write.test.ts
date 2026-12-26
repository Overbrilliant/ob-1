import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWriteSubagents } from "./subagents-write.ts";

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ob1-unsaved-"));
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.email=t@t.t", "-c", "user.name=t", ...args]);
  git("init", "-q");
  writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
  writeFileSync(join(dir, "b.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  return dir;
}
function run(cwd: string, files: string[], writes: string) {
  const state = { ran: 0 };
  const worker = async (o: any) => {
    state.ran++;
    writeFileSync(join(o.cfg.cwd, writes), "from the agent\n");
    return { label: o.label, text: "", inputTokens: 1, outputTokens: 1, ok: true };
  };
  const result = runWriteSubagents({ assignments: [{ label: "A", task: "x", files }], cfg: { cwd, dataDir: join(cwd, ".ob1") } as any, tools: new Map(), _run: worker as any });
  return { result, state };
}

test("an assigned file with uncommitted edits is refused before any agent runs", async () => {
  const dir = repo();
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nmy unsaved line\n");
  const { result, state } = run(dir, ["a.txt"], "a.txt");
  const r = await result;
  expect(r.ok).toBe(false);
  expect(r.changes).toEqual([]);
  expect(state.ran).toBe(0);
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toContain("my unsaved line");
});

test("an agent that leaves its lane cannot overwrite uncommitted edits", async () => {
  const dir = repo();
  writeFileSync(join(dir, "b.txt"), "base\nmine\n");
  const r = await run(dir, ["a.txt"], "b.txt").result;
  expect(r.ok).toBe(false);
  expect(r.conflicts[0]?.file).toBe("b.txt");
});

test("uncommitted edits in other files do not stop the work", async () => {
  const dir = repo();
  writeFileSync(join(dir, "b.txt"), "base\nmine\n");
  const r = await run(dir, ["a.txt"], "a.txt").result;
  expect(r.ok).toBe(true);
  expect(r.changes.map((c) => c.file)).toEqual(["a.txt"]);
});
