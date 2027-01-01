const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");

function block(id, back = "answer", front = "question") {
  const marker = id == null ? "" : "\n<!--ID: " + id + "-->";
  return `START\nBasic\nFront: ${front}\nBack: ${back}${marker}\nEND`;
}

function fixture(contents = {}) {
  const messages = [];
  const requests = [];
  const db = new Map();
  const decks = new Map();
  const metadata = {};
  const files = Object.keys(contents).map((path) => ({ path }));
  const api = { contents, db, decks, requests, messages, metadata };
  let next = 100000;
  function seed(id, { front = "question", back = "answer", tags = ["base"], deck = "Default" } = {}) {
    const cards = [id + 1000000];
    decks.set(cards[0], deck);
    db.set(id, {
      noteId: id, modelName: "Basic", tags, cards,
      fields: { Front: { value: front, order: 0 }, Back: { value: back, order: 1 } },
    });
  }
  function add(note) {
    const id = ++next;
    seed(id, { front: note.fields.Front, back: note.fields.Back, tags: note.tags, deck: note.deckName });
    return id;
  }
  function handle(action, params) {
    params = structuredClone(params);
    requests.push({ action, params });
    api.intercept?.(action, params);
    switch (action) {
      case "multi": {
        const replies = params.actions.map((item) => {
          try { return { result: handle(item.action, item.params), error: null }; }
          catch (error) { return { result: null, error: String(error) }; }
        });
        return api.reply?.(params.actions, replies) ?? replies;
      }
      case "findNotes": {
        assert.match(params.query, /^(?:otapending[a-f0-9]{32}|"[^"]+\.md")$/);
        const query = params.query.replaceAll('"', "");
        return [...db.values()].filter((note) => Object.values(note.fields)
          .some(({ value }) => value.includes(query))).map((n) => n.noteId);
      }
      case "notesInfo": return params.notes.map((id) => structuredClone(db.get(id) ?? {}));
      case "getDecks": {
        const result = {};
        for (const id of params.cards) (result[decks.get(id)] ??= []).push(id);
        return result;
      }
      case "updateNoteFields": {
        const current = db.get(params.note.id);
        for (const [name, value] of Object.entries(params.note.fields)) current.fields[name].value = value;
        return null;
      }
      case "removeTags":
      case "addTags":
        for (const id of params.notes) {
          const tags = new Set(db.get(id).tags);
          for (const tag of params.tags.split(" ")) {
            if (action === "removeTags") tags.delete(tag);
            else tags.add(tag);
          }
          db.get(id).tags = [...tags];
        }
        return null;
      case "changeDeck":
        for (const id of params.cards) decks.set(id, params.deck);
        return null;
      case "canAddNotesWithErrorDetail":
        return params.notes.map((note) => api.validate?.(note) ?? { canAdd: true });
      case "addNotes": {
        const reply = params.notes.map((note, i) => api.rejectAdd?.(note, i) ? null : add(note));
        return api.addReply?.(reply) ?? reply;
      }
      case "addNote": return add(params.note);
      case "createDeck": return 1;
      case "deleteNotes":
        for (const id of params.notes) db.delete(id);
        return null;
      case "storeMediaFile": return params.filename;
      default: throw new Error("Unexpected action " + action);
    }
  }
  const obsidian = {
    Plugin: class {}, PluginSettingTab: class {}, TFolder: class {}, TFile: class {},
    Notice: class { constructor(text) { messages.push(text); } },
  };
  const context = vm.createContext({
    require: (name) => name === "obsidian" ? obsidian : require(name),
    module: { exports: {} }, exports: {}, Buffer, setTimeout, clearTimeout, handle,
    console: { log() {}, info() {}, warn() {}, error() {} },
  });
  vm.runInContext(fs.readFileSync("main.js", "utf8") +
    "\ninvoke = async (action, params = {}) => handle(action, params);", context);
  const Plugin = context.module.exports;
  const settings = {
    CUSTOM_REGEXPS: {}, FILE_LINK_FIELDS: { Basic: "Front" }, CONTEXT_FIELDS: {},
    FOLDER_DECKS: {}, FOLDER_TAGS: {}, IGNORED_FILE_GLOBS: [],
    Defaults: { Deck: "Default", Tag: "base", "Scan Directory": "", "ID Comments": true },
    Syntax: { "Begin Note": "START", "End Note": "END", "Begin Inline Note": "STARTI", "End Inline Note": "ENDI",
      "Target Deck Line": "TARGET DECK", "File Tags Line": "FILE TAGS", "Delete Note Line": "DEL",
      "Frozen Fields Line": "FROZEN" },
  };
  const vault = {
    getName: () => "test",
    getMarkdownFiles: () => files,
    read: async (file) => contents[file.path],
    async process(file, apply) {
      api.beforeWrite?.(file);
      contents[file.path] = apply(contents[file.path]);
    },
    adapter: { getFullPath: (path) => path },
  };
  const app = {
    vault, metadataCache: {
      getCache: (path) => metadata[path] ?? {},
      getFirstLinkpathDest: (path) => ({ path }),
    },
  };
  function createPlugin() {
    return Object.assign(new Plugin(), {
      app, settings, fields_dict: { Basic: ["Front", "Back"] }, file_hashes: {}, added_media: [],
      async saveData(data) { await api.onSave?.(data); api.saved = structuredClone(data); },
      async loadData() { return structuredClone(api.saved); },
    });
  }
  api.plugin = createPlugin();
  api.restart = async () => {
    api.plugin = createPlugin();
    api.plugin.settings = await api.plugin.loadSettings();
  };
  api.action = (name) => requests.filter(({ action }) => action === name).map(({ params }) => params);
  api.scan = async () => {
    messages.length = 0;
    requests.length = 0;
    await api.plugin.scanVault();
  };
  api.seed = seed;
  api.checkSuccess = () => assert.match(messages.at(-1), /^Anki sync complete/, messages.at(-1));
  return api;
}

test("263 notes: YAML changes write nothing, one edit updates one field, a cache hit calls no APIs", async () => {
  const ids = Array.from({ length: 263 }, (_, i) => i + 1);
  const f = fixture({ "test.md": ids.map((id) => block(id)).join("\n") });
  ids.forEach((id) => f.seed(id));
  await f.scan();
  f.checkSuccess();
  f.contents["test.md"] = "---\ntagged: true\n---\n" + f.contents["test.md"];
  await f.scan();
  f.checkSuccess();
  assert.deepEqual(f.requests.map((r) => r.action), ["notesInfo", "getDecks", "notesInfo", "getDecks", "notesInfo", "getDecks"]);
  f.contents["test.md"] = f.contents["test.md"].replace(block(202), block(202, "changed"));
  await f.scan();
  f.checkSuccess();
  assert.deepEqual(f.action("updateNoteFields"), [{ note: { id: 202, fields: { Back: "changed" } } }]);
  assert.equal(f.action("multi").flatMap((batch) => batch.actions).length, 1);
  await f.scan();
  f.checkSuccess();
  assert.equal(f.requests.length, 0);
});

test("preserve existing personal tags, add before removing managed tags and retry failures", async () => {
  const f = fixture({ "a.md": "FILE TAGS: personal old\n" + block(5) });
  f.seed(5, { tags: ["Base", "personal"] });
  await f.scan();
  f.checkSuccess();
  assert.deepEqual(f.action("addTags"), [{ notes: [5], tags: "old" }]);
  assert.equal(f.action("removeTags").length, 0);
  f.contents["a.md"] = "FILE TAGS: new\n" + block(5);
  f.intercept = (action) => { if (action === "addTags") throw new Error("offline"); };
  await f.scan();
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  assert.equal(f.action("removeTags").length, 0);
  assert.deepEqual(f.db.get(5).tags, ["Base", "personal", "old"]);
  await f.restart();
  f.intercept = (action) => { if (action === "removeTags") throw new Error("interrupted"); };
  await f.scan();
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  assert.deepEqual(f.db.get(5).tags, ["Base", "personal", "old", "new"]);
  await f.restart();
  f.intercept = null;
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("addTags").length, 0);
  assert.deepEqual(f.db.get(5).tags, ["Base", "personal", "new"]);
});

