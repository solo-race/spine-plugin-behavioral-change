// Preloaded only in the test's parent CLI. Fail after Pi advances its in-memory
// leaf, not at the extension API boundary. All subsequent appends succeed.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const session = process.argv[process.argv.indexOf("--session") + 1];
const append = fs.appendFileSync;
fs.appendFileSync = (file, data, ...args) => {
  if (file === session) {
    const entry = JSON.parse(data);
    if (entry.customType === "spine.spawn.status.v1" && entry.data.status === process.env.SPINE_REVIEW_FAIL_STATUS) {
      fs.appendFileSync = append;
      syncBuiltinESMExports();
      fs.writeFileSync(process.env.SPINE_REVIEW_MARKER, data);
      if (process.env.SPINE_REVIEW_FRAGMENT === "short") append(file, data.slice(0, 64), ...args);
      // Same growth, but not a prefix of the failed append. Leave this tail alone.
      if (process.env.SPINE_REVIEW_FRAGMENT === "foreign") append(file, "x".repeat(64), ...args);
      throw Object.assign(new Error("injected EIO: " + entry.data.status), { code: "EIO" });
    }
  }
  return append(file, data, ...args);
};
syncBuiltinESMExports();
