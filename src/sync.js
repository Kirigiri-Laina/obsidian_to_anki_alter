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
      (file) => !ignoredFiles.contains(file.path),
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
    //Lost regexp, so have to get them back
    result.FROZEN_REGEXP = this.data.FROZEN_REGEXP;
    result.DECK_REGEXP = this.data.DECK_REGEXP;
    result.TAG_REGEXP = this.data.TAG_REGEXP;
    result.NOTE_REGEXP = this.data.NOTE_REGEXP;
    result.INLINE_REGEXP = this.data.INLINE_REGEXP;
    result.EMPTY_REGEXP = this.data.EMPTY_REGEXP;
    result.template.deckName = this.getDefaultDeck(file, folder_path_list);
    result.template.tags = this.getDefaultTags(file, folder_path_list);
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
        file.scanFile();
        files_changed.push(file);
        obfiles_changed.push(this.files[i]);
      }
    }
    this.ownFiles = files_changed;
    this.files = obfiles_changed;
  }
  async requests_1() {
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
    this.requests_1_result = (
      await invoke("multi", { actions: requests })
    ).slice(1);
    await this.parse_requests_1();
  }
  async parse_requests_1() {
    const response = this.requests_1_result;
    if (response[5].result.length >= 1 && response[5].result[0].error != null) {
      new obsidian.Notice(
        "Please update AnkiConnect! The way the script has added media files has changed.",
      );
      console.warn(
        "Please update AnkiConnect! The way the script has added media files has changed.",
      );
    }
    let note_ids_array_by_file;
    try {
      note_ids_array_by_file = parse(response[0]);
    } catch (error) {
      console.error("Error: ", error);
      note_ids_array_by_file = response[0].result;
    }
    const note_info_array_by_file = parse(response[1]);
    const tag_list = parse(response[2]);
    for (let index in note_ids_array_by_file) {
      let i = parseInt(index);
      let file = this.ownFiles[i];
      let file_response;
      try {
        file_response = parse(note_ids_array_by_file[i]);
      } catch (error) {
        console.error("Error: ", error);
        file_response = note_ids_array_by_file[i].result;
      }
      file.note_ids = [];
      for (let index in file_response) {
        let i = parseInt(index);
        let response = file_response[i];
        try {
          file.note_ids.push(parse(response));
        } catch (error) {
          console.warn(
            "Failed to add note ",
            file.all_notes_to_add[i],
            " in file",
            file.path,
            " due to error ",
            error,
          );
          file.note_ids.push(response.result);
        }
      }
    }
    for (let index in note_info_array_by_file) {
      let i = parseInt(index);
      let file = this.ownFiles[i];
      const file_response = parse(note_info_array_by_file[i]);
      let temp = [];
      for (let note_response of file_response) {
        temp.push(...note_response.cards);
      }
      file.card_ids = temp;
    }
    for (let index in this.ownFiles) {
      let i = parseInt(index);
      let ownFile = this.ownFiles[i];
      let obFile = this.files[i];
      ownFile.tags = tag_list;
      ownFile.writeIDs();
      ownFile.removeEmpties();
      if (ownFile.file !== ownFile.original_file) {
        await this.app.vault.modify(obFile, ownFile.file);
      }
    }
    await this.requests_2();
  }
  getHashes() {
    let result = {};
    for (let file of this.ownFiles) {
      result[file.path] = file.getHash();
    }
    return result;
  }
  async requests_2() {
    let requests = [];
    let temp = [];
    console.info("Requesting cards to be moved to target deck...");
    for (let file of this.ownFiles) {
      temp.push(file.getChangeDecks());
    }
    requests.push(multi(temp));
    temp = [];
    console.info("Requesting tags to be replaced...");
    for (let file of this.ownFiles) {
      let rem = file.getClearTags();
      if (rem.params.notes.length) {
        temp.push(rem);
      }
    }
    requests.push(multi(temp));
    temp = [];
    for (let file of this.ownFiles) {
      temp.push(file.getAddTags());
    }
    requests.push(multi(temp));
    temp = [];
    await invoke("multi", { actions: requests });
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
      new obsidian.Notice(
        "Error, couldn't connect to Anki! Check console for error message.",
      );
      return;
    }
    new obsidian.Notice(
      "Successfully connected to Anki! This could take a few minutes - please don't close Anki until the plugin is finished",
    );
    const data = await settingToData(this.app, this.settings, this.fields_dict);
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
    await manager.requests_1();
    this.added_media = Array.from(manager.added_media_set);
    const hashes = manager.getHashes();
    for (let key in hashes) {
      this.file_hashes[key] = hashes[key];
    }
    new obsidian.Notice("All done! Saving file hashes and added media now...");
    this.saveAllData();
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