test("failed field update blocks dependent changes only for its note", async () => {
  const f = fixture({ "a.md": block(11, "new"), "b.md": block(12, "new") });
  for (const id of [11, 12]) f.seed(id, { tags: [], deck: "Elsewhere" });
  f.intercept = (action, params) => {
    if (action === "updateNoteFields" && params.note.id === 11) throw new Error("read-only");
  };
  await f.scan();
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  assert.ok(f.plugin.file_hashes["b.md"]);
  assert.deepEqual(f.action("changeDeck"), [{ cards: [1000012], deck: "Default" }]);
  assert.deepEqual(f.action("addTags"), [{ notes: [12], tags: "base" }]);
  assert.equal(f.db.get(11).fields.Back.value, "answer");
  assert.match(f.messages.at(-1), /a.md.*11/);
});

test("a missing ID stays in Markdown and an invalid inline note cannot hide a valid sibling", async () => {
  const text = block(700) + "\nSTARTI missing type ENDI\nSTARTI [Basic] Front: question Back: changed <!--ID: 69--> ENDI";
  const f = fixture({ "a.md": text });
  f.seed(69);
  await f.scan();
  assert.match(f.messages.at(-1), /a\.md:7.*Inline note/);
  assert.match(f.messages.at(-1), /700 missing/);
  assert.equal(f.action("addNote").length, 0);
  assert.equal(f.contents["a.md"], text);
  assert.equal(f.db.get(69).fields.Back.value, "changed");
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  f.contents["a.md"] = block(700);
  await f.scan();
  assert.ok(f.plugin.file_hashes["a.md"]);
  assert.match(f.messages.at(-1), /missingId/);
});

