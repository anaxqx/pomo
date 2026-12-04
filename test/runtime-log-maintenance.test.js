const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { trimFileInPlace } = require("../src/core/runtime-log-maintenance");

test("oversized runtime log keeps only a complete tail", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-log-trim-"));
  const filePath = path.join(dir, "cyberboss.err.log");
  fs.writeFileSync(filePath, Array.from({ length: 100 }, (_, index) => `line-${index}\n`).join(""));
  const before = fs.statSync(filePath).size;
  const result = trimFileInPlace(filePath, { maxBytes: 200, keepBytes: 100 });
  const content = fs.readFileSync(filePath, "utf8");
  assert.equal(result.trimmed, true);
  assert.ok(fs.statSync(filePath).size < before);
  assert.ok(content.startsWith("line-"));
  assert.ok(content.endsWith("line-99\n"));
});
