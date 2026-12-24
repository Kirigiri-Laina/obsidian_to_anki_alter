const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

module.exports = async function benchmark({ call, calls, XMLHttpRequest }, baselineFile) {
  function build(file) {
    const messages = [];
    const context = vm.createContext({
      require: (name) =>
        name === "obsidian"
          ? {
              Plugin: class {},
              PluginSettingTab: class {},
              Notice: class {
                constructor(message) {
                  messages.push(message);
                }
              },
            }
          : require(name),
      module: { exports: {} },
      exports: {},
      XMLHttpRequest,
      console: {
        log() {},
        info() {},
        warn(...args) {
          console.warn(...args);
        },
        error(...args) {
          console.error(...args);
        },
      },
      Set,
      Map,
      Buffer,
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(fs.readFileSync(file, "utf8"), context);
    let content;
    const plugin = Object.assign(new context.module.exports(), {
      app: {
        vault: {
          getName: () => "test",
          getAbstractFileByPath: () => null,
          getMarkdownFiles: () => [{ path: "test.md" }],
          read: async () => content,
        },
        metadataCache: { getCache: () => ({}) },
      },
      settings: {
        CUSTOM_REGEXPS: {},
        FILE_LINK_FIELDS: {},
        CONTEXT_FIELDS: {},
        FOLDER_DECKS: {},
        FOLDER_TAGS: {},
        IGNORED_FILE_GLOBS: [],
        Defaults: {
          Deck: "Default",
          Tag: "Obsidian_to_Anki",
          "Scan Directory": "",
          "ID Comments": true,
        },
        Syntax: {
          "Begin Note": "START",
          "End Note": "END",
          "Begin Inline Note": "STARTI",
          "End Inline Note": "ENDI",
          "Target Deck Line": "TARGET DECK",
          "File Tags Line": "FILE TAGS",
          "Delete Note Line": "DEL",
          "Frozen Fields Line": "FROZEN",
        },
      },
      fields_dict: { Basic: ["Front", "Comment", "Back"] },
      file_hashes: {},
      added_media: [],
      saveData: async () => {},
    });
    return async (ids, stage, answer) => {
      content = [
        "---",
        "unrelated: " + stage,
        "---",
        ...ids.map((id, i) =>
          [
            "START",
            "Basic",
            "Front: Q" + i,
            "Comment: comment",
            "Back: " + (i === 10 ? answer : "answer"),
            "<!--ID: " + id + "-->",
            "END",
          ].join("\n"),
        ),
      ].join("\n");
      calls.length = 0;
      messages.length = 0;
      const time = performance.now();
      await plugin.scanVault();
      const ms = Math.round(performance.now() - time);
      assert(plugin.file_hashes["test.md"], messages.join("\n"));
      assert(!messages.some((m) => /warning|failed/i.test(m)), messages.join("\n"));
      let writes = 0;
      function count(action) {
        if (["updateNoteFields", "addTags", "removeTags"].includes(action.action)) writes++;
        for (const sub of action.params.actions || []) count(sub);
      }
      calls.forEach(count);
      const note = await call({ kind: "snapshot", id: ids[10] });
      assert.equal(note.fields.Back, answer);
      assert(note.tags.includes("personal"));
      assert(note.tags.includes("Obsidian_to_Anki"));
      return { ms, writes };
    };
  }
  const baseline = build(baselineFile),
    latest = build(path.join(__dirname, "../main.js"));
  const ids = await call({ kind: "generate", count: 263 });
  let number = 0;
  let answer = "answer";
  const runs = {};
  for (let i = 0; i < 5; i++) {
    for (const [label, run] of i % 2
      ? [
          ["new", latest],
          ["old", baseline],
        ]
      : [
          ["old", baseline],
          ["new", latest],
        ]) {
      for (const scenario of ["yaml", "edit"]) {
        if (scenario === "edit") answer = "updated" + number;
        const { ms, writes } = await run(ids, number++, answer);
        assert.equal(writes, label === "old" ? 789 : scenario === "edit" ? 1 : 0);
        (runs[label + "-" + scenario] ??= []).push(ms);
      }
    }
  }
  for (const [key, values] of Object.entries(runs))
    console.log(key, values, "median", values.toSorted((a, b) => a - b)[2]);
};
