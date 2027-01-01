import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureStatusAppend, isolateStatusFragment } from "../dist/pi/spawn-status.js";

function fixture(t, prefix = '{"id":"previous"}\n') {
  const dir = mkdtempSync(join(tmpdir(), "pi-status-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "session.jsonl");
  writeFileSync(file, prefix);
  const customType = "spine.spawn.status.v1";
  const data = { producer: [1, 1], status: "cleanup_error", diagnostic: "🧪" };
  const entry = { type: "custom", customType, data, id: "failed", parentId: "previous" };
  let leaf = entry.parentId;
  const manager = { getSessionFile: () => file, getLeafId: () => leaf, getLeafEntry: () => entry };
  const snapshot = captureStatusAppend(manager);
  leaf = entry.id;
  const isolate = () => isolateStatusFragment(manager, snapshot, customType, data);
  return { file, entry, line: Buffer.from(JSON.stringify(entry) + "\n"), isolate };
}

test("only a partial status append needs a separator, including inside a UTF-8 character", t => {
  const { line } = fixture(t);
  for (const count of [0, 64, line.indexOf("🧪") + 2, line.length - 1, line.length]) {
    const { file, isolate } = fixture(t);
    appendFileSync(file, line.subarray(0, count));
    const before = readFileSync(file);
    isolate();
    const partial = count > 0 && count < line.length;
    assert.deepEqual(readFileSync(file), partial ? Buffer.concat([before, Buffer.from("\n")]) : before);
  }
});

test("unattributed bytes, a preexisting fragment or a different leaf are left untouched", t => {
  for (const kind of ["mismatch", "fragment", "payload", "parent", "replacement"]) {
    const { file, entry, line, isolate } = fixture(t, kind === "fragment" ? "unfinished" : undefined);
    appendFileSync(file, kind === "mismatch" ? "foreign" : line.subarray(0, 64));
    const before = readFileSync(file);
    if (kind === "payload") entry.data = { ...entry.data };
    if (kind === "parent") entry.parentId = "other";
    if (kind === "replacement") {
      renameSync(file, file + ".old");
      writeFileSync(file, before);
    }
    assert.throws(isolate, /Pi session|Pi status/);
    assert.deepEqual(readFileSync(file), before);
  }
});

test("an inaccessible status file reports the failure without recreating it", t => {
  const { file, isolate } = fixture(t);
  renameSync(file, file + ".old");
  assert.throws(isolate, { code: "ENOENT" });
  assert.equal(existsSync(file), false);
});