test("failed deletion keeps its marker, successful deletion preserves adjacent user text", async () => {
  const f = fixture({ "a.md": "DEL\n<!--ID: 31--> suffix\nDEL\nID: 32" });
  f.seed(31);
  f.seed(32);
  f.intercept = (action, params) => {
    if (action === "deleteNotes" && params.notes[0] === 32) throw new Error("delete refused");
  };
  await f.scan();
  assert.equal(f.contents["a.md"], " suffix\nDEL\nID: 32");
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  f.intercept = null;
  await f.scan();
  f.checkSuccess();
  assert.deepEqual(f.action("deleteNotes"), [{ notes: [32] }]);
  assert.equal(f.contents["a.md"], " suffix\n");
});

test("157 linked additions survive a concurrent YAML timestamp edit without extra field writes or moves", async () => {
  const header = "---\ndate modified: 2026-01-01 10:00\n---\nTARGET DECK:  Default::Language  \n";
  const latest = header.replace("10:00", "10:01\ntagged: true");
  const cards = Array.from({ length: 157 }, (_, i) => block(null, "A" + i, "Q" + i)).join("\n");
  const f = fixture({ "Batch import.md": header + cards });
  f.plugin.settings.Defaults["Add File Link"] = true;
  let saves = 0;
  f.onSave = () => { saves++; };
  f.beforeWrite = () => { f.contents["Batch import.md"] = latest + cards; };
  await f.scan();
  f.checkSuccess();
  assert.equal(f.contents["Batch import.md"], latest + Array.from({ length: 157 }, (_, i) =>
    block(100001 + i, "A" + i, "Q" + i)).join("\n"));
  assert.deepEqual(f.action("addNotes").map((batch) => batch.notes.length), [100, 57]);
  assert.deepEqual(f.action("canAddNotesWithErrorDetail").map((batch) => batch.notes.length), [100, 57]);
  assert.deepEqual(f.action("createDeck"), [{ deck: "Default::Language" }]);
  assert.equal(f.action("findNotes").length, 1);
  assert.equal(f.action("addNote").length + f.action("changeDeck").length + f.action("updateNoteFields").length, 0);
  assert.equal(f.action("notesInfo").length, 2);
  assert.equal(saves, 4);
  assert.equal(f.db.size, 157);
  assert.equal(Object.keys(f.saved.settings.syncState.managed).length, 157);
  assert.doesNotMatch(JSON.stringify([...f.db.values()]), /otapending/);
  assert.deepEqual(f.saved.settings.syncState.pending, {});
  await f.restart();
  await f.scan();
  f.checkSuccess();
  assert.equal(f.requests.length, 0);
});

test("a newly added YAML header preserves CRLF and both inline and regex ID positions", async () => {
  const body = "STARTI [Basic] Front: inline Back: answer ENDI\r\n#b regex #a answer #e\r\n";
  const f = fixture({ "a.md": body });
  const header = "---\r\ndate modified: now\r\n---\r\n";
  f.plugin.settings.CUSTOM_REGEXPS.Basic = "#b (.*?) #a (.*?) #e";
  f.beforeWrite = () => { f.contents["a.md"] = header + body; };
  await f.scan();
  f.checkSuccess();
  assert.equal(f.contents["a.md"], header + body.replace(" ENDI", " <!--ID: 100001--> ENDI")
    .replace("#e\r\n", "#e\r\n<!--ID: 100002-->\r\n"));
});

test("a header change affecting a sync directive is not silently cached or written over", async () => {
  const text = "---\nFILE TAGS: old\n---\n" + block(null);
  const f = fixture({ "a.md": text });
  f.beforeWrite = () => { f.contents["a.md"] = text.replace("old", "new"); };
  await f.scan();
  assert.match(f.messages.at(-1), /write-back/);
  assert.equal(f.contents["a.md"], text.replace("old", "new"));
  assert.equal(f.saved["File Hashes"]["a.md"], undefined);
  assert.equal(f.saved.settings.syncState.pending["a.md"][0].id, 100001);
});

