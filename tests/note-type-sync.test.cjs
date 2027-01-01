const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");

const [python, packages, addon, baseline] = process.argv.slice(2);
if (!addon) throw new Error("Usage: node note-type-sync.test.cjs <Python 3.13> <Anki app_packages> <AnkiConnect directory>");
const native = spawn(python, [path.join(__dirname, "native-anki-fixture.py"), packages, addon], {
  stdio: ["pipe", "pipe", "inherit"],
});
const pending = [];
createInterface({ input: native.stdout }).on("line", (line) => {
  let response;
  try { response = JSON.parse(line); } catch { return; }
  const next = pending.shift();
  if (!next) throw new Error(`Unexpected fixture output: ${line}`);
  response.error ? next.reject(new Error(response.error)) : next.resolve(response.result);
});
native.on("exit", (code) => {
  for (const next of pending.splice(0)) next.reject(new Error(`Native fixture exited: ${code}`));
});
function call(message) {
  return new Promise((resolve, reject) => {
    pending.push({ resolve, reject });
    native.stdin.write(JSON.stringify(message) + "\n");
  });
}
const calls = [];
let fault = null;
let loseResponse = null;
class XMLHttpRequest {
  constructor() { this.listeners = {}; }
  addEventListener(event, callback) { this.listeners[event] = callback; }
  open(method, url) { this.url = url; }
  setRequestHeader() {}
  async send(body) {
    const request = JSON.parse(body);
    const rpc = this.url.endsWith("/api/v1");
    calls.push(request);
    try {
      if (fault?.(request)) throw new Error("Injected conversion failure");
      const result = await call(rpc ? { kind: "rpc", method: request.method, params: request.params } :
        { kind: "legacy", action: request.action, params: request.params });
      if (loseResponse?.(request)) return this.listeners.error();
      this.responseText = JSON.stringify(rpc ? { jsonrpc: "2.0", id: 1, result } : { result, error: null });
    } catch (error) {
      this.responseText = JSON.stringify(rpc ? { jsonrpc: "2.0", id: 1, error: { message: error.message } } :
        { result: null, error: error.message });
    }
    this.listeners.load();
  }
}
const context = vm.createContext({
  require: (name) => name === "obsidian" ? { Plugin: class {}, PluginSettingTab: class {}, Notice: class {} } : require(name),
  module: { exports: {} }, exports: {}, XMLHttpRequest, console: { log() {}, info() {}, warn() {}, error() {} },
  Set, Map, Buffer, setTimeout, clearTimeout,
});
vm.runInContext(fs.readFileSync(path.join(__dirname, "../main.js"), "utf8") +
  "\nmodule.exports.__test = { FileManager, AbstractFile, MyPlugin };", context);
