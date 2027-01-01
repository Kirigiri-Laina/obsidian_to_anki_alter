const { randomUUID: syncUUID } = require("crypto");
const SYNC_BATCH_SIZE = 100;
const SYNC_BATCH_BYTES = 1024 * 1024;
const SYNC_MAX_BYTES = 16 * 1024 * 1024;

function* chunks(items, size = SYNC_BATCH_SIZE) {
  for (let index = 0; index < items.length; index += size) yield items.slice(index, index + size);
}

// Budget for the UTF-8 JSON envelope, action commas and every field value.
// A large individual note can still use the full AnkiConnect request limit.
function* actionBatches(jobs) {
  const overhead = Buffer.byteLength(JSON.stringify(multi([])), "utf8");
  let batch = [];
  let bytes = overhead;
  for (const job of jobs) {
    const size = Buffer.byteLength(JSON.stringify(job.action), "utf8");
    if (batch.length && (batch.length >= SYNC_BATCH_SIZE || bytes + size + 1 > SYNC_BATCH_BYTES)) {
      yield batch;
      batch = [];
      bytes = overhead;
    }
    if (overhead + size > SYNC_MAX_BYTES) {
      job.fail(new Error("Action exceeds AnkiConnect's 16 MiB request limit"));
      continue;
    }
    bytes += size + (batch.length ? 1 : 0);
    batch.push(job);
  }
  if (batch.length) yield batch;
}

function checkedList(result, length, action) {
  if (!Array.isArray(result) || result.length !== length) {
    throw new Error(`Incomplete ${action} response (expected ${length} items)`);
  }
  return result;
}

function noteHash(note) {
  return md5.Md5.hashStr(JSON.stringify(note));
}

// Only model and fields identify a linked addition. Tags and decks can change
// independently, so otherwise identical additions need distinct markers.
function additionKey(note) {
  const fields = Object.keys(note.fields).sort().map((key) => {
    const field = note.fields[key];
    const value = typeof field === "string" ? field : field.value;
    return [key, value.normalize("NFC")];
  });
  return noteHash([note.modelName, fields]);
}

function sourceQuery(file) {
  return '"' + encodeURIComponent(file.path) + '"';
}

async function linkedNoteIds(file) {
  const ids = await invoke("findNotes", { query: sourceQuery(file) });
  if (!Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new Error("Invalid findNotes response for " + file.path);
  }
  return ids;
}

function fieldChanges(fields, current) {
  const changes = {};
  for (const [name, value] of Object.entries(fields)) {
    const old = current.fields?.[name];
    const actual = typeof old === "string" ? old : old?.value;
    if (typeof actual !== "string" || typeof value !== "string") {
      throw new Error(`Missing or invalid field "${name}". Regenerate the note type table`);
    }
    if (actual !== value && actual.normalize("NFC") !== value.normalize("NFC")) changes[name] = value;
  }
  return changes;
}

