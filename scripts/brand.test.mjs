import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../app/", import.meta.url));
const read = (path) => readFileSync(join(app, path), "utf8");

const sources = [
  "index.html",
  ...readdirSync(join(app, "src"), { recursive: true })
    .filter((path) => /\.tsx?$/.test(path))
    .map((path) => join("src", path)),
];

test("no old brand strings remain", () => {
  const offenders = sources.filter((path) => /Expense Tracker|\bLedger\b|expense-tracker-export/.test(read(path)));
  assert.deepEqual(offenders, []);
});

test("page title and favicon carry the Tally brand", () => {
  assert.match(read("index.html"), /<title>Tally<\/title>/);
  assert.match(read("public/favicon.svg"), /<title>Tally<\/title>/);
});

test("the app font is Instrument Sans, with no Geist left", () => {
  const css = read("src/index.css");
  assert.match(css, /@import "@fontsource-variable\/instrument-sans"/);
  assert.doesNotMatch(css, /geist/i);
});

test("no system mono font is left beside the brand font", () => {
  const offenders = [...sources, "src/index.css"].filter((path) => /ui-monospace/.test(read(path)));
  assert.deepEqual(offenders, []);
});
