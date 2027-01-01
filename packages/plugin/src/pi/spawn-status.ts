import { closeSync, constants, fstatSync, openSync, readSync, statSync, writeSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type Manager = ExtensionContext["sessionManager"];

/** Capture the boundary before Pi advances its leaf and synchronously appends. */
export function captureStatusAppend(manager: Manager) {
  const previous = manager.getLeafId?.();
  const file = manager.getSessionFile();
  try {
    return { previous, file, before: file ? statSync(file) : undefined };
  } catch (error) {
    // An unavailable snapshot disables repair, not Pi's own append.
    return { previous, file, error };
  }
}

/** Separate a short write from Pi's subsequent turn drafts. Never rewrite the log. */
export function isolateStatusFragment(
  manager: Manager,
  snapshot: ReturnType<typeof captureStatusAppend>,
  customType: string,
  data: object,
): void {
  if ("error" in snapshot) throw snapshot.error;
  const { previous, file, before } = snapshot;
  if (!file || !before) return; // in-memory session
  const entry = manager.getLeafEntry();
  if (entry?.type !== "custom" || entry.customType !== customType || entry.data !== data ||
      entry.id === previous || entry.parentId !== previous || entry.id !== manager.getLeafId()) {
    throw new Error("Cannot identify the failed Pi status entry");
  }
  if (!before.isFile() || !before.size || manager.getSessionFile() !== file) {
    throw new Error("Cannot identify the original Pi session file");
  }
  const fd = openSync(file, constants.O_RDWR | constants.O_APPEND);
  try {
    const after = fstatSync(fd);
    if (before.dev !== after.dev || before.ino !== after.ino) throw new Error("Pi session file changed");
    const written = after.size - before.size;
    if (written === 0) return;
    // Pi 1.1 serializes the same object it indexes. Include the preceding LF
    // and compare bytes, since a short write can end inside a UTF-8 character.
    const expected = Buffer.from(`\n${JSON.stringify(entry)}\n`);
    if (written < 0 || written >= expected.length) throw new Error("Unexpected Pi session file size");
    const actual = Buffer.alloc(written + 1);
    if (readSync(fd, actual, 0, actual.length, before.size - 1) !== actual.length ||
        !actual.equals(expected.subarray(0, actual.length)) || fstatSync(fd).size !== after.size) {
      throw new Error("Pi session tail does not match the failed status append");
    }
    if (actual.length < expected.length && writeSync(fd, "\n") !== 1) {
      throw new Error("Could not terminate the partial Pi status line");
    }
  } finally {
    closeSync(fd);
  }
}