function tagMap(tags) {
  const result = new Map();
  for (const tag of tags.join(" ").split(/\s+/)) {
    if (tag) result.set(tag.toLowerCase(), tag);
  }
  return result;
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

function syncState(saved = {}) {
  return { config: saved.config, managed: saved.managed ?? {}, pending: saved.pending ?? {} };
}

class FileManager {
  app;
  data;
  files;
  ownFiles;
  file_hashes;
  added_media_set;
  constructor(app, data, files, file_hashes, added_media, options = {}) {
    this.app = app;
    this.data = data;
    this.files = this.findFilesThatAreNotIgnored(files, data);
    this.ownFiles = [];
    this.file_hashes = file_hashes;
    this.added_media_set = new Set(added_media);
    this.syncWarningCount = 0;
    this.failedUpdatePaths = new Set();
    this.noteTypeCache = new Map();
    this._warnSources = [];
    this.state = options.state ?? syncState();
    this.checkpoint = options.checkpoint ?? (async () => {});
    this.progress = options.progress ?? (() => {});
    this.stats = { added: 0, updated: 0, converted: 0, moved: 0, tagged: 0, deleted: 0, media: 0 };
    this.elapsedMs = {};
  }
  async measure(stage, work) {
    const start = Date.now();
    try {
      return await work();
    } finally {
      this.elapsedMs[stage] = (this.elapsedMs[stage] ?? 0) + Date.now() - start;
    }
  }
  _trackWarn(tag, extra) {
    this.syncWarningCount++;
    const msg = extra ? `[syncWarn:${tag}] ${extra}` : `[syncWarn:${tag}]`;
    console.warn(msg);
    if (this._warnSources.length < 5) this._warnSources.push(msg);
  }
  fail(file, action, message) {
    this.failedUpdatePaths.add(file.path);
    this._trackWarn(action, `${file.path}: ${message}`);
  }
  failNote(entry, error) {
    if (entry.failed) return;
    entry.failed = true;
    this.fail(entry.file, "note-update", `note ${entry.parsed.identifier}: ${error}`);
  }
  async runActions(jobs) {
    for (const batch of actionBatches(jobs)) {
      let results;
      try {
        const reply = await invoke("multi", { actions: batch.map((job) => job.action) });
        results = checkedList(reply, batch.length, "multi");
      } catch (error) {
        for (const job of batch) job.fail(error, true);
        // A lost reply may follow a successful write. Never blindly repeat an add.
        throw error;
      }
      for (const [index, job] of batch.entries()) {
        const response = results[index];
        try {
          const result = parse(response);
          if (result === false) throw new Error(`${job.action.action} failed`);
          if (job.done) job.done(result);
          else if (result != null && result !== true) throw new Error(`Invalid ${job.action.action} result`);
        } catch (error) {
          job.fail(error, response?.error == null);
        }
      }
    }
  }
  async getNoteType(name) {
    if (!this.noteTypeCache.has(name)) {
      const model = await invokeAnkiRpc("noteTypes.get", { noteType: { name } });
      this.noteTypeCache.set(name, model);
    }
    return this.noteTypeCache.get(name);
  }
  async convertNoteType(parsed, current) {
    const payload = updateNoteFields(parsed.identifier, parsed.note.fields);
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > SYNC_MAX_BYTES) {
      throw new Error("Target fields exceed the request limit. Conversion skipped");
    }
    let source = await this.getNoteType(current.modelName);
    const target = await this.getNoteType(parsed.note.modelName);
    const fields = parsed.note.fields;
    const targetFields = new Set(target.fields.map((field) => field.name));
    if (Object.keys(fields).some((name) => !targetFields.has(name))) {
      throw new Error(`Unknown target field in ${target.name}; regenerate the fields dictionary`);
    }
    if (target.fields.some((field) => typeof fields[field.name] !== "string")) {
      throw new Error(`Incomplete fields for ${target.name}; regenerate the fields dictionary`);
    }
    if (target.kind === "cloze") {
      const clozeFields = target.templates.flatMap((template) =>
        Array.from(template.questionHtml.matchAll(/{{(?:[^{}:]+:)*cloze:([^{}]+)}}/g),
          (match) => match[1].trim()),
      );
      if (!clozeFields.some((name) => /{{c1::[\s\S]+?}}/.test(fields[name] || ""))) {
        throw new Error("Preserving the forward card requires a c1 deletion in the target Cloze question");
      }
    }
    const cards = [];
    for (const ids of chunks(current.cards)) {
      const info = await invoke("cardsInfo", { cards: ids, fields: ["cardId", "ord"] });
      cards.push(...checkedList(info, ids.length, "cardsInfo"));
    }
    const forward = cards.find((card) => card.ord === 0);
    if (!forward || !current.cards.includes(forward.cardId)) {
      throw new Error("No forward card (ordinal 0 / c1) exists; automatic conversion was skipped");
    }
    const stages = [];
    // Native cloze conversion preserves every ordinal. A single-template bridge
    // removes reverse/additional cloze cards before generating the target cards.
    if ((source.kind === "cloze" || target.kind === "cloze") && cards.length > 1) {
      const bridge = await this.getNoteType("Basic");
      if (bridge.kind !== "normal" || bridge.templates.length !== 1) {
        throw new Error("Cloze conversion requires Basic to have exactly one forward template");
      }
      if (source.id !== bridge.id && target.id !== bridge.id) stages.push(bridge);
    }
    stages.push(target);
    for (const next of stages) {
      const plan = await invokeAnkiRpc("notes.planConversion", {
        source: { id: source.id }, target: { id: next.id },
      });
      const fieldNames = new Set(source.fields.map((field) => field.name));
      await invokeAnkiRpc("notes.convert", {
        ids: [String(parsed.identifier)],
        target: { id: next.id },
        fields: next.fields.map((field) => ({
          target: field.name, source: fieldNames.has(field.name) ? field.name : null,
        })),
        templates: source.kind === "cloze" || next.kind === "cloze" ? [] :
          next.templates.map((template, index) => ({
            target: template.name, source: index === 0 ? source.templates[0].name : null,
          })),
        planToken: plan.token,
      });
      source = next;
    }
    // New cloze numbers can generate cards. Read back the result once.
    const result = await invoke(payload.action, payload.params);
    if (result != null && result !== true) throw new Error("Conversion field update failed");
    const [updated] = checkedList(await invoke("notesInfo", { notes: [parsed.identifier] }), 1, "notesInfo");
    if (updated?.noteId !== current.noteId || updated.modelName !== target.name ||
        !updated.cards?.includes(forward.cardId) || !Array.isArray(updated.tags)) {
      throw new Error("Note-type conversion did not retain the original forward card");
    }
    if (Object.keys(fieldChanges(fields, updated)).length) {
      throw new Error("Anki did not retain the converted fields");
    }
    console.info(`Converted note ${parsed.identifier}: ${current.modelName} -> ${target.name}; retained forward card ${forward.cardId}`);
    this.stats.converted++;
    return updated;
  }
  getUrl(file) {
    return (
      "obsidian://open?vault=" +
      encodeURIComponent(this.data.vault_name) +
      String.raw`&file=` +
      encodeURIComponent(file.path)
    );
  }
  findFilesThatAreNotIgnored(files, data) {
    if (!data.ignored_file_globs.length) return files;
    const ignored = new Set(multimatch(files.map((file) => file.path), data.ignored_file_globs));
    return files.filter((file) => !ignored.has(file.path));
  }
  getFolderPathList(file) {
    let result = [];
    let abstractFile = file;
    while (abstractFile && abstractFile.hasOwnProperty("parent")) {
      result.push(abstractFile.parent);
      abstractFile = abstractFile.parent;
    }
    result.pop(); // Removes top-level vault
    return result;
  }
  getDefaultDeck(file, folder_path_list) {
    let folder_decks = this.data.folder_decks;
    for (let folder of folder_path_list) {
      // Loops over them from innermost folder
      if (folder_decks[folder.path]) {
        return folder_decks[folder.path];
      }
    }
    // If no decks specified
    return this.data.template.deckName;
  }
  getDefaultTags(file, folder_path_list) {
    let folder_tags = this.data.folder_tags;
    let tags_list = [];
    for (let folder of folder_path_list) {
      // Loops over them from innermost folder
      if (folder_tags[folder.path]) {
        tags_list.push(...folder_tags[folder.path].split(" "));
      }
    }
    tags_list.push(...this.data.template.tags);
    return tags_list;
  }
  dataToFileData(file) {
    const folder_path_list = this.getFolderPathList(file);
    return {
      ...this.data,
      template: {
        ...this.data.template,
        deckName: this.getDefaultDeck(file, folder_path_list),
        tags: this.getDefaultTags(file, folder_path_list),
      },
      _syncState: {
        parseError: (message) => {
          this.failedUpdatePaths.add(file.path);
          this._trackWarn("parse", message);
        },
      },
    };
  }
  async initialiseFiles() {
    const changed = [];
    let lastYield = Date.now();
    // Keep the vault's order and bound the number of simultaneous disk reads.
    for (let start = 0; start < this.files.length; start += 8) {
      const batch = this.files.slice(start, start + 8);
      const reads = await Promise.allSettled(batch.map(async (file) => this.app.vault.read(file)));
      for (const [index, file] of batch.entries()) {
        try {
          const read = reads[index];
          if (read.status === "rejected") throw read.reason;
          const content = read.value;
          const hash = md5.Md5.hashStr(content);
          if (hash === this.file_hashes[file.path] && !this.state.pending[file.path]) continue;
          const parsed = new AllFile(
            content,
            file.path,
            this.data.add_file_link ? this.getUrl(file) : "",
            this.dataToFileData(file),
            this.app.metadataCache.getCache(file.path),
          );
          parsed.sourceFile = file;
          parsed.originalHash = hash;
          parsed.scanFile();
          this.ownFiles.push(parsed);
          changed.push(file);
        } catch (error) {
          this.failedUpdatePaths.add(file.path);
          this._trackWarn("scan", `${file.path}: ${error}`);
        }
      }
      if (Date.now() - lastYield > 32) {
        this.progress(`Checked ${start + batch.length}/${this.files.length} Markdown files`);
        await new Promise((resolve) => setTimeout(resolve, 0));
        lastYield = Date.now();
      }
    }
    this.files = changed;
  }
  async fetchNotes(entries, { first = false } = {}) {
    if (!entries.length) return;
    const ids = entries.map((entry) => entry.parsed.identifier);
    let info;
    try {
      info = checkedList(await invoke("notesInfo", { notes: ids }), ids.length, "notesInfo");
    } catch (error) {
      for (const entry of entries) this.failNote(entry, error);
      return;
    }
    for (const [index, entry] of entries.entries()) {
      try {
        const current = unwrapAnkiConnectResult(info[index]);
        if (first && current && !Array.isArray(current) && typeof current === "object" &&
            Object.keys(current).length === 0) {
          entry.missing = true;
          continue;
        }
        if (String(current?.noteId) !== String(ids[index]) || !current.modelName ||
            !Array.isArray(current.cards) || !current.cards.every(Number.isSafeInteger) ||
            !Array.isArray(current.tags) || !current.fields) {
          throw new Error("Missing or mismatched Anki note");
        }
        entry.current = current;
      } catch (error) {
        this.failNote(entry, error);
      }
    }
  }
  async syncFields(batch) {
    const actions = [];
    for (const entry of batch) {
      if (entry.failed || entry.missing) continue;
      const { parsed, current } = entry;
      try {
        if (parsed.note.modelName !== current.modelName) {
          if (entry.created) throw new Error("Pending note type changed in Anki. Check before linking the ID");
          entry.current = await this.convertNoteType(parsed, current);
          continue;
        }
        const fields = fieldChanges(parsed.note.fields, current);
        if (Object.keys(fields).length) {
          if (entry.created && (!entry.token || Object.entries(fields).some(([key, value]) =>
            current.fields[key].value.normalize("NFC") !== value.normalize("NFC") + `<!--${entry.token}-->`))) {
            throw new Error("Pending note changed in Anki. Check its contents before linking the ID");
          }
          actions.push({
            action: updateNoteFields(parsed.identifier, fields),
            done: (result) => {
              if (result != null && result !== true) throw new Error("Invalid updateNoteFields result");
              entry.refresh = true;
              if (!entry.created) this.stats.updated++;
            },
            fail: (error) => this.failNote(entry, error),
          });
        }
      } catch (error) {
        this.failNote(entry, error);
      }
    }
    await this.runActions(actions);
    // An optional reverse template or new cloze number can generate an extra card.
    const changed = batch.filter((entry) => entry.refresh);
    await this.fetchNotes(changed);
    for (const entry of changed) {
      if (entry.failed) continue;
      try {
        if (entry.current.modelName !== entry.parsed.note.modelName ||
            Object.keys(fieldChanges(entry.parsed.note.fields, entry.current)).length) {
          throw new Error("Anki did not retain the updated fields");
        }
      } catch (error) {
        this.failNote(entry, error);
      }
    }
  }
  async syncDecks(entries) {
    const cards = entries.flatMap((entry) =>
      entry.current.cards.map((id) => ({ id, entry })));
    for (const group of chunks(cards)) {
      const locations = new Map();
      try {
        const decks = await invoke("getDecks", { cards: group.map(({ id }) => id) });
        for (const [deck, ids] of Object.entries(decks)) {
          if (!Array.isArray(ids)) throw new Error("Invalid getDecks result");
          for (const id of ids) locations.set(id, deck);
        }
      } catch (error) {
        for (const { entry } of group) this.failNote(entry, error);
        continue;
      }
      const moves = [];
      for (const card of group) {
        const { id, entry } = card;
        if (!locations.has(id)) this.failNote(entry, `Unknown deck for card ${id}`);
        else if (locations.get(id) !== entry.file.target_deck) moves.push(card);
      }
      const jobs = [];
      const eligible = moves.filter(({ entry }) => !entry.failed);
      for (const [deck, matches] of groupBy(eligible, (card) => card.entry.file.target_deck)) {
        jobs.push({
          action: changeDeck(matches.map(({ id }) => id), deck),
          done: (result) => {
            if (result != null && result !== true) throw new Error("Invalid changeDeck result");
            this.stats.moved += matches.length;
          },
          fail: (error) => matches.forEach(({ entry }) => this.failNote(entry, error)),
        });
      }
      await this.runActions(jobs);
    }
  }
  async syncTags(entries) {
    for (const entry of entries) {
      const { parsed, current, file } = entry;
      const wanted = tagMap([managedTagsForNote(file, parsed)]);
      const actual = tagMap(current.tags);
      const previous = tagMap([this.state.managed[parsed.identifier] || ""]);
      entry.add = [...wanted].filter(([tag]) => !actual.has(tag)).map(([, spelling]) => spelling);
      // Only claim tags the plugin added or already owned. A pre-existing
      // personal tag that happens to match a file tag stays personal.
      entry.keep = [...wanted].filter(([tag]) => previous.has(tag) || !actual.has(tag) || entry.created)
        .map(([, spelling]) => spelling);
      entry.remove = [...actual].filter(([tag]) => previous.has(tag) && !wanted.has(tag))
        .map(([, spelling]) => spelling);
    }
    for (const [key, makeRequest] of [["add", addTags], ["remove", removeTags]]) {
      const eligible = entries.filter((entry) => !entry.failed && entry[key].length);
      const jobs = [];
      for (const [tags, group] of groupBy(eligible, (entry) => entry[key].sort().join(" "))) {
        jobs.push({
          action: makeRequest(group.map((entry) => entry.parsed.identifier), tags),
          done: (result) => {
            if (result != null && result !== true) throw new Error("Invalid tag update result");
            if (key === "add") {
              for (const { parsed, keep, remove } of group) {
                // If removal fails, the next scan still knows which old tags to retire.
                this.state.managed[parsed.identifier] = [...keep, ...remove].join(" ");
              }
            }
          },
          fail: (error) => group.forEach((entry) => this.failNote(entry, error)),
        });
      }
      await this.runActions(jobs);
    }
    for (const entry of entries) {
      if (entry.failed) continue;
      const id = entry.parsed.identifier;
      if (entry.keep.length) this.state.managed[id] = entry.keep.join(" ");
      else delete this.state.managed[id];
      if (entry.add.length || entry.remove.length) this.stats.tagged++;
    }
  }
  async syncEntries(entries) {
    let processed = 0;
    for (const batch of chunks(entries)) {
      await this.fetchNotes(batch, { first: true });
      await this.syncFields(batch);
      const valid = batch.filter((entry) => !entry.failed && !entry.missing);
      await this.syncDecks(valid);
      await this.syncTags(valid.filter((entry) => !entry.failed));
      for (const entry of batch) {
        if (entry.created && entry.missing) this.failNote(entry, "New note no longer exists in Anki");
        if (!entry.failed && !entry.missing) {
          entry.file.card_ids.push(...entry.current.cards);
          if (entry.created) entry.file.note_ids[entry.index] = entry.parsed.identifier;
        }
        // Release remote HTML before fetching the next batch.
        delete entry.current;
        delete entry.add;
        delete entry.remove;
        delete entry.keep;
      }
      processed += batch.length;
      this.progress(`Checked ${processed}/${entries.length} notes`);
    }
  }
  async syncMedia() {
    const pending = new Map();
    for (const file of this.ownFiles) {
      for (const link of file.formatter.detectedMedia) {
        if (this.added_media_set.has(link)) continue;
        if (!pending.has(link)) pending.set(link, []);
        pending.get(link).push(file);
      }
    }
    const jobs = [];
    for (const [link, files] of pending) {
      const fail = (error) => files.forEach((file) => this.fail(file, "media", `${link}: ${error}`));
      try {
        const source = this.app.metadataCache.getFirstLinkpathDest(link, files[0].path);
        if (!source) throw new Error("Media file not found");
        const path = this.app.vault.adapter.getFullPath(source.path);
        const filename = path$1.basename(link);
        jobs.push({
          action: storeMediaFileByPath(filename, path),
          done: (name) => {
            if (name !== filename) throw new Error("Anki did not confirm the requested filename");
            this.added_media_set.add(link);
            this.stats.media++;
          },
          fail,
        });
      } catch (error) {
        fail(error);
      }
    }
    await this.runActions(jobs);
  }
  async syncDeletions() {
    const jobs = [];
    for (const file of this.ownFiles) {
      if (!file.notes_to_delete.length) continue;
      try {
        const source = file.sourceFile;
        if (source && (file.path !== source.path || await this.app.vault.read(source) !== file.original_file)) {
          throw new Error("Markdown changed before deletion. Kept the note for the next scan");
        }
      } catch (error) {
        this.fail(file, "delete", error);
        continue;
      }
      for (const id of new Set(file.notes_to_delete)) {
        jobs.push({
          action: deleteNotes([id]),
          done: (result) => {
            if (result != null && result !== true) throw new Error("Invalid deletion result");
            file.deleted.add(id);
            delete this.state.managed[id];
            this.stats.deleted++;
          },
          fail: (error) => this.fail(file, "delete", `note ${id}: ${error}`),
        });
      }
    }
    await this.runActions(jobs);
  }
  async linkedCandidates(file, pending) {
    const unknown = pending.filter((item) => !item.id && item.key && Number.isSafeInteger(item.after));
    const candidates = new Map();
    if (!unknown.length || !file.url) return candidates;
    const after = unknown.reduce((min, item) => Math.min(min, item.after), Infinity);
    const ids = (await linkedNoteIds(file)).filter((id) => id > after);
    for (const batch of chunks(ids)) {
      const notes = checkedList(await invoke("notesInfo", { notes: batch }), batch.length, "notesInfo");
      for (const [index, note] of notes.entries()) {
        const remote = unwrapAnkiConnectResult(note);
        if (remote?.noteId !== batch[index] || !remote.fields) throw new Error("Invalid pending note lookup");
        const key = additionKey(remote);
        if (!candidates.has(key)) candidates.set(key, []);
        candidates.get(key).push(remote.noteId);
      }
    }
    return candidates;
  }
  async recoverAdditions(file) {
    const pending = this.state.pending[file.path] ?? [];
    const additions = file.all_notes_to_add;
    file.note_ids = new Array(additions.length).fill(null);
    const slots = new Map();
    const existing = pending.length ? new Set(file.notes_to_edit.map((parsed) => parsed.identifier)) : null;
    const hashes = additions.map(noteHash);
    // 3.7.0 hashed the untrimmed TARGET DECK value.
    const legacy = pending.length && file.rawTargetDeck && file.rawTargetDeck !== file.target_deck
      ? additions.map((note) => noteHash({ ...note, deckName: file.rawTargetDeck })) : [];
    const linked = await this.linkedCandidates(file, pending);
    const unresolved = [];
    const claimed = new Set();
    let positions;
    for (const record of pending) {
      if (record.id && existing.has(record.id)) continue;
      if (!record.id) {
        // A lost response is never proof of failure. Exclude all previously
        // linked IDs, including earlier copies of deliberately repeated notes.
        const found = record.token ? await invoke("findNotes", { query: record.token }) :
          (linked.get(record.key) ?? []).filter((id) => id > record.after);
        if (!Array.isArray(found) || found.length !== 1 || !Number.isSafeInteger(found[0]) || found[0] <= 0) {
          this.fail(file, "pending-add", `Check addition ${record.index + 1} in Anki using ${record.token || sourceQuery(file)}`);
          file.blockAdditions = true;
          unresolved.push(record);
          continue;
        }
        record.id = found[0];
        if (existing.has(record.id)) continue;
      }
      let index = record.index;
      if (record.source !== file.originalHash || !record.hash ||
          (hashes[index] !== record.hash && legacy[index] !== record.hash)) {
        // Index once even when a formatter changed a file with many pending IDs.
        if (!positions) {
          positions = new Map();
          for (const list of [hashes, legacy]) {
            list.forEach((hash, i) => positions.set(hash, positions.has(hash) ? null : i));
          }
        }
        index = positions.get(record.hash);
      }
      if (!Number.isSafeInteger(index) || slots.has(index) || claimed.has(record.id)) {
        this.fail(file, "pending-add", `Check Anki note ${record.id} before inserting its ID into changed Markdown`);
        file.blockAdditions = true;
        unresolved.push(record);
        continue;
      }
      claimed.add(record.id);
      record.index = index;
      record.hash = hashes[index];
      record.source = file.originalHash;
      slots.set(index, record);
    }
    const remaining = [...unresolved, ...slots.values()];
    if (remaining.length) this.state.pending[file.path] = remaining;
    else delete this.state.pending[file.path];
    file.slots = slots;
    file.addHashes = hashes;
  }
  async validateAdditions(batch) {
    if (batch.length < 2 || this.singleAdds) return batch;
    // Some v6 implementations reject the whole batch for one invalid note.
    // Validate before recording intent so rejected rows remain retryable.
    const notes = batch.map((job) => job.action.params.note);
    let checks;
    try {
      checks = checkedList(await invoke("canAddNotesWithErrorDetail", { notes }), notes.length, "canAddNotesWithErrorDetail");
    } catch (error) {
      if (error !== "unsupported action") throw error;
      this.singleAdds = true;
      return batch;
    }
    return batch.filter((job, index) => {
      const check = checks[index];
      if (check?.canAdd === true) return true;
      job.fail(check?.error || "Anki did not validate this note");
      return false;
    });
  }
  async addBatch(batch) {
    for (const job of batch) (this.state.pending[job.file.path] ??= []).push(job.record);
    try {
      // Includes acknowledged IDs from the previous batch.
      await this.checkpoint();
    } catch (error) {
      for (const job of batch) this.forgetPending(job.file, job.record);
      throw error;
    }
    if (batch.length === 1 || this.singleAdds) return this.runActions(batch);
    let ids;
    try {
      // multi(addNote, ...) schedules a separate collection write per note.
      const notes = batch.map((job) => job.action.params.note);
      ids = checkedList(await invoke("addNotes", { notes }), batch.length, "addNotes");
      const added = ids.filter((id) => id !== null);
      if (new Set(added).size !== added.length || ids.some((id, index) =>
        id !== null && (!Number.isSafeInteger(id) || id <= (batch[index].record.after ?? 0)))) {
        throw new Error("Invalid or repeated ID in addNotes response");
      }
    } catch (error) {
      // Only a missing method proves the write never started. A transport
      // failure or malformed success must leave the checkpoint intact.
      if (error === "unsupported action") {
        this.singleAdds = true;
        return this.runActions(batch);
      }
      for (const job of batch) job.fail(error, true);
      throw error;
    }
    for (const [index, id] of ids.entries()) {
      if (id === null) batch[index].fail("Anki rejected this note");
      else batch[index].done(id);
    }
  }
  async syncAdditions() {
    const jobs = [];
    for (const file of this.ownFiles) {
      if (!file.all_notes_to_add.length && !this.state.pending[file.path]) continue;
      await this.recoverAdditions(file);
      if (file.blockAdditions) continue;
      const additions = file.all_notes_to_add;
      const keys = file.url ? additions.map(additionKey) : [];
      const byKey = groupBy(keys, (key) => key);
      let after;
      for (const [index, note] of additions.entries()) {
        if (file.slots.has(index)) continue;
        const field = Object.keys(note.fields).find((key) => note.fields[key].trim());
        if (!field) {
          this.fail(file, "addNote", `addition ${index + 1}: empty fields`);
          continue;
        }
        const record = { index, hash: file.addHashes[index], source: file.originalHash };
        let payload = note;
        if (byKey.get(keys[index])?.length === 1 && Object.values(note.fields).some((value) => value.includes(file.url))) {
          // A source link and a unique field set let us recover a missing
          // reply without rewriting every new note to remove a marker.
          after ??= (await linkedNoteIds(file)).reduce((max, id) => Math.max(max, id), 0);
          record.after = after;
          record.key = keys[index];
        } else {
          // Unlinked or identical notes need independent, searchable markers.
          record.token = "otapending" + syncUUID().replaceAll("-", "");
          const fields = { ...note.fields, [field]: note.fields[field] + `<!--${record.token}-->` };
          payload = { ...note, fields };
        }
        jobs.push({
          file, record,
          action: addNote(payload),
          done: (id) => {
            if (!Number.isSafeInteger(id) || id <= (record.after ?? 0)) throw new Error("Invalid addNote ID");
            record.id = id;
            file.slots.set(index, record);
            this.stats.added++;
          },
          fail: (error, uncertain) => {
            if (!uncertain) this.forgetPending(file, record);
            this.fail(file, "addNote", `addition ${index + 1}: ${error}`);
          },
        });
      }
    }
    const decks = groupBy(jobs, (job) => job.action.params.note.deckName);
    const failed = new Set();
    await this.runActions(Array.from(decks, ([deck, group]) => ({
      action: createDeck(deck),
      done: (id) => {
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid createDeck result");
      },
      fail: (error) => {
        failed.add(deck);
        for (const file of new Set(group.map((job) => job.file))) this.fail(file, "createDeck", error);
      },
    })));
    let created;
    try {
      const eligible = jobs.filter((job) => !failed.has(job.action.params.note.deckName));
      for (const group of actionBatches(eligible)) {
        const batch = await this.validateAdditions(group);
        if (batch.length) await this.addBatch(batch);
        this.progress(`Added ${this.stats.added}/${jobs.length} notes`);
      }
    } finally {
      // Keep the verified prefix even if a later batch lost its response.
      created = await this.confirmAdditions();
    }
    return created;
  }
  async confirmAdditions() {
    const created = [];
    for (const file of this.ownFiles) {
      if (!file.slots) continue;
      for (const [index, record] of file.slots) {
        const parsed = { identifier: record.id, note: file.all_notes_to_add[index] };
        created.push({ file, parsed, token: record.token, created: true, index });
      }
    }
    if (created.length) {
      // Persist recovered IDs before removing their temporary markers.
      await this.checkpoint();
      await this.syncEntries(created);
    }
    return new Set(created.map((entry) => entry.parsed.identifier));
  }
  forgetPending(file, record) {
    const records = this.state.pending[file.path];
    if (!records) return;
    const remaining = records.filter((item) => item !== record);
    if (remaining.length) this.state.pending[file.path] = remaining;
    else delete this.state.pending[file.path];
  }
  async writeBack(file, obFile) {
    const insert = file.note_ids.some(Boolean);
    if (!insert && !file.deleted.size) return;
    try {
      let written;
      const apply = (content) => {
        if (obFile.path !== file.path) throw new Error("Markdown was renamed during sync");
        const target = content === file.original_file ? file :
          file.rebaseFrontmatter(content, this.app.metadataCache.getCache(file.path));
        if (!target) {
          throw new Error("Markdown changed during sync. Original text preserved, retrying next scan");
        }
        target.file = content;
        if (insert) target.writeIDs();
        if (file.deleted.size) target.removeEmpties(file.deleted);
        written = target.file;
        return written;
      };
      const vault = this.app.vault;
      if (vault.process) await vault.process(obFile, apply);
      else await vault.modify(obFile, apply(await vault.read(obFile)));
      if (written == null) throw new Error("Markdown write was not confirmed");
      file.file = written;
      const records = this.state.pending[file.path];
      if (records) {
        const linked = new Set(file.note_ids.filter(Boolean));
        const remaining = records.filter((record) => !linked.has(record.id));
        if (remaining.length) this.state.pending[file.path] = remaining;
        else delete this.state.pending[file.path];
      }
    } catch (error) {
      this.fail(file, "write-back", error);
    }
  }
  checkConflicts(entries) {
    const byId = groupBy(entries, (entry) => entry.parsed.identifier);
    const deleted = new Set(this.ownFiles.flatMap((file) => file.notes_to_delete));
    for (const [id, group] of byId) {
      if (!deleted.has(id) && group.length === 1) continue;
      if (!deleted.has(id)) {
        const targets = new Set(group.map(({ parsed, file }) =>
          JSON.stringify([parsed.note, file.global_tags, file.target_deck])));
        if (targets.size === 1) continue;
      }
      for (const entry of group) this.failNote(entry, "Conflicting Markdown instructions for this note ID");
    }
    for (const file of this.ownFiles) {
      file.notes_to_delete = file.notes_to_delete.filter((id) => {
        if (!byId.has(id)) return true;
        this.fail(file, "delete", `Note ${id} also has an update. Kept both the note and its delete marker`);
        return false;
      });
    }
  }
  async syncFiles() {
    const entries = [];
    for (const file of this.ownFiles) {
      file.card_ids = [];
      file.deleted = new Set();
      for (const parsed of file.notes_to_edit) entries.push({ file, parsed });
      for (const { parsed } of file.deferred_id_notes ?? []) entries.push({ file, parsed });
      file.deferred_id_notes = [];
    }
    this.checkConflicts(entries);
    await this.measure("media", () => this.syncMedia());
    await this.measure("existing", () => this.syncEntries(entries.filter((entry) => !entry.failed)));
    try {
      const created = await this.measure("additions", () => this.syncAdditions());
      const deferred = entries.filter((entry) => entry.missing && created.has(entry.parsed.identifier));
      for (const entry of deferred) entry.missing = false;
      if (deferred.length) await this.measure("existing", () => this.syncEntries(deferred));
      await this.measure("deletions", () => this.syncDeletions());
    } finally {
      await this.measure("writeBack", async () => {
        for (const [index, file] of this.ownFiles.entries()) await this.writeBack(file, this.files[index]);
      });
    }
    for (const file of this.ownFiles) file.notes_to_edit = [];
    for (const { file, parsed, failed, missing } of entries) {
      if (failed) continue;
      if (missing) {
        const line = parsed.offset == null ? "" : ":" + file.original_file.slice(0, parsed.offset).split("\n").length;
        this._trackWarn("missingId", `${file.path}${line}: ${parsed.identifier} missing in Anki, skipped`);
      } else {
        file.notes_to_edit.push(parsed);
      }
    }
  }
  getHashes() {
    const hashes = {};
    for (const file of this.ownFiles) {
      if (!this.failedUpdatePaths.has(file.path) && !this.state.pending[file.path]) {
        hashes[file.path] = file.getHash();
      }
    }
    return hashes;
  }
}

