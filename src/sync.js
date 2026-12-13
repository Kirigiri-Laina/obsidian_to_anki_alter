function difference(setA, setB) {
  let _difference = new Set(setA);
  for (let elem of setB) {
    _difference.delete(elem);
  }
  return _difference;
}
class FileManager {
  app;
  data;
  files;
  ownFiles;
  file_hashes;
  requests_1_result;
  added_media_set;
  constructor(app, data, files, file_hashes, added_media) {
    this.app = app;
    this.data = data;
    this.files = this.findFilesThatAreNotIgnored(files, data);
    this.ownFiles = [];
    this.file_hashes = file_hashes;
    this.added_media_set = new Set(added_media);
    this.syncWarningCount = 0;
    this.missingIdPaths = new Set();
    this.failedUpdatePaths = new Set();
    this.noteTypeCache = new Map();
    this._warnSources = [];
  }
  _trackWarn(tag, extra) {
    this.syncWarningCount++;
    const msg = extra ? `[syncWarn:${tag}] ${extra}` : `[syncWarn:${tag}]`;
    console.warn(msg);
    this._warnSources.push(msg);
  }
  failNoteUpdate(file, parsed, error) {
    this.failedUpdatePaths.add(file.path);
    this._trackWarn("note-update", `${file.path}, note ${parsed.identifier}: ${error}`);
  }
  checkNoteUpdateResults(file, notes, batch) {
    let results;
    try {
      results = unwrapAnkiConnectResult(batch);
      if (!Array.isArray(results) || results.length !== notes.length) {
        throw new Error("Incomplete updateNoteFields response");
      }
    } catch (error) {
      for (const parsed of notes) this.failNoteUpdate(file, parsed, error);
      return;
    }
    for (let index = 0; index < notes.length; index++) {
      try {
        readAnkiActionResult(results[index]);
      } catch (error) {
        this.failNoteUpdate(file, notes[index], error);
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
    const cards = await invoke("cardsInfo", { cards: current.cards });
    const forward = cards.find((card) => card.ord === 0);
    if (!forward) {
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
    // Fill fields before fetching card IDs: new cloze numbers can generate cards.
    // Native conversion leaves tags unchanged; requests_2 applies managed tags.
    await invoke("updateNoteFields", { note: { id: parsed.identifier, fields } });
    const [updated] = await invoke("notesInfo", { notes: [parsed.identifier] });
    if (updated?.modelName !== target.name || !updated.cards?.includes(forward.cardId)) {
      throw new Error("Note-type conversion did not retain the original forward card");
    }
    console.info(`Converted note ${parsed.identifier}: ${current.modelName} -> ${target.name}; retained forward card ${forward.cardId}`);
  }
  async prepareNoteTypeUpdates(file, notes) {
    if (!notes.length) return [];
    let info;
    try {
      info = await invoke("notesInfo", { notes: notes.map((parsed) => parsed.identifier) });
      if (!Array.isArray(info) || info.length !== notes.length) {
        throw new Error("Incomplete notesInfo response before note-type updates");
      }
    } catch (error) {
      for (const parsed of notes) this.failNoteUpdate(file, parsed, error);
      return [];
    }
    const ready = [];
    for (let index = 0; index < notes.length; index++) {
      const parsed = notes[index];
      try {
        const current = unwrapAnkiConnectResult(info[index]);
        if (String(current?.noteId) !== String(parsed.identifier) ||
            !current.modelName || !Array.isArray(current.cards)) {
          throw new Error("Missing or mismatched Anki note before update");
        }
        if (current.modelName !== parsed.note.modelName) {
          await this.convertNoteType(parsed, current);
        }
        ready.push(parsed);
      } catch (error) {
        this.failNoteUpdate(file, parsed, error);
      }
    }
    return ready;
  }
  mergeNewIdsIntoExisting() {
    if (!this.data.existingIdSet) {
      this.data.existingIdSet = buildExistingIdSet(this.data.EXISTING_IDS);
    }
    for (let file of this.ownFiles) {
      for (let id of file.note_ids || []) {
        if (id != null && !Number.isNaN(Number(id))) {
          const numId = Number(id);
          const idStr = String(numId);
          if (!this.data.existingIdSet.has(idStr)) {
            this.data.existingIdSet.add(idStr);
            this.data.EXISTING_IDS.push(numId);
          }
        }
      }
    }
  }
  async applyDeferredIdResolutions() {
    let updateActions = [];
    const resolvedByFile = [];
    for (let file of this.ownFiles) {
      let resolved = [];
      for (let entry of file.deferred_id_notes || []) {
        if (isExistingAnkiNote(entry.parsed.identifier, this.data)) {
          resolved.push(entry.parsed);
        }
      }
      if (!resolved.length) {
        continue;
      }
      resolved = await this.prepareNoteTypeUpdates(file, resolved);
      if (!resolved.length) continue;
      for (let parsed of resolved) {
        file.notes_to_edit.push(parsed);
        updateActions.push(
          updateNoteFields(parsed.identifier, parsed.note.fields),
        );
      }
      resolvedByFile.push({ file, resolved });
      file.deferred_id_notes = (file.deferred_id_notes || []).filter(
        (entry) => !resolved.includes(entry.parsed),
      );
    }
    if (!updateActions.length) {
      return;
    }
    console.info(
      "Applying deferred updates for notes whose IDs were added earlier in this scan...",
    );
    try {
      const updateResults = await invoke("multi", { actions: updateActions });
      let offset = 0;
      for (const { file, resolved } of resolvedByFile) {
        this.checkNoteUpdateResults(file, resolved,
          Array.isArray(updateResults) ? updateResults.slice(offset, offset + resolved.length) : null);
        offset += resolved.length;
      }
    } catch (error) {
      console.error("Deferred updateNoteFields failed:", error);
      for (const { file, resolved } of resolvedByFile) {
        for (const parsed of resolved) this.failNoteUpdate(file, parsed, error);
      }
      return;
    }
    const infoActions = resolvedByFile.map(({ resolved }) =>
      notesInfo(resolved.map((parsed) => parsed.identifier)),
    );
    try {
      const infoResults = await invoke("multi", { actions: infoActions });
      for (let j = 0; j < infoResults.length; j++) {
        const file = resolvedByFile[j].file;
        if (!file.card_ids) {
          file.card_ids = [];
        }
        const infoList = unwrapMultiBatch(
          infoResults[j],
          `deferred notesInfo (${file.path})`,
        );
        if (!Array.isArray(infoList)) {
          if (infoList != null) {
            console.warn(
              "Unexpected deferred notesInfo response for",
              file.path,
              infoList,
            );
            this._trackWarn("deferred-notesInfo-unexpected", file.path);
          }
          continue;
        }
        for (let note_response of infoList) {
          const info = extractNoteInfoEntry(note_response);
          if (info.error) {
            console.warn(
              "Deferred notesInfo error in",
              file.path,
              info.error,
            );
            this._trackWarn("deferred-notesInfo-error", file.path);
            continue;
          }
          if (info.entry && Array.isArray(info.entry.cards)) {
            file.card_ids.push(...info.entry.cards);
          } else if (info.missingCards) {
            console.warn(
              "Deferred notesInfo missing cards in",
              file.path,
              info.entry,
            );
            this._trackWarn("deferred-notesInfo-missingCards", file.path);
          }
        }
      }
      for (let { file } of resolvedByFile) {
        this.missingIdPaths.delete(file.path);
      }
    } catch (error) {
      console.error("Deferred notesInfo failed:", error);
      this._trackWarn("deferred-notesInfo-fail", String(error));
    }
  }
  async enrichCardIdsFromNewNotes() {
    let actions = [];
    let fileIndexes = [];
    for (let i = 0; i < this.ownFiles.length; i++) {
      const file = this.ownFiles[i];
      const newIds = (file.note_ids || []).filter(
        (id) => id != null && !Number.isNaN(Number(id)),
      );
      if (newIds.length) {
        actions.push(notesInfo(newIds));
        fileIndexes.push(i);
      }
    }
    if (!actions.length) {
      return;
    }
    let results;
    try {
      results = await invoke("multi", { actions });
    } catch (error) {
      console.error("notesInfo for new notes failed:", error);
      this._trackWarn("enrichNew-invoke-fail", String(error));
      return;
    }
    for (let j = 0; j < results.length; j++) {
      const file = this.ownFiles[fileIndexes[j]];
      const infoList = unwrapMultiBatch(
        results[j],
        `notesInfo for new notes (${file.path})`,
      );
      if (!Array.isArray(infoList)) {
        if (infoList != null) {
          console.warn(
            "Unexpected notesInfo response for new notes in",
            file.path,
            infoList,
          );
          this._trackWarn("enrichNew-unexpected", file.path);
        }
        continue;
      }
      if (!file.card_ids) {
        file.card_ids = [];
      }
      for (let note_response of infoList) {
        const info = extractNoteInfoEntry(note_response);
        if (info.error) {
          console.warn(
            "notesInfo error for a new note in",
            file.path,
            info.error,
          );
          this._trackWarn("enrichNew-notesInfo-error", `${file.path}: ${info.error}`);
          continue;
        }
        if (info.entry && Array.isArray(info.entry.cards)) {
          file.card_ids.push(...info.entry.cards);
        } else if (info.missingCards) {
          console.warn(
            "notesInfo missing cards for a new note in",
            file.path,
            info.entry,
          );
          this._trackWarn("enrichNew-missingCards", file.path);
        }
      }
    }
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
    let ignoredFiles = [];
    ignoredFiles = multimatch(
      files.map((file) => file.path),
      data.ignored_file_globs,
    );
    let notIgnoredFiles = files.filter(
      (file) => !ignoredFiles.includes(file.path),
    );
    return notIgnoredFiles;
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
    let result = JSON.parse(JSON.stringify(this.data));
    delete result.EXISTING_IDS;
    delete result.existingIdSet;
    //Lost regexp, so have to get them back
    result.FROZEN_REGEXP = this.data.FROZEN_REGEXP;
    result.DECK_REGEXP = this.data.DECK_REGEXP;
    result.TAG_REGEXP = this.data.TAG_REGEXP;
    result.NOTE_REGEXP = this.data.NOTE_REGEXP;
    result.INLINE_REGEXP = this.data.INLINE_REGEXP;
    result.EMPTY_REGEXP = this.data.EMPTY_REGEXP;
    result.template.deckName = this.getDefaultDeck(file, folder_path_list);
    result.template.tags = this.getDefaultTags(file, folder_path_list);
    result.EXISTING_IDS = this.data.EXISTING_IDS;
    result.existingIdSet = this.data.existingIdSet;
    const manager = this;
    result._syncState = {
      warn: (detail) => {
        manager._trackWarn("scan-phase", detail);
      },
      recordMissingId: (filePath) => {
        manager.missingIdPaths.add(filePath);
      },
    };
    return result;
  }
  async genAllFiles() {
    for (let file of this.files) {
      const content = await this.app.vault.read(file);
      const cache = this.app.metadataCache.getCache(file.path);
      const file_data = this.dataToFileData(file);
      this.ownFiles.push(
        new AllFile(
          content,
          file.path,
          this.data.add_file_link ? this.getUrl(file) : "",
          file_data,
          cache,
        ),
      );
    }
  }
  async initialiseFiles() {
    await this.genAllFiles();
    let files_changed = [];
    let obfiles_changed = [];
    for (let index in this.ownFiles) {
      const i = parseInt(index);
      let file = this.ownFiles[i];
      if (
        !(
          this.file_hashes.hasOwnProperty(file.path) &&
          file.getHash() === this.file_hashes[file.path]
        )
      ) {
        //Indicates it's changed or new
        console.info("Scanning ", file.path, "as it's changed or new.");
        try {
          file.scanFile();
          files_changed.push(file);
          obfiles_changed.push(this.files[i]);
        } catch (error) {
          console.error("Failed to scan file", file.path, error);
        }
      }
    }
    this.ownFiles = files_changed;
    this.files = obfiles_changed;
  }
  async requests_1() {
    for (const file of this.ownFiles) {
      file.notes_to_edit = await this.prepareNoteTypeUpdates(file, file.notes_to_edit);
    }
    let requests = [];
    let temp = [];
    console.info("Requesting addition of new deck into Anki...");
    for (let file of this.ownFiles) {
      temp.push(file.getCreateDecks());
    }
    requests.push(multi(temp));
    temp = [];
    console.info("Requesting addition of notes into Anki...");
    for (let file of this.ownFiles) {
      temp.push(file.getAddNotes());
    }
    requests.push(multi(temp));
    temp = [];
    console.info("Requesting card IDs of notes to be edited...");
    for (let file of this.ownFiles) {
      temp.push(file.getNoteInfo());
    }
    requests.push(multi(temp));
    temp = [];
    console.info("Requesting tag list...");
    requests.push(getTags());
    console.info("Requesting update of fields of existing notes");
    for (let file of this.ownFiles) {
      temp.push(file.getUpdateFields());
    }
    requests.push(multi(temp));
    temp = [];
    console.info("Requesting deletion of notes..");
    for (let file of this.ownFiles) {
      temp.push(file.getDeleteNotes());
    }
    requests.push(multi(temp));
    temp = [];
    console.info("Requesting addition of media...");
    for (let file of this.ownFiles) {
      const mediaLinks = difference(
        file.formatter.detectedMedia,
        this.added_media_set,
      );
      for (let mediaLink of mediaLinks) {
        console.log("Adding media file: ", mediaLink);
        const dataFile = this.app.metadataCache.getFirstLinkpathDest(
          mediaLink,
          file.path,
        );
        if (!dataFile) {
          console.warn("Couldn't locate media file ", mediaLink);
        } else {
          // Located successfully, so treat as if we've added the media
          this.added_media_set.add(mediaLink);
          const realPath = this.app.vault.adapter.getFullPath(dataFile.path);
          temp.push(storeMediaFileByPath(path$1.basename(mediaLink), realPath));
        }
      }
    }
    requests.push(multi(temp));
    temp = [];
    try {
      const multiResult = await invoke("multi", { actions: requests });
      this.requests_1_result = multiResult.slice(1);
    } catch (error) {
      throw new Error(`requests_1 AnkiConnect multi failed: ${error}`);
    }
    await this.parse_requests_1();
  }
  async parse_requests_1() {
    const response = this.requests_1_result;
    if (!Array.isArray(response) || response.length < 5) {
      throw new Error(
        "Incomplete Anki batch response after requests_1 (missing addNote/notesInfo/getTags/update/delete results)",
      );
    }
    const mediaBatch = response[5];
    if (
      mediaBatch &&
      mediaBatch.result &&
      mediaBatch.result.length >= 1 &&
      mediaBatch.result[0].error != null
    ) {
      new obsidian.Notice(
        "Please update AnkiConnect! The way the script has added media files has changed.",
      );
      console.warn(
        "Please update AnkiConnect! The way the script has added media files has changed.",
      );
    }
    let note_ids_array_by_file = unwrapMultiBatch(
      response[0],
      "addNote batch",
    );
    if (!Array.isArray(note_ids_array_by_file)) {
      note_ids_array_by_file = [];
    }
    let note_info_array_by_file = unwrapMultiBatch(
      response[1],
      "notesInfo batch",
    );
    if (!Array.isArray(note_info_array_by_file)) {
      note_info_array_by_file = [];
    }
    let tag_list = unwrapMultiBatch(response[2], "getTags");
    if (!Array.isArray(tag_list)) {
      tag_list = [];
    }
    const update_results = unwrapMultiBatch(
      response[3],
      "updateNoteFields batch",
    );
    for (let index = 0; index < this.ownFiles.length; index++) {
      const file = this.ownFiles[index];
      this.checkNoteUpdateResults(file, file.notes_to_edit, update_results?.[index]);
    }
    const delete_results = unwrapMultiBatch(
      response[4],
      "deleteNotes batch",
    );
    {
      const n = reportAnkiMultiBatchErrors(delete_results, "deleteNotes", this.ownFiles);
      if (n > 0) this._trackWarn("deleteNotes-batch", `${n} errors`);
      this.syncWarningCount += n;
    }
    for (let index in note_ids_array_by_file) {
      let i = parseInt(index);
      let file = this.ownFiles[i];
      if (!file) {
        console.warn(
          "addNote result index",
          i,
          "has no matching scanned file; skipping",
        );
        this._trackWarn("addNote-noFile", `index ${i}`);
        continue;
      }
      let file_response = unwrapMultiBatch(
        note_ids_array_by_file[i],
        `addNote results (${file.path})`,
      );
      if (!Array.isArray(file_response)) {
        file_response = [];
      }
      file.note_ids = new Array(file.all_notes_to_add.length).fill(null);
      for (let actionIndex in file_response) {
        let idx = parseInt(actionIndex);
        let addResponse = file_response[actionIndex];
        try {
          const noteId = readAnkiActionResult(addResponse);
          if (noteId != null && !Number.isNaN(Number(noteId))) {
            file.note_ids[idx] = Number(noteId);
          }
        } catch (error) {
          console.warn(
            "Failed to add note",
            file.all_notes_to_add[idx],
            "in file",
            file.path,
            "due to error",
            error,
          );
          this._trackWarn("addNote-fail", `${file.path}: ${error}`);
        }
      }
    }
    this.mergeNewIdsIntoExisting();
    for (let index in note_info_array_by_file) {
      let i = parseInt(index);
      let file = this.ownFiles[i];
      if (!file) {
        console.warn(
          "notesInfo result index",
          i,
          "has no matching scanned file; skipping",
        );
        continue;
      }
      let file_response = unwrapMultiBatch(
        note_info_array_by_file[i],
        `notesInfo (${file.path})`,
      );
      if (!Array.isArray(file_response)) {
        file_response = [];
      }
      let temp = [];
      for (let note_response of file_response) {
        const info = extractNoteInfoEntry(note_response);
        if (info.error) {
          console.warn(
            "notesInfo error for a note in file",
            file.path,
            info.error,
          );
          this._trackWarn("notesInfo-error", `${file.path}: ${info.error}`);
          continue;
        }
        if (info.entry && Array.isArray(info.entry.cards)) {
          temp.push(...info.entry.cards);
        } else if (info.missingCards) {
          console.warn(
            "notesInfo missing cards for a note in file",
            file.path,
            info.entry,
          );
          this._trackWarn("notesInfo-missingCards", file.path);
        }
      }
      file.card_ids = temp;
    }
    await this.applyDeferredIdResolutions();
    await this.enrichCardIdsFromNewNotes();
    for (let index in this.ownFiles) {
      let i = parseInt(index);
      let ownFile = this.ownFiles[i];
      let obFile = this.files[i];
      ownFile.tags = tag_list;
      try {
        ownFile.writeIDs();
        ownFile.removeEmpties();
        if (ownFile.file !== ownFile.original_file) {
          await this.app.vault.modify(obFile, ownFile.file);
        }
      } catch (error) {
        console.error("Failed to write IDs for file", ownFile.path, error);
      }
    }
    await this.requests_2();
  }
  getHashes() {
    let result = {};
    for (let file of this.ownFiles) {
      if (this.failedUpdatePaths.has(file.path)) continue;
      result[file.path] = file.getHash();
    }
    return result;
  }
  async requests_2() {
    const steps = [];
    let temp = [];
    console.info("Requesting cards to be moved to target deck...");
    for (let file of this.ownFiles) {
      if (file.card_ids?.length) {
        temp.push(file.getChangeDecks());
      }
    }
    if (temp.length) {
      steps.push({ label: "changeDeck", request: multi(temp) });
    }
    temp = [];
    console.info("Requesting tags to be replaced...");
    for (let file of this.ownFiles) {
      let rem = file.getClearTags();
      if (rem.params.actions.length) {
        temp.push(rem);
      }
    }
    if (temp.length) {
      steps.push({ label: "removeTags", request: multi(temp) });
    }
    temp = [];
    for (let file of this.ownFiles) {
      const addTagsReq = file.getAddTags();
      if (addTagsReq.params.actions.length) {
        temp.push(addTagsReq);
      }
    }
    if (temp.length) {
      steps.push({ label: "addTags", request: multi(temp) });
    }
    if (steps.length) {
      try {
        const results = await invoke("multi", {
          actions: steps.map((step) => step.request),
        });
        if (Array.isArray(results)) {
          for (let i = 0; i < results.length; i++) {
            const n = reportAnkiMultiBatchErrors(
              results[i],
              steps[i].label,
              this.ownFiles,
            );
            if (n > 0) this._trackWarn(`requests2-${steps[i].label}`, `${n} errors`);
            this.syncWarningCount += n;
          }
        }
      } catch (error) {
        throw new Error(`requests_2 AnkiConnect multi failed: ${error}`);
      }
    }
    console.info("All done!");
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
      const field_names = await invoke("modelFieldNames", {
        modelName: note_type,
      });
      this.fields_dict[note_type] = field_names;
      settings["FILE_LINK_FIELDS"][note_type] = field_names[0];
    }
    return settings;
  }
  async generateFieldsDict() {
    let fields_dict = {};
    for (let note_type of this.note_types) {
      const field_names = await invoke("modelFieldNames", {
        modelName: note_type,
      });
      fields_dict[note_type] = field_names;
    }
    return fields_dict;
  }
  async saveDefault() {
    const default_sets = await this.getDefaultSettings();
    this.saveData({
      settings: default_sets,
      "Added Media": [],
      "File Hashes": {},
      fields_dict: {},
    });
  }
  async loadSettings() {
    let current_data = await this.loadData();
    if (current_data == null || Object.keys(current_data).length != 4) {
      new obsidian.Notice(
        "Need to connect to Anki generate default settings...",
      );
      const default_sets = await this.getDefaultSettings();
      this.saveData({
        settings: default_sets,
        "Added Media": [],
        "File Hashes": {},
        fields_dict: {},
      });
      new obsidian.Notice("Default settings successfully generated!");
      return default_sets;
    } else {
      return current_data.settings;
    }
  }
  async loadAddedMedia() {
    let current_data = await this.loadData();
    if (current_data == null) {
      await this.saveDefault();
      return [];
    } else {
      return current_data["Added Media"];
    }
  }
  async loadFileHashes() {
    let current_data = await this.loadData();
    if (current_data == null) {
      await this.saveDefault();
      return {};
    } else {
      return current_data["File Hashes"];
    }
  }
  async loadFieldsDict() {
    let current_data = await this.loadData();
    if (current_data == null) {
      await this.saveDefault();
      const fields_dict = await this.generateFieldsDict();
      return fields_dict;
    }
    return current_data.fields_dict;
  }
  async saveAllData() {
    this.saveData({
      settings: this.settings,
      "Added Media": this.added_media,
      "File Hashes": this.file_hashes,
      fields_dict: this.fields_dict,
    });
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
    new obsidian.Notice("Scanning vault, check console for details...");
    console.info("Checking connection to Anki...");
    try {
      await invoke("modelNames");
    } catch (e) {
      console.error("Anki connection failed:", e);
      new obsidian.Notice(
        "Error, couldn't connect to Anki! Check console for error message.",
      );
      return;
    }
    new obsidian.Notice(
      "Successfully connected to Anki! This could take a few minutes - please don't close Anki until the plugin is finished",
    );
    try {
      const data = await settingToData(
        this.app,
        this.settings,
        this.fields_dict,
      );
      const scanDir = this.app.vault.getAbstractFileByPath(
        this.settings.Defaults["Scan Directory"],
      );
      let manager = null;
      if (scanDir !== null) {
        let markdownFiles = [];
        if (scanDir instanceof obsidian.TFolder) {
          console.info("Using custom scan directory: " + scanDir.path);
          markdownFiles = this.getAllTFilesInFolder(scanDir);
        } else {
          new obsidian.Notice(
            "Error: incorrect path for scan directory " +
              this.settings.Defaults["Scan Directory"],
          );
          return;
        }
        manager = new FileManager(
          this.app,
          data,
          markdownFiles,
          this.file_hashes,
          this.added_media,
        );
      } else {
        manager = new FileManager(
          this.app,
          data,
          this.app.vault.getMarkdownFiles(),
          this.file_hashes,
          this.added_media,
        );
      }
      await manager.initialiseFiles();
      if (manager.ownFiles.length === 0) {
        console.info("No changed files to sync.");
      } else {
        await manager.requests_1();
      }
      this.added_media = Array.from(manager.added_media_set);
      const hashes = manager.getHashes();
      for (const path of manager.failedUpdatePaths) {
        delete this.file_hashes[path];
      }
      for (let key in hashes) {
        this.file_hashes[key] = hashes[key];
      }
      if (manager.missingIdPaths.size > 0) {
        console.info(
          "Some IDs were unknown at scan start. New IDs are now in EXISTING_IDS; re-scan these files if another file added them in this run:",
          [...manager.missingIdPaths],
        );
      }
      if (manager.syncWarningCount > 0) {
        const sources = manager._warnSources.length
          ? "\nSources: " + manager._warnSources.join("; ")
          : "";
        console.warn("syncWarning summary:", manager._warnSources);
        new obsidian.Notice(
          `Scan finished with ${manager.syncWarningCount} warning(s). Files with failed note updates will be retried on the next scan.${sources}`,
        );
      } else {
        new obsidian.Notice(
          "All done! Saving file hashes and added media now...",
        );
      }
      await this.saveAllData();
    } catch (e) {
      console.error("Scan Vault failed:", e);
      new obsidian.Notice(
        "Scan Vault failed. Check the console for the error and file path.",
      );
    }
  }
  async onload() {
    console.log("loading Obsidian_to_Anki...");
    obsidian.addIcon("anki", ANKI_ICON);
    try {
      this.settings = await this.loadSettings();
    } catch (e) {
      new obsidian.Notice(
        "Couldn't connect to Anki! Check console for error message.",
      );
      return;
    }
    this.note_types = Object.keys(this.settings["CUSTOM_REGEXPS"]);
    this.fields_dict = await this.loadFieldsDict();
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
    this.added_media = await this.loadAddedMedia();
    this.file_hashes = await this.loadFileHashes();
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
    this.saveAllData();
    console.log("unloading Obsidian_to_Anki...");
  }
}
module.exports = MyPlugin;

/* nosourcemap */