test("a concurrent Markdown edit survives; restart reuses the created ID exactly once", async () => {
  const f = fixture({ "a.md": block(null) });
  f.beforeWrite = () => { f.contents["a.md"] += "\nmy edit"; };
  await f.scan();
  assert.match(f.contents["a.md"], /END\nmy edit$/);
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  assert.equal(f.saved.settings.syncState.pending["a.md"][0].id, 100001);
  await f.restart();
  f.beforeWrite = null;
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("addNote").length, 0);
  assert.equal(f.db.size, 1);
  assert.equal(f.contents["a.md"], block(100001) + "\nmy edit");
  assert.deepEqual(f.db.get(100001).tags, ["base"]);
  assert.deepEqual(f.saved.settings.syncState.pending, {});
});

test("recover a lost creation response across restart without merging legitimate duplicates", async () => {
  const f = fixture({ "a.md": block(null) + "\n" + block(null) });
  f.addReply = () => { throw new Error("lost response"); };
  await f.scan();
  assert.match(f.messages.at(-1), /lost response/);
  assert.equal(f.db.size, 2);
  assert.equal(f.action("createDeck").length, 1);
  await f.restart();
  f.addReply = null;
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("findNotes").length, 2);
  assert.equal(f.action("addNote").length, 0);
  assert.equal(f.contents["a.md"], block(100001) + "\n" + block(100002));
  assert.deepEqual(f.db.get(100001).tags, ["base"]);
  assert.deepEqual(f.db.get(100002).tags, ["base"]);
  assert.equal(f.db.get(100001).fields.Front.value, "question");
  assert.equal(f.db.get(100002).fields.Front.value, "question");
  assert.equal(f.db.size, 2);
});

test("linked recovery excludes a pre-existing identical note and does not repeat a lost batch", async () => {
  const f = fixture({ "a.md": block(null, "first") + "\n" + block(null, "second") });
  f.plugin.settings.Defaults["Add File Link"] = true;
  f.seed(901, { front: 'question<br><a href="obsidian://open?vault=test&file=a.md" class="obsidian-link">Obsidian</a>',
    back: "first", tags: ["personal"] });
  f.addReply = () => { throw new Error("lost response"); };
  await f.scan();
  assert.match(f.messages.at(-1), /lost response/);
  assert.equal(f.db.size, 3);
  assert.ok(f.saved.settings.syncState.pending["a.md"].every((r) => r.after === 901 && !r.token && !r.id));
  f.addReply = null;
  await f.restart();
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("addNote").length + f.action("addNotes").length, 0);
  assert.equal(f.contents["a.md"], block(100001, "first") + "\n" + block(100002, "second"));
  assert.equal(f.db.size, 3);
  assert.deepEqual(f.db.get(901).tags, ["personal"]);
  assert.deepEqual(f.saved.settings.syncState.pending, {});
});

test("a non-unique linked result stays pending while an unambiguous sibling is linked", async () => {
  const f = fixture({ "a.md": block(null, "first") + "\n" + block(null, "second") });
  f.plugin.settings.Defaults["Add File Link"] = true;
  f.addReply = () => { throw new Error("response interrupted"); };
  await f.scan();
  f.seed(200001, { front: f.db.get(100001).fields.Front.value, back: "first" });
  f.addReply = null;
  await f.restart();
  await f.scan();
  assert.match(f.messages.at(-1), /pending-add/);
  assert.equal(f.contents["a.md"], block(null, "first") + "\n" + block(100002, "second"));
  assert.equal(f.saved.settings.syncState.pending["a.md"].length, 1);
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  assert.equal(f.db.size, 3);
});

test("identical linked additions still recover by separate markers", async () => {
  const f = fixture({ "a.md": block(null) + "\n" + block(null) + "\n" + block(null, "unique") });
  f.plugin.settings.Defaults["Add File Link"] = true;
  f.addReply = () => { throw new Error("response interrupted"); };
  await f.scan();
  const records = f.saved.settings.syncState.pending["a.md"];
  assert.ok(records[0].token && records[1].token && !records[2].token);
  assert.notEqual(records[0].token, records[1].token);
  f.addReply = null;
  await f.restart();
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("updateNoteFields").length, 2);
  assert.equal(f.contents["a.md"], block(100001) + "\n" + block(100002) + "\n" + block(100003, "unique"));
  assert.equal(f.db.size, 3);
});

test("successful additions keep their positions when another addition fails", async () => {
  const f = fixture({ "a.md": block(null, "bad") + "\n" + block(null, "good") });
  f.rejectAdd = (note) => note.fields.Back === "bad";
  await f.scan();
  assert.equal(f.contents["a.md"], block(null, "bad") + "\n" + block(100001, "good"));
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  f.rejectAdd = null;
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("addNote").length, 1);
  assert.equal(f.contents["a.md"], block(100002, "bad") + "\n" + block(100001, "good"));
});

