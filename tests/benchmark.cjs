const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

module.exports = async function benchmark({ call, calls, XMLHttpRequest }, baselineFile) {
  function build(file, importing = false) {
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
          process: async (_, apply) => { content = apply(content); },
          modify: async (_, text) => { content = text; },
        },
        metadataCache: { getCache: () => ({}) },
      },
      settings: {
        CUSTOM_REGEXPS: {},
        FILE_LINK_FIELDS: { Basic: "Front", Cloze: "Front" },
        CONTEXT_FIELDS: {},
        FOLDER_DECKS: {},
        FOLDER_TAGS: {},
        IGNORED_FILE_GLOBS: [],
        Defaults: {
          Deck: "Default",
          Tag: "Obsidian_to_Anki",
          "Scan Directory": "",
          "ID Comments": true,
          "Add File Link": importing,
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
      fields_dict: { Basic: ["Front", "Comment", "Back"], Cloze: ["Front", "Comment", "Back"] },
      file_hashes: {},
      added_media: [],
      saveData: async (data) => { JSON.stringify(data); },
    });
    return async (ids, stage, answer) => {
      content = importing ? [
        "TARGET DECK:  Course::Import",
        ...Array.from({ length: 157 }, (_, i) => {
          const cloze = i < 46;
          const question = "Q" + i;
          return ["START", cloze ? "Cloze" : "Basic",
            "Front: " + (cloze ? "{{c1::" + question + "}}" : question),
            "Comment: comment", "Back: answer", "END"].join("\n");
        }),
      ].join("\n") : [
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
      const operations = {};
      function count(action) {
        if (["updateNoteFields", "addTags", "removeTags"].includes(action.action)) writes++;
        operations[action.action] = (operations[action.action] || 0) + 1;
        for (const sub of action.params.actions || []) count(sub);
      }
      calls.forEach(count);
      if (importing) {
        const linked = Array.from(content.matchAll(/<!--ID: (\d+)-->/g), (match) => Number(match[1]));
        assert.equal(linked.length, 157);
        assert.equal(new Set(linked).size, 157);
        for (const i of [0, 45, 46, 156]) {
          const note = await call({ kind: "snapshot", id: linked[i] });
          assert.equal(note.modelName, i < 46 ? "Cloze" : "Basic");
          assert.equal(note.fields.Front.split("<br>")[0], i < 46 ? "{{c1::Q" + i + "}}" : "Q" + i);
          assert.equal(note.cards[0].deck, "Course::Import");
          assert(!JSON.stringify(note.fields).includes("otapending"));
        }
        return { ms, writes, operations };
      }
      const note = await call({ kind: "snapshot", id: ids[10] });
      assert.equal(note.fields.Back, answer);
      assert(note.tags.includes("personal"));
      assert(note.tags.includes("Obsidian_to_Anki"));
      return { ms, writes };
    };
  }
  const latestFile = path.join(__dirname, "../main.js");
  const baseline = build(baselineFile), latest = build(latestFile);
  const incremental = fs.readFileSync(baselineFile, "utf8").includes("async syncEntries(");
  const imports = { old: build(baselineFile, true), new: build(latestFile, true) };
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
        assert.equal(writes, label === "old" && !incremental ? 789 : scenario === "edit" ? 1 : 0);
        (runs[label + "-" + scenario] ??= []).push(ms);
      }
      const { ms, writes, operations } = await imports[label]();
      if (i === 0) console.log(label + "-import actions", operations);
      assert.equal(writes, label === "old" && incremental ? 157 : 0);
      if (label === "new") {
        assert.equal(operations.addNotes, 2);
        assert(!operations.addNote && !operations.changeDeck);
      }
      (runs[label + "-import"] ??= []).push(ms);
    }
  }
  for (const [key, values] of Object.entries(runs))
    console.log(key, values, "median", values.toSorted((a, b) => a - b)[2]);
};