class MyPlugin extends obsidian.Plugin {
  settings;
  note_types;
  fields_dict;
  added_media;
  file_hashes;
  async getDefaultSettings() {
    let settings = {
      CUSTOM_REGEXPS: {},
      FILE_LINK_FIELDS: {},
      CONTEXT_FIELDS: {},
      FOLDER_DECKS: {},
      FOLDER_TAGS: {},
      Syntax: {
        "Begin Note": "START",
        "End Note": "END",
        "Begin Inline Note": "STARTI",
        "End Inline Note": "ENDI",
        "Target Deck Line": "TARGET DECK",
        "File Tags Line": "FILE TAGS",
        "Delete Note Line": "DELETE",
        "Frozen Fields Line": "FROZEN",
      },
      Defaults: {
        "Scan Directory": "",
        Tag: "Obsidian_to_Anki",
        Deck: "Default",
        "Scheduling Interval": 0,
        "Add File Link": false,
        "Add Context": false,
        CurlyCloze: false,
        "CurlyCloze - Highlights to Clozes": false,
        "ID Comments": true,
        "Add Obsidian Tags": false,
      },
      IGNORED_FILE_GLOBS: DEFAULT_IGNORED_FILE_GLOBS,
    };
    /*Making settings from scratch, so need note types*/
    this.note_types = await invoke("modelNames");
    this.fields_dict = await this.generateFieldsDict();
    for (let note_type of this.note_types) {
      settings["CUSTOM_REGEXPS"][note_type] = "";
      settings.FILE_LINK_FIELDS[note_type] = this.fields_dict[note_type][0];
    }
    return settings;
  }
  async generateFieldsDict(types = this.note_types) {
    let fields_dict = {};
    for (let note_type of types) {
      const field_names = await invoke("modelFieldNames", {
        modelName: note_type,
      });
      fields_dict[note_type] = field_names;
    }
    return fields_dict;
  }
  async loadSettings() {
    const saved = await this.loadData();
    if (saved?.settings) {
      const { syncState: state, ...settings } = saved.settings;
      this.syncState = syncState(state);
      this.fields_dict = saved.fields_dict ?? {};
      this.file_hashes = saved["File Hashes"] ?? {};
      this.added_media = saved["Added Media"] ?? [];
      return settings;
    }
    if (saved && Object.keys(saved).length) throw new Error("Missing settings in data.json");
    this.syncState = syncState();
    this.file_hashes = {};
    this.added_media = [];
    this.settings = await this.getDefaultSettings();
    await this.saveAllData();
    return this.settings;
  }
  async saveAllData() {
    // The previous release expects exactly four top-level keys in data.json.
    const save = async () => this.saveData({
      settings: { ...this.settings, syncState: this.syncState },
      "Added Media": this.added_media,
      "File Hashes": this.file_hashes,
      fields_dict: this.fields_dict,
    });
    const saving = (this.saving ?? Promise.resolve()).then(save);
    this.saving = saving.catch((error) => console.error("Failed to save plugin settings", error));
    await saving;
    this.needsSave = false;
  }
  configHash() {
    const { Defaults, IGNORED_FILE_GLOBS, ...rules } = this.settings;
    const { "Scan Directory": directory, "Scheduling Interval": interval, ...defaults } = Defaults;
    return md5.Md5.hashStr(JSON.stringify([rules, defaults, this.fields_dict, this.app.vault.getName()]));
  }
  regenerateSettingsRegexps() {
    let regexp_section = this.settings["CUSTOM_REGEXPS"];
    // For new note types
    for (let note_type of this.note_types) {
      this.settings["CUSTOM_REGEXPS"][note_type] =
        regexp_section.hasOwnProperty(note_type)
          ? regexp_section[note_type]
          : "";
    }
    // Removing old note types
    for (let note_type of Object.keys(this.settings["CUSTOM_REGEXPS"])) {
      if (!this.note_types.includes(note_type)) {
        delete this.settings["CUSTOM_REGEXPS"][note_type];
      }
    }
  }
  /**
   * Recursively traverse a TFolder and return all TFiles.
   * @param tfolder - The TFolder to start the traversal from.
   * @returns An array of TFiles found within the folder and its subfolders.
   */
  getAllTFilesInFolder(tfolder) {
    const allTFiles = [];
    // Check if the provided object is a TFolder
    if (!(tfolder instanceof obsidian.TFolder)) {
      return allTFiles;
    }
    // Iterate through the contents of the folder
    tfolder.children.forEach((child) => {
      // If it's a TFile, add it to the result
      if (child instanceof obsidian.TFile) {
        allTFiles.push(child);
      } else if (child instanceof obsidian.TFolder) {
        // If it's a TFolder, recursively call the function on it
        const filesInSubfolder = this.getAllTFilesInFolder(child);
        allTFiles.push(...filesInSubfolder);
      }
      // Ignore other types of files or objects
    });
    return allTFiles;
  }
  async scanVault() {
    if (this.scanning) {
      new obsidian.Notice("Anki scan already in progress.");
      return;
    }
    this.scanning = true;
    const start = Date.now();
    let notice;
    let manager;
    try {
      notice = new obsidian.Notice("Scanning Markdown for changes…", 0);
      const directory = this.settings.Defaults["Scan Directory"];
      let files;
      if (directory) {
        const folder = this.app.vault.getAbstractFileByPath(directory);
        if (!(folder instanceof obsidian.TFolder)) throw new Error(`Invalid scan directory: ${directory}`);
        files = this.getAllTFilesInFolder(folder).filter((file) => file.extension === "md");
      } else {
        files = this.app.vault.getMarkdownFiles();
      }
      const state = (this.syncState ??= syncState());
      const config = this.configHash();
      const changedConfig = state.config !== config;
      // Adopt existing caches on upgrade. Later changes to rendering or
      // mapping rules must also invalidate hashes of currently ignored files.
      if (state.config && state.config !== config) this.file_hashes = {};
      state.config = config;
      const settings = JSON.parse(JSON.stringify(this.settings));
      const data = await settingToData(this.app, settings, this.fields_dict);
      manager = new FileManager(this.app, data, files, this.file_hashes, this.added_media, {
        state,
        checkpoint: () => this.saveAllData(),
        progress: (text) => notice.setMessage?.(text),
      });
      await manager.measure("scan", () => manager.initialiseFiles());
      for (const path of manager.failedUpdatePaths) delete this.file_hashes[path];
      for (const file of manager.ownFiles) delete this.file_hashes[file.path];
      try {
        if (manager.ownFiles.length) {
          notice.setMessage?.(`Syncing ${manager.ownFiles.length} changed files…`);
          await manager.syncFiles();
        }
        if (this.configHash() === config && manager.file_hashes === this.file_hashes) {
          Object.assign(this.file_hashes, manager.getHashes());
        }
      } finally {
        if (manager.ownFiles.length || manager.failedUpdatePaths.size || changedConfig || this.needsSave) {
          this.added_media = Array.from(manager.added_media_set);
          try {
            await manager.measure("finalSave", () => this.saveAllData());
          } catch (error) {
            for (const file of manager.ownFiles) delete this.file_hashes[file.path];
            this.needsSave = true;
            throw error;
          }
        }
      }
      if (manager.syncWarningCount) {
        const sources = manager._warnSources.join("\n");
        new obsidian.Notice(
          `Scan finished with ${manager.syncWarningCount} warning(s). ` +
          `${manager.failedUpdatePaths.size} file(s) will retry. Missing IDs are skipped.\n${sources}`,
        );
      } else {
        const seconds = ((Date.now() - start) / 1000).toFixed(2);
        new obsidian.Notice(`Anki sync complete. ${manager.ownFiles.length} changed file(s), ${manager.stats.added} added in ${seconds}s.`);
      }
    } catch (error) {
      console.error("Scan Vault failed", error);
      new obsidian.Notice(`Scan Vault failed. ${error}`);
    } finally {
      this.scanning = false;
      notice?.hide?.();
      if (manager) console.info("Anki sync", manager.stats, "elapsed ms", { ...manager.elapsedMs, total: Date.now() - start });
    }
  }
  async onload() {
    console.log("loading Obsidian_to_Anki...");
    obsidian.addIcon("anki", ANKI_ICON);
    try {
      this.settings = await this.loadSettings();
    } catch (e) {
      console.error("Failed to load Obsidian_to_Anki settings", e);
      new obsidian.Notice(`Failed to load Obsidian_to_Anki settings. ${e}`);
      return;
    }
    this.note_types = Object.keys(this.settings["CUSTOM_REGEXPS"]);
    if (Object.keys(this.fields_dict).length == 0) {
      new obsidian.Notice(
        "Need to connect to Anki to generate fields dictionary...",
      );
      try {
        this.fields_dict = await this.generateFieldsDict();
        new obsidian.Notice("Fields dictionary successfully generated!");
      } catch (e) {
        new obsidian.Notice(
          "Couldn't connect to Anki! Check console for error message.",
        );
        return;
      }
    }
    this.addSettingTab(new SettingsTab(this.app, this));
    this.addRibbonIcon("anki", "Obsidian_to_Anki - Scan Vault", async () => {
      await this.scanVault();
    });
    this.addCommand({
      id: "anki-scan-vault",
      name: "Scan Vault",
      callback: async () => {
        await this.scanVault();
      },
    });
  }
  async onunload() {
    console.log("Saving settings for Obsidian_to_Anki...");
    if (this.settings) await this.saveAllData();
    console.log("unloading Obsidian_to_Anki...");
  }
}
module.exports = MyPlugin;

/* nosourcemap */