test("preflight excludes only the invalid row of an atomic batch", async () => {
  const f = fixture({ "a.md": ["one", "bad", "three"].map((back) => block(null, back)).join("\n") });
  f.validate = (note) => note.fields.Back === "bad" ? { canAdd: false, error: "bad note" } : null;
  await f.scan();
  assert.match(f.messages.at(-1), /addition 2: bad note/);
  assert.deepEqual(f.action("addNotes")[0].notes.map((note) => note.fields.Back), ["one", "three"]);
  assert.equal(f.contents["a.md"], [block(100001, "one"), block(null, "bad"), block(100002, "three")].join("\n"));
  assert.deepEqual(f.saved.settings.syncState.pending, {});
  assert.equal(f.saved["File Hashes"]["a.md"], undefined);
  f.validate = null;
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("addNote").length, 1);
  assert.equal(f.db.size, 3);
});

test("a lost second batch writes the confirmed prefix and recovers the rest without repeating creation", async () => {
  const rows = Array.from({ length: 105 }, (_, i) => block(null, "answer " + i));
  const f = fixture({ "a.md": rows.join("\n") });
  f.plugin.settings.Defaults["Add File Link"] = true;
  f.addReply = (reply) => { if (reply.length === 5) throw new Error("lost batch 2"); };
  await f.scan();
  assert.match(f.messages.at(-1), /lost batch 2/);
  assert.equal(f.contents["a.md"].match(/<!--ID: /g).length, 100);
  assert.equal(f.saved.settings.syncState.pending["a.md"].length, 5);
  assert.equal(f.saved["File Hashes"]["a.md"], undefined);
  f.addReply = null;
  await f.restart();
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("addNotes").length + f.action("addNote").length, 0);
  assert.equal(f.contents["a.md"], rows.map((_, i) => block(100001 + i, "answer " + i)).join("\n"));
  assert.equal(f.db.size, 105);
  assert.deepEqual(f.saved.settings.syncState.pending, {});
});

test("malformed and duplicate batch results never trigger immediate fallback or link unverified IDs", async () => {
  for (const corrupt of [(ids) => ids.slice(1), ([id]) => [id, id], ([id]) => [id, "bad id"]]) {
    const f = fixture({ "a.md": block(null, "A") + "\n" + block(null, "B") });
    f.addReply = corrupt;
    await f.scan();
    assert.match(f.messages.at(-1), /Scan Vault failed/);
    assert.equal(f.action("addNote").length, 0);
    assert.equal(f.saved.settings.syncState.pending["a.md"].length, 2);
    assert.doesNotMatch(f.contents["a.md"], /ID:/);
    f.addReply = null;
    await f.restart();
    await f.scan();
    f.checkSuccess();
    assert.equal(f.db.size, 2);
    assert.equal(f.contents["a.md"], block(100001, "A") + "\n" + block(100002, "B"));
  }
});

test("an explicitly unsupported batch API retains the v6 single-note path", async () => {
  for (const unsupported of ["canAddNotesWithErrorDetail", "addNotes"]) {
    const f = fixture({ "a.md": block(null) + "\n" + block(null) });
    f.intercept = (action) => { if (action === unsupported) throw "unsupported action"; };
    await f.scan();
    f.checkSuccess();
    assert.equal(f.action("addNote").length, 2);
    assert.equal(f.contents["a.md"], block(100001) + "\n" + block(100002));
    assert.equal(f.db.size, 2);
  }
});

test("legacy pending records from an untrimmed deck name resume through a changed timestamp", async () => {
  const f = fixture({ "a.md": "---\ndate modified: then\n---\nTARGET DECK:  Language\n" + block(null) });
  f.beforeWrite = () => { throw new Error("interrupted"); };
  await f.scan();
  const record = f.saved.settings.syncState.pending["a.md"][0];
  const old = f.action("addNote")[0].note;
  old.fields.Front = "question";
  old.deckName = " Language";
  record.hash = require("node:crypto").createHash("md5").update(JSON.stringify(old)).digest("hex");
  f.contents["a.md"] = f.contents["a.md"].replace("then", "now");
  f.beforeWrite = null;
  await f.restart();
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("addNote").length + f.action("changeDeck").length, 0);
  assert.ok(f.contents["a.md"].endsWith(block(100001)));
  assert.equal(f.db.size, 1);
  assert.deepEqual(f.saved.settings.syncState.pending, {});
});

