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

const { AllFile, FileManager, findignore, md5 } = vm.runInContext(
  "({ AllFile, FileManager, findignore, md5 })", context,
);

test("hash hits skip parsing and preserve sibling deck and tag defaults", async () => {
  const folder = { path: "course", parent: { path: "/" } };
  const files = [{ path: "cached.md" }, { path: "course/a.md", parent: folder }, { path: "b.md" }];
  const data = {
    ignored_file_globs: [], fields_dict: {}, custom_regexps: {},
    folder_decks: { course: "Course" }, folder_tags: { course: "homework" },
    template: { deckName: "Default", tags: ["base"] },
    NOTE_REGEXP: /NONE/g, INLINE_REGEXP: /NONE/g, EMPTY_REGEXP: /NONE/g,
    DECK_REGEXP: /NONE/, TAG_REGEXP: /NONE/, FROZEN_REGEXP: /NONE/g,
  };
  const lookups = [];
  const app = {
    vault: { read: async () => "same" },
    metadataCache: { getCache(path) { lookups.push(path); return {}; } },
  };
  const manager = new FileManager(app, data, files, { "cached.md": md5.Md5.hashStr("same") }, []);
  await manager.initialiseFiles();
  assert.deepEqual(lookups, ["course/a.md", "b.md"]);
  const [course, ordinary] = manager.ownFiles;
  assert.equal(course.target_deck, "Course");
  assert.deepEqual([...course.data.template.tags], ["homework", "base"]);
  assert.equal(ordinary.target_deck, "Default");
  assert.deepEqual([...ordinary.data.template.tags], ["base"]);
  assert.deepEqual(data.template.tags, ["base"]);
});

test("context follows heading levels even when multiple passes revisit earlier notes", () => {
  const headings = [[1, "I"], [3, "A"], [2, "B"], [1, "II"]].map(([level, heading], index) =>
    ({ level, heading, position: { start: { offset: 10 + index * 10 } } }));
  const file = new AllFile("", "Demo", "", {}, { headings });
  assert.equal(file.getContextAtIndex(31), "Demo > I > B");
  assert.equal(file.getContextAtIndex(20), "Demo > I > A");
  assert.equal(file.getContextAtIndex(42), "Demo > II");
  assert.equal(file.getContextAtIndex(9), "Demo");
});

test("repeated media and links survive Markdown conversion across fields", () => {
  const image = { link: "folder/graph.png", original: "![[graph.png]]", displayText: "chart" };
  const audio = { link: "play.mp3", original: "![[play.mp3]]" };
  const link = { link: "Page A", original: "[[Page A]]", displayText: "Page A" };
  const formatter = new FormatConverter({ embeds: [image, audio, image], links: [link, link] }, "Sample");
  const media = formatter.getAndFormatMedias("![[graph.png]] ![[play.mp3]] ![[graph.png]]");
  assert.equal(media, '<img src="graph.png" alt="chart"> [sound:play.mp3] <img src="graph.png" alt="chart">');
  assert.deepEqual([...formatter.detectedMedia], ["folder/graph.png", "play.mp3"]);
  assert.equal(formatter.formatLinks("[[Page A]]"), '<a href="obsidian://open?vault=Sample&file=Page%20A">Page A</a>');
});

test("ignored ranges preserve containment and one-character margins for nested intervals", () => {
  const text = "alpha beta gamma delta epsilon zeta";
  const spans = [[12, 15], [0, 6], [7, 15], [18, 20], [10, 15], [31, 35]];
  const expected = [...text.matchAll(/\w+/g)].filter((match) =>
    !spans.some(([a, b]) => match.index >= a - 1 && match.index + match[0].length <= b + 1));
  assert.deepEqual([...findignore(/\w+/g, text, spans)].map((match) => match[0]), expected.map((match) => match[0]));
});