const { FileManager, AbstractFile, MyPlugin } = context.module.exports.__test;
const basic = "Basic", reversed = "Basic (and reversed card)", cloze = "Cloze";
function setup(before, target, front) {
  const parsed = { identifier: before.noteId, note: { modelName: target,
    fields: { Front: front || (target === cloze ? "{{c1::updated}} {{c3::new deletion}}" : "updated front"),
      Comment: "updated comment", Back: "updated back" }, tags: ["Obsidian_to_Anki", "synced"] } };
  const data = { ignored_file_globs: [], EXISTING_IDS: [before.noteId], template: { tags: ["Obsidian_to_Anki"] } };
  const file = Object.assign(Object.create(AbstractFile.prototype), {
    path: "fixture.md", data, notes_to_edit: [parsed], all_notes_to_add: [], notes_to_delete: [],
    note_ids: [], deferred_id_notes: [], formatter: { detectedMedia: new Set() },
    target_deck: "Conversion test", global_tags: "file_tag", file: "unchanged", original_file: "unchanged",
    getHash() { return "new-hash"; }, writeIDs() {}, removeEmpties() {},
  });
  const app = { vault: { async modify() { throw new Error("Unexpected Markdown write"); } } };
  const manager = new FileManager(app, data, [], { "fixture.md": "old-hash" }, []);
  manager.ownFiles = [file]; manager.files = [{ path: file.path }];
  return { manager, file, parsed };
}
function verify(before, after, parsed) {
  assert.equal(after.noteId, before.noteId);
  assert.equal(after.modelName, parsed.note.modelName);
  assert.deepEqual(after.fields, parsed.note.fields);
  const forward = before.cards.find((card) => card.ord === 0);
  const retained = after.cards.find((card) => card.ord === 0);
  assert.equal(retained.cardId, forward.cardId, "Forward card ID must survive");
  assert.deepEqual(retained.state, forward.state, "Forward scheduling must survive");
  assert.deepEqual(retained.reviews, forward.reviews, "Forward review history must survive");
  const expectedOrdinals = parsed.note.modelName === cloze ? [0, 2] : parsed.note.modelName === reversed ? [0, 1] : [0];
  assert.deepEqual(after.cards.map((card) => card.ord), expectedOrdinals);
  for (const card of after.cards.filter((card) => card.ord !== 0)) {
    assert(!before.cards.some((old) => old.cardId === card.cardId), "Additional cards must be newly generated");
    assert.equal(card.state[5], 0);
    assert.equal(card.reviews.length, 0);
  }
  assert(after.tags.includes("personal"), "Unmanaged tags must survive conversion");
  assert(after.tags.includes("synced") && after.tags.includes("file_tag"));
  assert(after.cards.every((card) => card.deck === "Conversion test"), "Move every generated card to target deck");
}
let passed = 0;
async function test(name, run) { await run(); passed++; console.log(`PASS ${name}`); }
function linkedImport(path, body) {
  const file = { path };
  const state = { content: "---\ndate modified: before\n---\nTARGET DECK:  Course::New  \n" + body };
  const plugin = Object.assign(Object.create(MyPlugin.prototype), {
    app: {
      vault: {
        getName: () => "Test", getMarkdownFiles: () => [file], read: async () => state.content,
        process: async (_, apply) => { state.content = apply(state.content.replace("modified: before", "modified: after")); },
      },
      metadataCache: { getCache: () => ({}) },
    },
    fields_dict: { [basic]: ["Front", "Comment", "Back"], [cloze]: ["Front", "Comment", "Back"] },
    settings: {
      CUSTOM_REGEXPS: { [basic]: "#b (.*?) #a (.*?) #e", [cloze]: "#c (.*?) #a (.*?) #e" },
      FILE_LINK_FIELDS: {}, CONTEXT_FIELDS: {}, FOLDER_DECKS: {}, FOLDER_TAGS: {}, IGNORED_FILE_GLOBS: [],
      Defaults: { Deck: "Default", Tag: "base", "Scan Directory": "", "ID Comments": true, "Add File Link": true },
      Syntax: { "Begin Note": "START", "End Note": "END", "Begin Inline Note": "STARTI", "End Inline Note": "ENDI",
        "Target Deck Line": "TARGET DECK", "File Tags Line": "FILE TAGS", "Delete Note Line": "DEL", "Frozen Fields Line": "FROZEN" },
    },
    file_hashes: {}, added_media: [],
    async saveData(data) { state.saved = structuredClone(data); },
    async loadData() { return structuredClone(state.saved); },
  });
  state.plugin = plugin;
  state.scan = async () => {
    const start = calls.length;
    await plugin.scanVault();
    return calls.slice(start).flatMap((request) => request.params.actions ?? [request]);
  };
  return state;
}
(async () => {
  for (const source of [basic, reversed, cloze]) {
    for (const target of [basic, reversed, cloze]) {
      if (source === target) continue;
      await test(`${source} -> ${target}: retain forward ID, scheduling, history; refresh extra cards`, async () => {
        const before = await call({ kind: "create", model: source });
        const { manager, parsed, file } = setup(before, target);
        const start = calls.length;
        await manager.syncFiles();
        const updates = calls.slice(start).flatMap((request) => request.params.actions ?? [request])
          .filter((request) => request.action === "updateNoteFields");
        assert.equal(updates.length, 1, "conversion must populate fields exactly once");
        assert.equal(manager.syncWarningCount, 0, manager._warnSources.join("\n"));
        const after = await call({ kind: "snapshot", id: before.noteId });
        verify(before, after, parsed);
        assert.deepEqual([...file.card_ids].sort(), after.cards.map((card) => card.cardId).sort());
        assert.equal(manager.getHashes()[file.path], "new-hash");
      });
    }
  }
  await test("Unchanged type uses field update without conversion RPC", async () => {
    const before = await call({ kind: "create", model: basic });
    const { manager } = setup(before, basic);
    const start = calls.length;
    await manager.syncFiles();
    assert.equal(manager.syncWarningCount, 0);
    assert(!calls.slice(start).some((request) => request.method));
    const after = await call({ kind: "snapshot", id: before.noteId });
    assert.equal(after.fields.Front, "updated front");
    assert.deepEqual(after.cards[0].state, before.cards[0].state);
  });
  await test("Failed conversion blocks field/deck/tag changes and excludes the file hash; retry succeeds", async () => {
    const before = await call({ kind: "create", model: reversed });
    const { manager, file, parsed } = setup(before, cloze);
    fault = (request) => request.method === "notes.convert";
    try { await manager.syncFiles(); } finally { fault = null; }
    assert(manager.failedUpdatePaths.has(file.path));
    assert.equal(manager.getHashes()[file.path], undefined);
    assert.equal(file.notes_to_edit.length, 0);
    assert.deepEqual(await call({ kind: "snapshot", id: before.noteId }), before);
    file.notes_to_edit = [parsed];
    const retry = new FileManager(manager.app, manager.data, [], manager.file_hashes, []);
    retry.ownFiles = [file]; retry.files = manager.files;
    await retry.syncFiles();
    verify(before, await call({ kind: "snapshot", id: before.noteId }), parsed);
  });
  await test("Interrupted conversion through Basic resumes while retaining the forward card", async () => {
    const before = await call({ kind: "create", model: reversed });
    const { manager, file, parsed } = setup(before, cloze);
    let conversions = 0;
    fault = (request) => request.method === "notes.convert" && ++conversions === 2;
    try { await manager.syncFiles(); } finally { fault = null; }
    const intermediate = await call({ kind: "snapshot", id: before.noteId });
    assert.equal(intermediate.modelName, basic);
    assert.equal(intermediate.cards[0].cardId, before.cards[0].cardId);
    assert(manager.failedUpdatePaths.has(file.path));
    file.notes_to_edit = [parsed];
    const retry = new FileManager(manager.app, manager.data, [], {}, []);
    retry.ownFiles = [file]; retry.files = manager.files;
    await retry.syncFiles();
    verify(before, await call({ kind: "snapshot", id: before.noteId }), parsed);
  });
  await test("Cloze without c1 is rejected before any conversion", async () => {
    const before = await call({ kind: "create", model: basic });
    const { manager } = setup(before, cloze, "{{c2::no forward deletion}}");
    await manager.syncFiles();
    assert(manager.failedUpdatePaths.has("fixture.md"));
    assert.deepEqual(await call({ kind: "snapshot", id: before.noteId }), before);
  });
  await test("Source Cloze without ordinal 0 is rejected without losing history", async () => {
    const before = await call({ kind: "create", model: cloze, front: "{{c2::only second deletion}}" });
    const { manager } = setup(before, basic);
    await manager.syncFiles();
    assert(manager.failedUpdatePaths.has("fixture.md"));
    assert.deepEqual(await call({ kind: "snapshot", id: before.noteId }), before);
  });
  await test("Field update failures after conversion leave the file eligible for retry", async () => {
    const before = await call({ kind: "create", model: basic });
    const { manager, file } = setup(before, reversed);
    fault = (request) => request.action === "updateNoteFields";
    try { await manager.syncFiles(); } finally { fault = null; }
    assert(manager.failedUpdatePaths.has(file.path));
    assert.equal(manager.getHashes()[file.path], undefined);
    const after = await call({ kind: "snapshot", id: before.noteId });
    assert.equal(after.cards[0].cardId, before.cards[0].cardId);
    assert.deepEqual(after.cards[0].state, before.cards[0].state);
  });
  await test("Deferred ID resolution also converts types before field updates", async () => {
    const before = await call({ kind: "create", model: reversed });
    const { manager, file, parsed } = setup(before, cloze);
    file.notes_to_edit = []; file.deferred_id_notes = [{ parsed }];
    await manager.syncFiles();
    assert.equal(manager.syncWarningCount, 0, manager._warnSources.join("\n"));
    verify(before, await call({ kind: "snapshot", id: before.noteId }), parsed);
    assert.equal(file.deferred_id_notes.length, 0);
  });
  await test("Scan Vault parses Markdown types, invalidates failed hashes, and retries unchanged Markdown", async () => {
    const before = await call({ kind: "create", model: reversed });
    const content = `START\nCloze\nFront: {{c1::updated}} {{c3::new}}\nComment: updated comment\nBack: updated back\n<!--ID: ${before.noteId}-->\nEND`;
    const file = { path: "fixture.md" };
    let saved = 0;
    const plugin = Object.assign(Object.create(MyPlugin.prototype), {
      app: { vault: { getName: () => "Test", getAbstractFileByPath: () => null,
        getMarkdownFiles: () => [file], read: async () => content,
        modify: async () => { throw new Error("Existing note ID must remain unchanged"); } },
        metadataCache: { getCache: () => ({}) } },
      fields_dict: { [basic]: ["Front", "Comment", "Back"], [reversed]: ["Front", "Comment", "Back"],
        [cloze]: ["Front", "Comment", "Back"] },
      settings: { CUSTOM_REGEXPS: {}, FILE_LINK_FIELDS: {}, CONTEXT_FIELDS: {}, FOLDER_DECKS: {}, FOLDER_TAGS: {},
        IGNORED_FILE_GLOBS: [], Defaults: { Deck: "Conversion test", Tag: "Obsidian_to_Anki", "Scan Directory": "",
          CurlyCloze: true, "CurlyCloze - Highlights to Clozes": true, "ID Comments": true },
        Syntax: { "Begin Note": "START", "End Note": "END", "Begin Inline Note": "STARTI", "End Inline Note": "ENDI",
          "Target Deck Line": "TARGET DECK", "File Tags Line": "FILE TAGS", "Delete Note Line": "DEL", "Frozen Fields Line": "FROZEN" } },
      file_hashes: { [file.path]: "old-hash" }, added_media: [], async saveAllData() { saved++; },
    });
    fault = (request) => request.method === "notes.convert";
    try { await plugin.scanVault(); } finally { fault = null; }
    assert.equal(saved, 1, "Scan must finish and persist cache invalidation");
    assert.equal(plugin.file_hashes[file.path], undefined, "Remove the old hash as well as skipping a new one");
    assert.deepEqual(await call({ kind: "snapshot", id: before.noteId }), before);
    await plugin.scanVault();
    assert.equal(saved, 2);
    assert(plugin.file_hashes[file.path]);
    const after = await call({ kind: "snapshot", id: before.noteId });
    assert.equal(after.modelName, cloze);
    assert.equal(after.cards[0].cardId, before.cards[0].cardId);
    assert.deepEqual(after.cards[0].state, before.cards[0].state);
    assert.deepEqual(after.cards[0].reviews, before.cards[0].reviews);
    assert.deepEqual(after.cards.map((card) => card.ord), [0, 2]);
  });
  await test("Native additions preserve intentional duplicates without leaving recovery tags or fields", async () => {
    const data = { ignored_file_globs: [], template: { tags: ["base"] } };
    const note = { deckName: "New deck", modelName: basic, tags: ["base", "course"],
      fields: { Front: "new question", Comment: "", Back: "new answer" },
      options: { allowDuplicate: true, duplicateScope: "deck" } };
    const file = Object.assign(Object.create(AbstractFile.prototype), {
      data, path: "new.md", target_deck: note.deckName, original_file: "new", file: "new",
      notes_to_edit: [], notes_to_delete: [], all_notes_to_add: [note, note],
      formatter: { detectedMedia: new Set() }, writeIDs() { this.file = this.note_ids.join(","); },
    });
    let content = "new";
    const app = { vault: { process: async (source, apply) => { content = apply(content); } } };
    const manager = new FileManager(app, data, [], {}, []);
    manager.ownFiles = [file];
    manager.files = [{ path: file.path }];
    await manager.syncFiles();
    assert.equal(manager.syncWarningCount, 0, manager._warnSources.join("\n"));
    assert.equal(content, file.note_ids.join(","));
    assert.equal(new Set(file.note_ids).size, 2);
    for (const id of file.note_ids) {
      const after = await call({ kind: "snapshot", id });
      assert.deepEqual(after.fields, note.fields);
      assert.deepEqual(after.tags.sort(), ["base", "course"]);
      assert.equal(after.cards[0].deck, note.deckName);
    }
    const tags = await call({ kind: "legacy", action: "getTags", params: {} });
    assert(!tags.some((tag) => /ota_?pending/.test(tag)), "No temporary tags in the registry");
  });
  await test("157 mixed additions map back to their original text despite YAML edits and parser order", async () => {
    const path = "Test/单词/Batch 5.md";
    const body = Array.from({ length: 157 }, (_, i) => i % 3 === 0 ?
      `#c {{c1::item ${i}}} #a answer #e` : `#b item ${i} #a answer #e`).join("\n") + "\n";
    const state = linkedImport(path, body);
    const requests = await state.scan();
    assert.deepEqual(requests.filter((r) => r.action === "addNotes").map((r) => r.params.notes.length), [100, 57]);
    assert(!requests.some((r) => ["addNote", "updateNoteFields", "changeDeck"].includes(r.action)));
    assert.equal(state.saved.settings.syncState.pending[path], undefined);
    assert(state.saved["File Hashes"][path]);
    assert(state.content.startsWith("---\ndate modified: after\n---\n"));
    assert(state.content.replace(/<!--ID: \d+-->\n/g, "").endsWith(body));
    const ids = [...state.content.matchAll(/<!--ID: (\d+)-->/g)].map((match) => Number(match[1]));
    assert.equal(ids.length, 157);
    assert.equal(new Set(ids).size, 157);
    for (const [i, id] of ids.entries()) {
      const after = await call({ kind: "snapshot", id });
      assert.equal(after.modelName, i % 3 === 0 ? cloze : basic);
      const front = i % 3 === 0 ? `{{c1::item ${i}}}` : `item ${i}`;
      assert.equal(after.fields.Front, front + '<br><a href="obsidian://open?vault=Test&file=' +
        encodeURIComponent(path) + '" class="obsidian-link">Obsidian</a>');
      assert.equal(after.cards[0].deck, "Course::New");
    }
    assert.equal((await state.scan()).length, 0);
    state.plugin.file_hashes = {};
    const recheck = await state.scan();
    assert(recheck.every((r) => ["notesInfo", "getDecks"].includes(r.action)));
    assert(state.saved["File Hashes"][path]);
  });
  await test("a lost native addNotes reply recovers linked IDs with non-ASCII paths and existing copies", async () => {
    const path = "Test/恢复/Batch 6.md";
    const body = "#b first #a one #e\n#b second #a two #e\n";
    const prior = linkedImport(path, body);
    await prior.scan();
    assert(prior.saved["File Hashes"][path]);
    const state = linkedImport(path, body);
    loseResponse = (request) => request.action === "addNotes";
    try { await state.scan(); } finally { loseResponse = null; }
    assert.equal(state.saved.settings.syncState.pending[path].length, 2);
    assert(!state.content.includes("ID:"));
    state.plugin.settings = await state.plugin.loadSettings();
    const retry = await state.scan();
    assert(!retry.some((r) => ["addNote", "addNotes", "updateNoteFields"].includes(r.action)));
    assert(state.saved["File Hashes"][path]);
    assert.equal(state.saved.settings.syncState.pending[path], undefined);
    const expected = await call({ kind: "legacy", action: "findNotes", params: { query: '"' + encodeURIComponent(path) + '"' } });
    assert.equal(expected.length, 4);
    const linked = [...(prior.content + state.content).matchAll(/<!--ID: (\d+)-->/g)].map((m) => Number(m[1]));
    assert.deepEqual(linked.sort(), expected.sort());
  });
  console.log(`${passed} native Anki integration tests passed; only a temporary collection was used.`);
  if (baseline) await require("./benchmark.cjs")({ call, calls, XMLHttpRequest }, baseline);
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => native.stdin.end());