test("never overwrite an edited new note when verifying marker-free additions", async () => {
  const f = fixture({ "a.md": block(null, "A") + "\n" + block(null, "B") });
  f.plugin.settings.Defaults["Add File Link"] = true;
  f.addReply = ([id]) => { f.db.get(id).fields.Back.value = "edited in Anki"; };
  await f.scan();
  assert.match(f.messages.at(-1), /Pending note changed/);
  assert.equal(f.contents["a.md"], block(null, "A") + "\n" + block(100002, "B"));
  assert.equal(f.db.get(100001).fields.Back.value, "edited in Anki");
  assert.equal(f.action("updateNoteFields").length, 0);
  assert.equal(f.saved.settings.syncState.pending["a.md"][0].id, 100001);
});

test("each media acknowledgement affects only its own cache entry and source files", async () => {
  const f = fixture({ "a.md": block(8, "![[a.png]] ![[b.png]]"), "b.md": block(9, "![[b.png]]") });
  f.seed(8);
  f.seed(9);
  const embeds = ["a.png", "b.png"].map((link) => ({ original: "![[" + link + "]]", link, displayText: link }));
  f.metadata["a.md"] = { embeds };
  f.metadata["b.md"] = { embeds: [embeds[1]] };
  f.intercept = (action, params) => {
    if (action === "storeMediaFile" && params.filename === "b.png") throw new Error("upload failed");
  };
  await f.scan();
  assert.deepEqual(f.saved["Added Media"], ["a.png"]);
  assert.deepEqual(f.saved["File Hashes"], {});
  f.intercept = null;
  await f.scan();
  f.checkSuccess();
  assert.deepEqual(f.action("storeMediaFile").map((item) => item.filename), ["b.png"]);
  assert.equal(f.action("updateNoteFields").length, 0);
});

test("old settings load without a rebuild, mapping changes invalidate the cache and scheduling does not", async () => {
  const f = fixture({ "a.md": block(1000) });
  f.seed(1000);
  await f.scan();
  delete f.saved.settings.syncState;
  await f.restart();
  await f.scan();
  assert.equal(f.requests.length, 0);
  assert.equal(Object.keys(f.saved).length, 4);
  f.plugin.settings.Defaults["Scheduling Interval"] = 10;
  await f.scan();
  assert.equal(f.requests.length, 0);
  f.plugin.settings.Defaults.Deck = "Course";
  await f.scan();
  f.checkSuccess();
  assert.deepEqual(f.action("changeDeck"), [{ cards: [1001000], deck: "Course" }]);
});

test("do not issue addNote before a durable checkpoint or overlap scans while saving", async () => {
  const f = fixture({ "a.md": block(null) });
  let finish;
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  f.onSave = () => new Promise((resolve) => { finish = resolve; started(); });
  const scan = f.scan();
  await waiting;
  await f.plugin.scanVault();
  assert.equal(f.action("addNote").length, 0);
  assert.match(f.messages.at(-1), /already in progress/);
  f.onSave = null;
  finish();
  await scan;
  f.checkSuccess();
  assert.equal(f.db.size, 1);
  assert.equal(f.action("addNote").length, 1);
});

test("regex and inline additions round-trip together, missing IDs never become additions", async () => {
  const f = fixture({ "a.md": [
    "#b first #a answer #e", "#b second #a answer #e", "<!--ID: 222-->",
    "STARTI [Basic] Front: inline Back: answer ENDI", "#b third #a answer #e", "DEL", "ID: 333",
  ].join("\n") });
  f.plugin.settings.CUSTOM_REGEXPS.Basic = "#b (.*?) #a (.*?) #e";
  f.seed(333);
  await f.scan();
  assert.equal(f.action("addNotes")[0].notes.length, 2);
  assert.match(f.contents["a.md"], /#b first #a answer #e\n<!--ID: 100002-->/);
  assert.match(f.contents["a.md"], /answer <!--ID: 100001--> ENDI/);
  assert.match(f.contents["a.md"], /ID: 222/);
  assert.doesNotMatch(f.contents["a.md"], /333/);
});

test("a failed deck change is retried and prevents dependent tag changes", async () => {
  const f = fixture({ "a.md": block(88) });
  f.seed(88, { deck: "Other", tags: [] });
  f.intercept = (action) => { if (action === "changeDeck") throw new Error("blocked"); };
  await f.scan();
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  assert.equal(f.action("addTags").length, 0);
  f.intercept = null;
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("changeDeck").length, 1);
  assert.deepEqual(f.db.get(88).tags, ["base"]);
});

test("invalid remote lookup cannot silently turn an existing ID into a new card", async () => {
  const f = fixture({ "a.md": block(14) });
  f.seed(14);
  f.intercept = (action) => { if (action === "notesInfo") throw new Error("query failed"); };
  await f.scan();
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  assert.equal(f.action("addNote").length, 0);
  assert.match(f.messages.at(-1), /query failed/);
});

