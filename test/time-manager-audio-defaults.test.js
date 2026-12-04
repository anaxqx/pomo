const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const mainAsset = fs.readFileSync(
  path.join(__dirname, "..", "src", "app", "time-manager-assets", "main.js"),
  "utf8",
);

test("a freshly opened Pomo page keeps YouTube paused", () => {
  assert.match(mainAsset, /audioUserPaused:\s*true/);
  assert.match(mainAsset, /enablejsapi=1&autoplay=0/);
  assert.doesNotMatch(mainAsset, /enablejsapi=1&autoplay=1/);
});
