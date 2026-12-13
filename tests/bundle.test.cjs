const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");
const manifest = require("../manifest.json");

const obsidian = { Plugin: class {}, PluginSettingTab: class {} };
const context = vm.createContext({
  require: (name) => name === "obsidian" ? obsidian : require(name),
  module: { exports: {} }, exports: {}, Buffer, console, setTimeout, clearTimeout,
});
vm.runInContext(fs.readFileSync("main.js", "utf8"), context, { filename: "main.js" });
const { Note, FormatConverter, multimatch } = vm.runInContext(
  "({ Note, FormatConverter, multimatch })", context,
);

test("Obsidian can load the plugin entry point", () => {
  assert.equal(manifest.id, "obsidian-to-anki-plugin");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  const plugin = context.module.exports;
  assert.ok(plugin.prototype instanceof obsidian.Plugin);
  assert.equal(typeof plugin.prototype.onload, "function");
  assert.equal(typeof plugin.prototype.scanVault, "function");
});

test("parse an existing note, extract tags and render Markdown", () => {
  const note = new Note(
    "Basic\nFront: **question** #topic\nBack: &#39;\n<!--ID: 12345-->",
    { Basic: ["Front", "Back"] }, false, false, new FormatConverter({}, "Demo"),
  );
  const parsed = note.parse("Deck", "", {}, { add_obs_tags: true, template: { tags: [] } }, "");
  assert.equal(parsed.identifier, 12345);
  assert.equal(parsed.note.fields.Front, "<strong>question</strong>");
  assert.deepEqual([...parsed.note.tags], ["topic"]);
});

test("preserve cloze syntax and convert inline math", () => {
  const formatter = new FormatConverter({}, "Demo");
  assert.equal(formatter.format("{{c1::term}} $x^2$", true, false), "{{c1::term}} \\(x^2\\)");
});

test("apply glob exclusions from the bundled file matcher", () => {
  const files = ["a.md", "archive/b.md"];
  assert.deepEqual([...multimatch(files, ["**/*.md", "!archive/**"])], ["a.md"]);
});