test("the last checkpoint may precede an already successful Markdown write", async () => {
  const f = fixture({ "a.md": block(null) });
  let checkpoint;
  f.onSave = (data) => {
    if (data.settings.syncState.pending["a.md"]?.[0]?.id) checkpoint = structuredClone(data);
  };
  await f.scan();
  f.checkSuccess();
  assert.ok(checkpoint);
  f.saved = checkpoint;
  await f.restart();
  await f.scan();
  f.checkSuccess();
  assert.equal(f.db.size, 1);
  assert.equal(f.action("addNote").length, 0);
  assert.deepEqual(f.saved.settings.syncState.pending, {});
});

test("a lost acknowledgement with no unique match blocks duplicate creation", async () => {
  const f = fixture({ "a.md": block(null) });
  f.intercept = (action, params) => {
    if (action === "multi" && params.actions[0].action === "addNote") throw new Error("disconnected");
  };
  await f.scan();
  await f.restart();
  f.intercept = null;
  await f.scan();
  assert.equal(f.action("addNote").length, 0);
  assert.match(f.messages.at(-1), /pending-add/);
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
});

test("ambiguous duplicate source edits never misattach a pending ID", async () => {
  const f = fixture({ "a.md": block(null) });
  f.beforeWrite = () => { f.contents["a.md"] += "\n" + block(null); };
  await f.scan();
  f.beforeWrite = null;
  await f.restart();
  await f.scan();
  assert.match(f.messages.at(-1), /pending-add/);
  assert.equal(f.action("addNote").length, 0);
  assert.equal(f.db.size, 1);
  assert.doesNotMatch(f.contents["a.md"], /ID:/);
});

test("an incomplete batch cannot acknowledge a delete or commit its hash", async () => {
  const f = fixture({ "a.md": "DEL\nID: 101" });
  f.seed(101);
  f.reply = () => [];
  await f.scan();
  assert.equal(f.contents["a.md"], "DEL\nID: 101");
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  assert.match(f.messages.at(-1), /Incomplete multi response/);
});

test("a changed delete directive stops the pending deletion before it reaches Anki", async () => {
  const f = fixture({ "a.md": block(902) + "\nDEL\nID: 903" });
  f.seed(902);
  f.seed(903);
  f.intercept = (action) => {
    if (action === "notesInfo") f.contents["a.md"] = block(902);
  };
  await f.scan();
  assert.equal(f.action("deleteNotes").length, 0);
  assert.equal(f.db.size, 2);
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
});

test("UTF-8 payloads split before 1 MiB and feedback does not lose note positions", async () => {
  const f = fixture({ "a.md": [909, 910, 911].map((id) => block(id)).join("\n") });
  const large = "字".repeat(185000);
  for (const id of [909, 910, 911]) f.seed(id);
  f.contents["a.md"] = [909, 910, 911].map((id) => block(id, large + id)).join("\n");
  await f.scan();
  f.checkSuccess();
  const batches = f.action("multi");
  assert.equal(batches.length, 3);
  for (const job of batches) assert.ok(Buffer.byteLength(JSON.stringify(job)) <= 1024 * 1024);
  assert.equal(f.db.get(910).fields.Back.value, large + "910");
});

test("a rejected durable checkpoint blocks additions, then an ordinary retry succeeds", async () => {
  const f = fixture({ "a.md": block(null) });
  let failed = false;
  f.onSave = () => { if (!failed) { failed = true; throw new Error("disk full"); } };
  await f.scan();
  assert.match(f.messages.at(-1), /disk full/);
  assert.equal(f.action("addNote").length, 0);
  await f.scan();
  f.checkSuccess();
  assert.equal(f.db.size, 1);
});

test("rejecting an addition checkpoint never sends the batch or leaves unsent rows pending", async () => {
  const f = fixture({ "a.md": block(null, "A") + "\n" + block(null, "B") });
  f.plugin.settings.Defaults["Add File Link"] = true;
  f.onSave = (data) => { if (data.settings.syncState.pending["a.md"]) throw new Error("disk full"); };
  await f.scan();
  assert.match(f.messages.at(-1), /disk full/);
  assert.equal(f.action("addNotes").length + f.action("addNote").length, 0);
  assert.deepEqual(f.saved.settings.syncState.pending, {});
  f.onSave = null;
  await f.restart();
  await f.scan();
  f.checkSuccess();
  assert.equal(f.db.size, 2);
});

test("batch additions and preflight obey the UTF-8 request budget across files", async () => {
  const large = "字".repeat(90000);
  const f = fixture({ "a.md": [0, 1].map((i) => block(null, large + i)).join("\n"),
    "b.md": [2, 3, 4, 5].map((i) => block(null, large + i)).join("\n") });
  f.plugin.settings.Defaults["Add File Link"] = true;
  await f.scan();
  f.checkSuccess();
  for (const action of ["canAddNotesWithErrorDetail", "addNotes"]) {
    const batches = f.action(action);
    assert.deepEqual(batches.map((batch) => batch.notes.length), [3, 3]);
    for (const params of batches) {
      assert.ok(Buffer.byteLength(JSON.stringify({ action, params, version: 6 })) <= 1024 * 1024);
    }
  }
  assert.equal(f.db.size, 6);
  assert.equal(f.action("createDeck").length, 1);
  assert.equal(f.contents["a.md"].match(/<!--ID: /g).length, 2);
  assert.equal(f.contents["b.md"].match(/<!--ID: /g).length, 4);
});

test("an unconfirmed linked request never attaches an old copy after restarting", async () => {
  const f = fixture({ "a.md": block(null, "A") + "\n" + block(null, "B") });
  f.plugin.settings.Defaults["Add File Link"] = true;
  f.seed(70, { front: 'question<br><a href="obsidian://open?vault=test&file=a.md" class="obsidian-link">Obsidian</a>',
    back: "A", tags: ["private"] });
  f.intercept = (action) => { if (action === "addNotes") throw new Error("request interrupted"); };
  await f.scan();
  assert.equal(f.db.size, 1);
  f.intercept = null;
  await f.restart();
  await f.scan();
  assert.match(f.messages.at(-1), /pending-add/);
  assert.equal(f.action("addNotes").length + f.action("addNote").length, 0);
  assert.doesNotMatch(f.contents["a.md"], /ID:/);
  assert.deepEqual(f.db.get(70).tags, ["private"]);
  assert.equal(f.saved.settings.syncState.pending["a.md"].length, 2);
});

test("CRLF files keep unrelated whitespace, existing IDs and insertion boundaries on forced rescans", async () => {
  const original = [block(null), "extra", "", "<!--ID: 556-->", "#b first #a answer #e",
    "#b old #a answer #e", "<!--ID: 42-->"].join("\n").replaceAll("\n", "\r\n");
  const f = fixture({ "a.md": original });
  f.seed(42, { front: "old" });
  f.plugin.settings.CUSTOM_REGEXPS.Basic = "#b (.*?) #a (.*?) #e";
  await f.scan();
  f.checkSuccess();
  const expected = original.replace("\r\nEND", "\r\n<!--ID: 100001-->\r\nEND")
    .replace("answer #e\r\n", "answer #e\r\n<!--ID: 100002-->\r\n");
  assert.equal(f.contents["a.md"], expected);
  f.plugin.file_hashes = {};
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("multi").length, 0);
  assert.equal(f.contents["a.md"], expected);
});

test("conflicting updates and deletion directives cannot race on the same ID", async () => {
  const f = fixture({ "a.md": block(17, "first"), "b.md": block(17, "second"), "c.md": block(18, "edit"),
    "d.md": "DEL\nID: 18", "e.md": block(19, "ok") });
  [17, 18, 19].forEach((id) => f.seed(id));
  await f.scan();
  assert.equal(f.db.get(17).fields.Back.value, "answer");
  assert.equal(f.db.get(18).fields.Back.value, "answer");
  assert.equal(f.db.get(19).fields.Back.value, "ok");
  assert.deepEqual(Object.keys(f.saved["File Hashes"]), ["e.md"]);
  assert.equal(f.contents["d.md"], "DEL\nID: 18");
});

test("a failed final save cannot hide the file in the current session", async () => {
  const f = fixture({ "a.md": block(123, "changed") });
  f.seed(123);
  f.onSave = () => { throw new Error("disk full"); };
  await f.scan();
  assert.match(f.messages.at(-1), /disk full/);
  assert.equal(f.plugin.file_hashes["a.md"], undefined);
  f.onSave = null;
  await f.scan();
  f.checkSuccess();
  assert.equal(f.action("updateNoteFields").length, 0);
  assert.ok(f.saved["File Hashes"]["a.md"]);
});

test("one lost or unreadable Markdown file cannot block healthy files", async () => {
  const f = fixture({ "gone.md": block(121), "ok.md": block(122, "updated") });
  f.seed(122);
  f.plugin.file_hashes["gone.md"] = "old";
  f.plugin.app.vault.read = async (file) => {
    if (file.path === "gone.md") throw new Error("file not found");
    return f.contents[file.path];
  };
  await f.scan();
  assert.match(f.messages.at(-1), /gone.md.*file not found/);
  assert.equal(f.plugin.file_hashes["gone.md"], undefined);
  assert.ok(f.plugin.file_hashes["ok.md"]);
  assert.equal(f.db.get(122).fields.Back.value, "updated");
});
