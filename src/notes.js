"use strict";

var obsidian = require("obsidian");
var path$1 = require("path");

const ANKI_PORT = 8765;
function invoke(action, params = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.addEventListener("error", () => reject("failed to issue request"));
    xhr.addEventListener("load", () => {
      try {
        const response = JSON.parse(xhr.responseText);
        if (Object.getOwnPropertyNames(response).length != 2) {
          throw "response has an unexpected number of fields";
        }
        if (!response.hasOwnProperty("error")) {
          throw "response is missing required error field";
        }
        if (!response.hasOwnProperty("result")) {
          throw "response is missing required result field";
        }
        if (response.error) {
          throw response.error;
        }
        resolve(response.result);
      } catch (e) {
        reject(e);
      }
    });
    xhr.open("POST", "http://127.0.0.1:" + ANKI_PORT.toString());
    xhr.send(JSON.stringify({ action, version: 6, params }));
  });
}
function parse(response) {
  //Helper function for parsing the result of a multi
  if (Object.getOwnPropertyNames(response).length != 2) {
    throw "response has an unexpected number of fields";
  }
  if (!response.hasOwnProperty("error")) {
    throw "response is missing required error field";
  }
  if (!response.hasOwnProperty("result")) {
    throw "response is missing required result field";
  }
  if (response.error) {
    throw response.error;
  }
  return response.result;
}
function invokeAnkiRpc(method, params) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.addEventListener("error", () => reject(new Error("AnkiConnect RPC connection failed")));
    xhr.addEventListener("load", () => {
      try {
        const response = JSON.parse(xhr.responseText);
        if (response.jsonrpc !== "2.0" || response.id !== 1) {
          throw new Error("Note-type conversion requires AnkiConnect /api/v1");
        }
        if (response.error) {
          throw new Error(`${method}: ${response.error.message}`);
        }
        resolve(response.result);
      } catch (error) {
        reject(error);
      }
    });
    xhr.open("POST", `http://127.0.0.1:${ANKI_PORT}/api/v1`);
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  });
}
// All the rest of these functions only return request objects as opposed to actually carrying out the action. For efficiency!
function request(action, params = {}) {
  return { action, version: 6, params };
}
function multi(actions) {
  return request("multi", { actions: actions });
}
function addNote(note) {
  return request("addNote", { note: note });
}
function createDeck(deck) {
  return request("createDeck", { deck: deck });
}
function deleteNotes(note_ids) {
  return request("deleteNotes", { notes: note_ids });
}
function updateNoteFields(id, fields) {
  return request("updateNoteFields", {
    note: {
      id: id,
      fields: fields,
    },
  });
}
function notesInfo(note_ids) {
  return request("notesInfo", {
    notes: note_ids,
  });
}
function changeDeck(card_ids, deck) {
  return request("changeDeck", {
    cards: card_ids,
    deck: deck,
  });
}
function removeTags(note_ids, tags) {
  return request("removeTags", {
    notes: note_ids,
    tags: tags,
  });
}
function addTags(note_ids, tags) {
  return request("addTags", {
    notes: note_ids,
    tags: tags,
  });
}
function getTags() {
  return request("getTags");
}
function storeMediaFileByPath(filename, path) {
  return request("storeMediaFile", {
    filename: filename,
    path: path,
  });
}

const defaultDescs = {
  "Scan Directory":
    "The directory to scan. Leave empty to scan the entire vault",
  Tag: "The tag that the plugin automatically adds to any generated cards.",
  Deck: "The deck the plugin adds cards to if TARGET DECK is not specified in the file.",
  "Scheduling Interval":
    "The time, in minutes, between automatic scans of the vault. Set this to 0 to disable automatic scanning.",
  "Add File Link":
    "Append a link to the file that generated the flashcard on the field specified in the table.",
  "Add Context":
    "Append 'context' for the card, in the form of path > heading > heading etc, to the field specified in the table.",
  CurlyCloze:
    "Convert {cloze deletions} -> {{c1::cloze deletions}} on note types that have a 'Cloze' in their name.",
  "CurlyCloze - Highlights to Clozes":
    "Convert ==highlights== -> {highlights} to be processed by CurlyCloze.",
  "ID Comments": "Wrap note IDs in a HTML comment.",
  "Add Obsidian Tags":
    "Interpret #tags in the fields of a note as Anki tags, removing them from the note text in Anki.",
};
const DEFAULT_IGNORED_FILE_GLOBS = ["**/*.excalidraw.md"];
class SettingsTab extends obsidian.PluginSettingTab {
  setup_custom_regexp(note_type, row_cells) {
    const plugin = this.plugin;
    let regexp_section = plugin.settings["CUSTOM_REGEXPS"];
    let custom_regexp = new obsidian.Setting(row_cells[1]).addText((text) =>
      text
        .setValue(
          regexp_section.hasOwnProperty(note_type)
            ? regexp_section[note_type]
            : "",
        )
        .onChange((value) => {
          plugin.settings["CUSTOM_REGEXPS"][note_type] = value;
          plugin.saveAllData();
        }),
    );
    custom_regexp.settingEl = row_cells[1];
    custom_regexp.infoEl.remove();
    custom_regexp.controlEl.className += " anki-center";
  }
  setup_link_field(note_type, row_cells) {
    const plugin = this.plugin;
    let link_fields_section = plugin.settings.FILE_LINK_FIELDS;
    let link_field = new obsidian.Setting(row_cells[2]).addDropdown(
      async (dropdown) => {
        if (!plugin.fields_dict[note_type]) {
          plugin.fields_dict = await plugin.loadFieldsDict();
          if (
            Object.keys(plugin.fields_dict).length != plugin.note_types.length
          ) {
            new obsidian.Notice(
              "Need to connect to Anki to generate fields dictionary...",
            );
            try {
              plugin.fields_dict = await plugin.generateFieldsDict();
              new obsidian.Notice("Fields dictionary successfully generated!");
            } catch (e) {
              new obsidian.Notice(
                "Couldn't connect to Anki! Check console for error message.",
              );
              return;
            }
          }
        }
        const field_names = plugin.fields_dict[note_type];
        for (let field of field_names) {
          dropdown.addOption(field, field);
        }
        dropdown.setValue(
          link_fields_section.hasOwnProperty(note_type)
            ? link_fields_section[note_type]
            : field_names[0],
        );
        dropdown.onChange((value) => {
          plugin.settings.FILE_LINK_FIELDS[note_type] = value;
          plugin.saveAllData();
        });
      },
    );
    link_field.settingEl = row_cells[2];
    link_field.infoEl.remove();
    link_field.controlEl.className += " anki-center";
  }
  setup_context_field(note_type, row_cells) {
    const plugin = this.plugin;
    let context_fields_section = plugin.settings.CONTEXT_FIELDS;
    let context_field = new obsidian.Setting(row_cells[3]).addDropdown(
      async (dropdown) => {
        const field_names = plugin.fields_dict[note_type];
        for (let field of field_names) {
          dropdown.addOption(field, field);
        }
        dropdown.setValue(
          context_fields_section.hasOwnProperty(note_type)
            ? context_fields_section[note_type]
            : field_names[0],
        );
        dropdown.onChange((value) => {
          plugin.settings.CONTEXT_FIELDS[note_type] = value;
          plugin.saveAllData();
        });
      },
    );
    context_field.settingEl = row_cells[3];
    context_field.infoEl.remove();
    context_field.controlEl.className += " anki-center";
  }
  create_collapsible(name) {
    let { containerEl } = this;
    let div = containerEl.createEl("div", { cls: "collapsible-item" });
    div.innerHTML = `
			<div class="collapsible-item-self"><div class="collapsible-item-collapse collapse-icon anki-rotated"><svg viewBox="0 0 100 100" width="8" height="8" class="right-triangle"><path fill="currentColor" stroke="currentColor" d="M94.9,20.8c-1.4-2.5-4.1-4.1-7.1-4.1H12.2c-3,0-5.7,1.6-7.1,4.1c-1.3,2.4-1.2,5.2,0.2,7.6L43.1,88c1.5,2.3,4,3.7,6.9,3.7 s5.4-1.4,6.9-3.7l37.8-59.6C96.1,26,96.2,23.2,94.9,20.8L94.9,20.8z"></path></svg></div><div class="collapsible-item-inner"></div><header>${name}</header></div>
		`;
    div.addEventListener("click", function () {
      this.classList.toggle("active");
      let icon = this.firstElementChild.firstElementChild;
      icon.classList.toggle("anki-rotated");
      let content = this.nextElementSibling;
      if (content.style.display === "block") {
        content.style.display = "none";
      } else {
        content.style.display = "block";
      }
    });
  }
  setup_note_table() {
    let { containerEl } = this;
    const plugin = this.plugin;
    containerEl.createEl("h3", { text: "Note type settings" });
    this.create_collapsible("Note Type Table");
    let note_type_table = containerEl.createEl("table", {
      cls: "anki-settings-table",
    });
    let head = note_type_table.createTHead();
    let header_row = head.insertRow();
    for (let header of [
      "Note Type",
      "Custom Regexp",
      "File Link Field",
      "Context Field",
    ]) {
      let th = document.createElement("th");
      th.appendChild(document.createTextNode(header));
      header_row.appendChild(th);
    }
    let main_body = note_type_table.createTBody();
    if (!plugin.settings.hasOwnProperty("CONTEXT_FIELDS")) {
      plugin.settings.CONTEXT_FIELDS = {};
    }
    for (let note_type of plugin.note_types) {
      let row = main_body.insertRow();
      row.insertCell();
      row.insertCell();
      row.insertCell();
      row.insertCell();
      let row_cells = row.children;
      row_cells[0].innerHTML = note_type;
      this.setup_custom_regexp(note_type, row_cells);
      this.setup_link_field(note_type, row_cells);
      this.setup_context_field(note_type, row_cells);
    }
  }
  setup_syntax() {
    let { containerEl } = this;
    const plugin = this.plugin;
    let syntax_settings = containerEl.createEl("h3", {
      text: "Syntax Settings",
    });
    for (let key of Object.keys(plugin.settings["Syntax"])) {
      new obsidian.Setting(syntax_settings).setName(key).addText((text) =>
        text.setValue(plugin.settings["Syntax"][key]).onChange((value) => {
          plugin.settings["Syntax"][key] = value;
          plugin.saveAllData();
        }),
      );
    }
  }
  setup_defaults() {
    let { containerEl } = this;
    const plugin = this.plugin;
    let defaults_settings = containerEl.createEl("h3", { text: "Defaults" });
    // To account for new scan directory
    if (!plugin.settings["Defaults"].hasOwnProperty("Scan Directory")) {
      plugin.settings["Defaults"]["Scan Directory"] = "";
    }
    // To account for new add context
    if (!plugin.settings["Defaults"].hasOwnProperty("Add Context")) {
      plugin.settings["Defaults"]["Add Context"] = false;
    }
    // To account for new scheduling interval
    if (!plugin.settings["Defaults"].hasOwnProperty("Scheduling Interval")) {
      plugin.settings["Defaults"]["Scheduling Interval"] = 0;
    }
    // To account for new highlights to clozes
    if (
      !plugin.settings["Defaults"].hasOwnProperty(
        "CurlyCloze - Highlights to Clozes",
      )
    ) {
      plugin.settings["Defaults"]["CurlyCloze - Highlights to Clozes"] = false;
    }
    // To account for new add obsidian tags
    if (!plugin.settings["Defaults"].hasOwnProperty("Add Obsidian Tags")) {
      plugin.settings["Defaults"]["Add Obsidian Tags"] = false;
    }
    for (let key of Object.keys(plugin.settings["Defaults"])) {
      // To account for removal of regex setting
      if (key === "Regex") {
        continue;
      }
      if (typeof plugin.settings["Defaults"][key] === "string") {
        new obsidian.Setting(defaults_settings)
          .setName(key)
          .setDesc(defaultDescs[key])
          .addText((text) =>
            text
              .setValue(plugin.settings["Defaults"][key])
              .onChange((value) => {
                plugin.settings["Defaults"][key] = value;
                plugin.saveAllData();
              }),
          );
      } else if (typeof plugin.settings["Defaults"][key] === "boolean") {
        new obsidian.Setting(defaults_settings)
          .setName(key)
          .setDesc(defaultDescs[key])
          .addToggle((toggle) =>
            toggle
              .setValue(plugin.settings["Defaults"][key])
              .onChange((value) => {
                plugin.settings["Defaults"][key] = value;
                plugin.saveAllData();
              }),
          );
      } else {
        new obsidian.Setting(defaults_settings)
          .setName(key)
          .setDesc(defaultDescs[key])
          .addSlider((slider) => {
            slider
              .setValue(plugin.settings["Defaults"][key])
              .setLimits(0, 360, 5)
              .setDynamicTooltip()
              .onChange(async (value) => {
                plugin.settings["Defaults"][key] = value;
                await plugin.saveAllData();
                if (plugin.hasOwnProperty("schedule_id")) {
                  window.clearInterval(plugin.schedule_id);
                }
                if (value != 0) {
                  plugin.schedule_id = window.setInterval(
                    async () => await plugin.scanVault(),
                    value * 1000 * 60,
                  );
                  plugin.registerInterval(plugin.schedule_id);
                }
              });
          });
      }
    }
  }
  get_folders() {
    const app = this.plugin.app;
    let folder_list = [app.vault.getRoot()];
    for (let folder of folder_list) {
      let filtered_list = folder.children.filter((element) =>
        element.hasOwnProperty("children"),
      );
      folder_list.push(...filtered_list);
    }
    return folder_list.slice(1); //Removes initial vault folder
  }
  setup_folder_deck(folder, row_cells) {
    const plugin = this.plugin;
    let folder_decks = plugin.settings.FOLDER_DECKS;
    if (!folder_decks.hasOwnProperty(folder.path)) {
      folder_decks[folder.path] = "";
    }
    let folder_deck = new obsidian.Setting(row_cells[1]).addText((text) =>
      text.setValue(folder_decks[folder.path]).onChange((value) => {
        plugin.settings.FOLDER_DECKS[folder.path] = value;
        plugin.saveAllData();
      }),
    );
    folder_deck.settingEl = row_cells[1];
    folder_deck.infoEl.remove();
    folder_deck.controlEl.className += " anki-center";
  }
  setup_folder_tag(folder, row_cells) {
    const plugin = this.plugin;
    let folder_tags = plugin.settings.FOLDER_TAGS;
    if (!folder_tags.hasOwnProperty(folder.path)) {
      folder_tags[folder.path] = "";
    }
    let folder_tag = new obsidian.Setting(row_cells[2]).addText((text) =>
      text.setValue(folder_tags[folder.path]).onChange((value) => {
        plugin.settings.FOLDER_TAGS[folder.path] = value;
        plugin.saveAllData();
      }),
    );
    folder_tag.settingEl = row_cells[2];
    folder_tag.infoEl.remove();
    folder_tag.controlEl.className += " anki-center";
  }
  setup_folder_table() {
    let { containerEl } = this;
    const plugin = this.plugin;
    const folder_list = this.get_folders();
    containerEl.createEl("h3", { text: "Folder settings" });
    this.create_collapsible("Folder Table");
    let folder_table = containerEl.createEl("table", {
      cls: "anki-settings-table",
    });
    let head = folder_table.createTHead();
    let header_row = head.insertRow();
    for (let header of ["Folder", "Folder Deck", "Folder Tags"]) {
      let th = document.createElement("th");
      th.appendChild(document.createTextNode(header));
      header_row.appendChild(th);
    }
    let main_body = folder_table.createTBody();
    if (!plugin.settings.hasOwnProperty("FOLDER_DECKS")) {
      plugin.settings.FOLDER_DECKS = {};
    }
    if (!plugin.settings.hasOwnProperty("FOLDER_TAGS")) {
      plugin.settings.FOLDER_TAGS = {};
    }
    for (let folder of folder_list) {
      let row = main_body.insertRow();
      row.insertCell();
      row.insertCell();
      row.insertCell();
      let row_cells = row.children;
      row_cells[0].innerHTML = folder.path;
      this.setup_folder_deck(folder, row_cells);
      this.setup_folder_tag(folder, row_cells);
    }
  }
  setup_buttons() {
    let { containerEl } = this;
    const plugin = this.plugin;
    let action_buttons = containerEl.createEl("h3", { text: "Actions" });
    new obsidian.Setting(action_buttons)
      .setName("Regenerate Note Type Table")
      .setDesc(
        "Connect to Anki to regenerate the table with new note types, or get rid of deleted note types.",
      )
      .addButton((button) => {
        button
          .setButtonText("Regenerate")
          .setClass("mod-cta")
          .onClick(async () => {
            new obsidian.Notice(
              "Need to connect to Anki to update note types...",
            );
            try {
              plugin.note_types = await invoke("modelNames");
              plugin.regenerateSettingsRegexps();
              plugin.fields_dict = await plugin.loadFieldsDict();
              if (
                Object.keys(plugin.fields_dict).length !=
                plugin.note_types.length
              ) {
                new obsidian.Notice(
                  "Need to connect to Anki to generate fields dictionary...",
                );
                try {
                  plugin.fields_dict = await plugin.generateFieldsDict();
                  new obsidian.Notice(
                    "Fields dictionary successfully generated!",
                  );
                } catch (e) {
                  new obsidian.Notice(
                    "Couldn't connect to Anki! Check console for error message.",
                  );
                  return;
                }
              }
              await plugin.saveAllData();
              this.setup_display();
              new obsidian.Notice("Note types updated!");
            } catch (e) {
              new obsidian.Notice(
                "Couldn't connect to Anki! Check console for details.",
              );
            }
          });
      });
    new obsidian.Setting(action_buttons)
      .setName("Clear Media Cache")
      .setDesc(
        `Clear the cached list of media filenames that have been added to Anki.

			The plugin will skip over adding a media file if it's added a file with the same name before, so clear this if e.g. you've updated the media file with the same name.`,
      )
      .addButton((button) => {
        button
          .setButtonText("Clear")
          .setClass("mod-cta")
          .onClick(async () => {
            plugin.added_media = [];
            await plugin.saveAllData();
            new obsidian.Notice("Media Cache cleared successfully!");
          });
      });
    new obsidian.Setting(action_buttons)
      .setName("Clear File Hash Cache")
      .setDesc(
        `Clear the cached dictionary of file hashes that the plugin has scanned before.

			The plugin will skip over a file if the file path and the hash is unaltered.`,
      )
      .addButton((button) => {
        button
          .setButtonText("Clear")
          .setClass("mod-cta")
          .onClick(async () => {
            plugin.file_hashes = {};
            await plugin.saveAllData();
            new obsidian.Notice("File Hash Cache cleared successfully!");
          });
      });
  }
  setup_ignore_files() {
    let { containerEl } = this;
    const plugin = this.plugin;
    let ignored_files_settings = containerEl.createEl("h3", {
      text: "Ignored File Settings",
    });
    plugin.settings["IGNORED_FILE_GLOBS"] = plugin.settings.hasOwnProperty(
      "IGNORED_FILE_GLOBS",
    )
      ? plugin.settings["IGNORED_FILE_GLOBS"]
      : DEFAULT_IGNORED_FILE_GLOBS;
    const descriptionFragment = document.createDocumentFragment();
    descriptionFragment.createEl("span", {
      text: "Glob patterns for files to ignore. You can add multiple patterns. One per line. Have a look at the ",
    });
    descriptionFragment.createEl("a", {
      text: "README.md",
      href: "https://github.com/Pseudonium/Obsidian_to_Anki?tab=readme-ov-file#features",
    });
    descriptionFragment.createEl("span", {
      text: " for more information, examples and further resources.",
    });
    new obsidian.Setting(ignored_files_settings)
      .setName("Patterns to ignore")
      .setDesc(descriptionFragment)
      .addTextArea((text) => {
        text
          .setValue(plugin.settings.IGNORED_FILE_GLOBS.join("\n"))
          .setPlaceholder("Examples: '**/*.excalidraw.md', 'Templates/**'")
          .onChange((value) => {
            let ignoreLines = value.split("\n");
            ignoreLines = ignoreLines.filter((e) => e.trim() != ""); //filter out empty lines and blank lines
            plugin.settings.IGNORED_FILE_GLOBS = ignoreLines;
            plugin.saveAllData();
          });
        text.inputEl.rows = 10;
        text.inputEl.cols = 30;
      });
  }
  setup_display() {
    let { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Obsidian_to_Anki settings" });
    containerEl.createEl("a", {
      text: "For more information check the wiki",
      href: "https://github.com/Pseudonium/Obsidian_to_Anki/wiki",
    });
    this.setup_note_table();
    this.setup_folder_table();
    this.setup_syntax();
    this.setup_defaults();
    this.setup_buttons();
    this.setup_ignore_files();
  }
  async display() {
    this.setup_display();
  }
}

const ANKI_ICON = `<path fill="currentColor" stroke="currentColor" d="M 27.00,3.53 C 18.43,6.28 16.05,10.38 16.00,19.00 16.00,19.00 16.00,80.00 16.00,80.00 16.00,82.44 15.87,85.73 16.74,88.00 20.66,98.22 32.23,97.00 41.00,97.00 41.00,97.00 69.00,97.00 69.00,97.00 76.63,96.99 82.81,95.84 86.35,88.00 88.64,82.94 88.00,72.79 88.00,67.00 88.00,67.00 88.00,24.00 88.00,24.00 87.99,16.51 87.72,10.42 80.98,5.65 76.04,2.15 69.73,3.00 64.00,3.00 64.00,3.00 27.00,3.53 27.00,3.53 Z M 68.89,15.71 C 74.04,15.96 71.96,19.20 74.01,22.68 74.01,22.68 76.72,25.74 76.72,25.74 80.91,30.85 74.53,31.03 71.92,34.29 70.70,35.81 70.05,38.73 67.81,39.09 65.64,39.43 63.83,37.03 61.83,36.00 59.14,34.63 56.30,35.24 55.08,33.40 53.56,31.11 56.11,28.55 56.20,25.00 56.24,23.28 55.32,20.97 56.20,19.35 57.67,16.66 60.89,18.51 64.00,17.71 64.00,17.71 68.89,15.71 68.89,15.71 Z M 43.06,43.86 C 49.81,45.71 48.65,51.49 53.21,53.94 56.13,55.51 59.53,53.51 62.94,54.44 64.83,54.96 66.30,56.05 66.54,58.11 67.10,62.74 60.87,66.31 60.69,71.00 60.57,74.03 64.97,81.26 61.40,83.96 57.63,86.82 51.36,80.81 47.00,82.22 43.96,83.20 40.23,88.11 36.11,87.55 29.79,86.71 33.95,77.99 32.40,74.18 30.78,70.20 24.67,68.95 23.17,64.97 22.34,62.79 23.39,61.30 25.15,60.09 28.29,57.92 32.74,58.49 35.44,55.57 39.11,51.60 36.60,45.74 43.06,43.86 Z" />`;
const OBS_INLINE_MATH_REGEXP = /(?<!\$)\$((?=[\S])(?=[^$])[\s\S]*?\S)\$/g;
const OBS_DISPLAY_MATH_REGEXP = /\$\$([\s\S]*?)\$\$/g;
const OBS_CODE_REGEXP = /(?<!`)`(?=[^`])[\s\S]*?`/g;
const OBS_DISPLAY_CODE_REGEXP = /```[\s\S]*?```/g;
const CODE_CSS_URL = `https://cdn.jsdelivr.net/npm/highlightjs-themes@1.0.0/arta.css`;
function escapeRegex(str) {
  // Got from stackoverflow - https://stackoverflow.com/questions/3561493/is-there-a-regexp-escape-function-in-javascript
  return str.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&");
}

/*Manages parsing notes into a dictionary formatted for AnkiConnect.

Input must be the note text.
Does NOT deal with finding the note in the file.*/
const TAG_PREFIX = "Tags: ";
const TAG_SEP = " ";
const ID_REGEXP_STR = String.raw`\n{0,3}(?:<!--)?(?:ID: (\d+).*)`;
const TRAILING_NOTE_ID_REGEXP =
  /^\s*(?:DEL\s*\n{0,3})?(?:<!--)?ID:\s*(\d+)/;
const TAG_REGEXP_STR = String.raw`(Tags: .*)`;
// const OBS_TAG_REGEXP = /#(\w+)/g; // upstream (matches inside HTML entities e.g. &#x27;)
const OBS_TAG_REGEXP = /(?<![&\w])#(\w+)/g; // VAULT PATCH
// ===== L2+L3+L4: Markdown → Anki pipeline (see Part B MdFieldProcessor / MdToAnkiHtml / AnkiNoteBuilder) =====
// ===== L1: CardIdentification — field assembly =====
function assembleRawMdFieldsFromLines(splitLines, fieldNames, fieldFromLine, currentFieldStart) {
  let fields = {};
  for (let field of fieldNames) {
    fields[field] = "";
  }
  let current_field = currentFieldStart;
  for (let line of splitLines) {
    [line, current_field] = fieldFromLine(line, current_field);
    fields[current_field] += line + "\n";
  }
  for (let key in fields) {
    fields[key] = fields[key].trim();
  }
  return fields;
}
function assembleRawMdFieldsFromWords(text, fieldNames) {
  let fields = {};
  for (let field of fieldNames) {
    fields[field] = "";
  }
  let current_field = fieldNames[0];
  for (let word of text.split(" ")) {
    for (let field of fieldNames) {
      if (word === field + ":") {
        current_field = field;
        word = "";
      }
    }
    fields[current_field] += word + " ";
  }
  for (let key in fields) {
    fields[key] = fields[key].trim();
  }
  return fields;
}
function assembleRawMdFieldsFromGroups(matchGroups, fieldNames) {
  let fields = {};
  for (let index in matchGroups) {
    fields[fieldNames[index]] = matchGroups[index] ? matchGroups[index] : "";
  }
  for (let field of fieldNames) {
    if (!fields.hasOwnProperty(field)) {
      fields[field] = "";
    }
  }
  return fields;
}
const ANKI_CLOZE_REGEXP = /{{c\d+::[\s\S]+?}}/;
const CLOZE_ERROR = 42;
const NOTE_TYPE_ERROR = 69;
function has_clozes(text) {
  /*Checks whether text actually has cloze deletions.*/
  return ANKI_CLOZE_REGEXP.test(text);
}
function note_has_clozes(note) {
  /*Checks whether a note has cloze deletions in any of its fields.*/
  for (let i in note.fields) {
    if (has_clozes(note.fields[i])) {
      return true;
    }
  }
  return false;
}
function resolveClozeIdentifier(identifier, noteType, fields) {
  if (
    identifier == null &&
    (noteType || "").includes("Cloze") &&
    !note_has_clozes({ fields })
  ) {
    return CLOZE_ERROR;
  }
  return identifier;
}
function splitTagString(tagStr) {
  if (!tagStr) {
    return [];
  }
  return tagStr
    .split(TAG_SEP)
    .map((tag) => tag.trim())
    .filter(Boolean);
}
function managedTagsForNote(file, parsed) {
  const tagSet = new Set([
    ...parsed.note.tags.filter(Boolean),
    ...splitTagString(file.global_tags),
    ...(file.data.template.tags || []).filter(Boolean),
  ]);
  return [...tagSet].join(" ");
}
function buildExistingIdSet(ids) {
  const set = new Set();
  for (let id of ids || []) {
    if (id != null && !Number.isNaN(Number(id))) {
      set.add(String(id));
    }
  }
  return set;
}
function peekTrailingNoteId(fileText, position) {
  const match = fileText.slice(position).match(TRAILING_NOTE_ID_REGEXP);
  return match ? parseInt(match[1], 10) : null;
}
function hasDelMarkerAfterMatch(fileText, position) {
  return /^\s*DEL\s*(?:\n|$)/m.test(fileText.slice(position));
}
function readAnkiActionResult(response) {
  if (response == null) {
    return null;
  }
  if (typeof response === "number" || typeof response === "boolean") {
    return response;
  }
  if (typeof response === "string") {
    throw response;
  }
  if (
    typeof response === "object" &&
    !Array.isArray(response) &&
    Object.prototype.hasOwnProperty.call(response, "error")
  ) {
    return parse(response);
  }
  return response;
}
function unwrapMultiBatch(batch, label) {
  if (batch == null) {
    return null;
  }
  if (Array.isArray(batch)) {
    return batch;
  }
  try {
    return parse(batch);
  } catch (error) {
    if (batch.error != null) {
      console.warn(label, batch.error);
      return null;
    }
    return batch.result ?? null;
  }
}
function isAnkiConnectWrapper(value) {
  return (
    value != null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, "error") &&
    Object.prototype.hasOwnProperty.call(value, "result")
  );
}
function unwrapAnkiConnectResult(result) {
  if (isAnkiConnectWrapper(result)) {
    if (result.error != null) {
      throw result.error;
    }
    return unwrapAnkiConnectResult(result.result);
  }
  return result;
}
function extractNoteInfoEntry(noteResponse) {
  let entry = noteResponse;
  try {
    entry = unwrapAnkiConnectResult(entry);
  } catch (error) {
    return { error };
  }
  if (entry && Array.isArray(entry.cards)) {
    return { entry };
  }
  return { entry, missingCards: entry != null };
}
function reportAnkiActionErrors(result, context) {
  let errorCount = 0;
  try {
    result = unwrapAnkiConnectResult(result);
  } catch (error) {
    console.warn(context, error);
    return 1;
  }
  if (result == null) {
    return 0;
  }
  if (typeof result === "number" || typeof result === "boolean") {
    return 0;
  }
  if (typeof result === "string") {
    if (result.length === 0) {
      return 0;
    }
    console.warn(context, result);
    return 1;
  }
  if (Array.isArray(result)) {
    for (let i = 0; i < result.length; i++) {
      errorCount += reportAnkiActionErrors(result[i], `${context} [${i}]`);
    }
    return errorCount;
  }
  if (typeof result === "object" && result.noteId != null) {
    return 0;
  }
  return 0;
}
function reportAnkiMultiBatchErrors(batchResults, label, ownFiles) {
  try {
    batchResults = unwrapAnkiConnectResult(batchResults);
  } catch (error) {
    console.warn(label, error);
    return 1;
  }
  if (!Array.isArray(batchResults)) {
    if (batchResults != null) {
      console.warn(label, "unexpected response shape", batchResults);
      return 1;
    }
    return 0;
  }
  let errorCount = 0;
  for (let fileIndex = 0; fileIndex < batchResults.length; fileIndex++) {
    const filePath = ownFiles[fileIndex]?.path ?? `index ${fileIndex}`;
    errorCount += reportAnkiActionErrors(
      batchResults[fileIndex],
      `${label} (${filePath})`,
    );
  }
  return errorCount;
}
function recordFileScanWarning(data, filePath, missingId = false) {
  if (data._syncState) {
    data._syncState.warn(missingId ? `missingId in ${filePath}` : `noteType/other in ${filePath}`);
    if (missingId && data._syncState.recordMissingId && filePath) {
      data._syncState.recordMissingId(filePath);
    }
  }
}
function deferUnresolvedIdNote(file, parsed) {
  if (!file.deferred_id_notes) {
    file.deferred_id_notes = [];
  }
  file.deferred_id_notes.push({ parsed });
}
function ensureGlobalRegExp(regexp) {
  return regexp.global
    ? regexp
    : new RegExp(
        regexp.source,
        regexp.flags.includes("g") ? regexp.flags : regexp.flags + "g",
      );
}
function isExistingAnkiNote(identifier, dataOrIds) {
  if (
    identifier == null ||
    identifier === CLOZE_ERROR ||
    identifier === NOTE_TYPE_ERROR ||
    Number.isNaN(Number(identifier))
  ) {
    return false;
  }
  const id = String(identifier);
  if (dataOrIds instanceof Set) {
    return dataOrIds.has(id);
  }
  if (dataOrIds && dataOrIds.existingIdSet instanceof Set) {
    return dataOrIds.existingIdSet.has(id);
  }
  const ids = Array.isArray(dataOrIds)
    ? dataOrIds
    : dataOrIds?.EXISTING_IDS || [];
  return ids.some((existing) => String(existing) === id);
}
class AbstractNote {
  text;
  split_text;
  current_field_num;
  delete;
  identifier;
  tags;
  note_type;
  field_names;
  current_field;
  ID_REGEXP = /(?:<!--)?ID: (\d+)/;
  formatter;
  curly_cloze;
  highlights_to_cloze;
  extract_obs_tags;
  no_note_type;
  constructor(
    note_text,
    fields_dict,
    curly_cloze,
    highlights_to_cloze,
    formatter,
  ) {
    this.text = note_text.trim();
    this.current_field_num = 0;
    this.delete = false;
    this.no_note_type = false;
    this.split_text = this.getSplitText();
    this.identifier = this.getIdentifier();
    this.tags = this.getTags();
    this.note_type = this.getNoteType();
    if (!fields_dict.hasOwnProperty(this.note_type)) {
      this.no_note_type = true;
      return;
    }
    this.field_names = fields_dict[this.note_type];
    this.current_field = this.field_names[0];
    this.formatter = formatter;
    this.curly_cloze = curly_cloze;
    this.highlights_to_cloze = highlights_to_cloze;
    this.extract_obs_tags = false;
  }
  parse(deck, url, frozen_fields_dict, data, context) {
    this.extract_obs_tags = data.add_obs_tags;
    if (this.no_note_type) {
      return AnkiNoteBuilder.build({
        noteType: this.note_type,
        fields: {},
        identifier: this.identifier,
        tags: this.tags,
        deck,
        url,
        frozen_fields_dict,
        data,
        formatter: this.formatter,
        context,
        no_note_type: true,
      });
    }
    const fields = this.getFields();
    const identifier = resolveClozeIdentifier(
      this.identifier,
      this.note_type,
      fields,
    );
    return AnkiNoteBuilder.build({
      noteType: this.note_type,
      fields,
      identifier,
      tags: this.tags,
      deck,
      url,
      frozen_fields_dict,
      data,
      formatter: this.formatter,
      context,
      no_note_type: false,
    });
  }
}

// ===== L4: AnkiNoteBuilder — HTML card payload (no md/html semantic rewrite) =====
const AnkiNoteBuilder = {
  build({
    noteType,
    fields,
    identifier,
    tags,
    deck,
    url,
    frozen_fields_dict,
    data,
    formatter,
    context,
    no_note_type,
  }) {
    const template = { ...data.template, tags: [...data.template.tags] };
    template["modelName"] = noteType;
    if (no_note_type) {
      return { note: template, identifier: NOTE_TYPE_ERROR };
    }
    template["fields"] = fields;
    const file_link_fields = data.file_link_fields;
    if (url) {
      formatter.format_note_with_url(
        template,
        url,
        file_link_fields[noteType],
      );
    }
    if (Object.keys(frozen_fields_dict).length) {
      formatter.format_note_with_frozen_fields(template, frozen_fields_dict);
    }
    if (context) {
      const context_field = data.context_fields[noteType];
      if (context_field) {
        template["fields"][context_field] += context;
      }
    }
    template["tags"].push(...tags);
    template["deckName"] = deck;
    return { note: template, identifier };
  },
};

class Note extends AbstractNote {
  getSplitText() {
    return this.text.split("\n");
  }
  getIdentifier() {
    if (this.ID_REGEXP.test(this.split_text[this.split_text.length - 1])) {
      return parseInt(this.ID_REGEXP.exec(this.split_text.pop())[1]);
    } else {
      return null;
    }
  }
  getTags() {
    if (this.split_text[this.split_text.length - 1].startsWith(TAG_PREFIX)) {
      return this.split_text.pop().slice(TAG_PREFIX.length).split(TAG_SEP);
    } else {
      return [];
    }
  }
  getNoteType() {
    return this.split_text[0];
  }
  fieldFromLine(line, current_field) {
    /*From a given line, determine the next field to add text into.

        Then, return the stripped line, and the field.*/
    for (let field of this.field_names) {
      if (line.startsWith(field + ":")) {
        return [line.slice((field + ":").length), field];
      }
    }
    return [line, current_field];
  }
  assembleRawMdFields() {
    return assembleRawMdFieldsFromLines(
      this.split_text.slice(1),
      this.field_names,
      (line, current) => this.fieldFromLine(line, current),
      this.current_field,
    );
  }
  getFields() {
    const raw = this.assembleRawMdFields();
    return this.formatter.formatRawFields(raw, {
      noteType: this.note_type,
      curlyCloze: this.curly_cloze,
      highlightsToCloze: this.highlights_to_cloze,
      extractObsTags: this.extract_obs_tags,
      tagCollector: this,
    });
  }
}
class InlineNote extends AbstractNote {
  static TAG_REGEXP = /Tags: (.*)/;
  static ID_REGEXP = /(?:<!--)?ID: (\d+)/;
  static TYPE_REGEXP = /\[(.*?)\]/;
  getSplitText() {
    return this.text.split(" ");
  }
  getIdentifier() {
    const result = this.text.match(InlineNote.ID_REGEXP);
    if (result) {
      this.text = this.text.slice(0, result.index).trim();
      return parseInt(result[1]);
    } else {
      return null;
    }
  }
  getTags() {
    const result = this.text.match(InlineNote.TAG_REGEXP);
    if (result) {
      this.text = this.text.slice(0, result.index).trim();
      return result[1].split(TAG_SEP);
    } else {
      return [];
    }
  }
  getNoteType() {
    const result = this.text.match(InlineNote.TYPE_REGEXP);
    this.text = this.text.slice(result.index + result[0].length);
    return result[1];
  }
  assembleRawMdFields() {
    return assembleRawMdFieldsFromWords(this.text, this.field_names);
  }
  getFields() {
    const raw = this.assembleRawMdFields();
    return this.formatter.formatRawFields(raw, {
      noteType: this.note_type,
      curlyCloze: this.curly_cloze,
      highlightsToCloze: this.highlights_to_cloze,
      extractObsTags: this.extract_obs_tags,
      tagCollector: this,
    });
  }
}
class RegexNote {
  match;
  note_type;
  groups;
  identifier;
  tags;
  field_names;
  curly_cloze;
  highlights_to_cloze;
  extract_obs_tags;
  formatter;
  no_note_type;
  constructor(
    match,
    note_type,
    fields_dict,
    tags,
    id,
    curly_cloze,
    highlights_to_cloze,
    formatter,
  ) {
    this.match = match;
    this.note_type = note_type;
    this.identifier = id ? parseInt(this.match.pop()) : null;
    this.tags = tags
      ? splitTagString(this.match.pop().slice(TAG_PREFIX.length))
      : [];
    this.no_note_type = !fields_dict.hasOwnProperty(note_type);
    if (!this.no_note_type) {
      this.field_names = fields_dict[note_type];
    }
    this.curly_cloze = curly_cloze;
    this.formatter = formatter;
    this.highlights_to_cloze = highlights_to_cloze;
    this.extract_obs_tags = false;
  }
  assembleRawMdFields() {
    return assembleRawMdFieldsFromGroups(
      this.match.slice(1),
      this.field_names,
    );
  }
  getFields() {
    const raw = this.assembleRawMdFields();
    return this.formatter.formatRawFields(raw, {
      noteType: this.note_type,
      curlyCloze: this.curly_cloze,
      highlightsToCloze: this.highlights_to_cloze,
      extractObsTags: this.extract_obs_tags,
      tagCollector: this,
    });
  }
  parse(deck, url = "", frozen_fields_dict, data, context) {
    this.extract_obs_tags = data.add_obs_tags;
    if (this.no_note_type) {
      return AnkiNoteBuilder.build({
        noteType: this.note_type,
        fields: {},
        identifier: this.identifier,
        tags: this.tags,
        deck,
        url,
        frozen_fields_dict,
        data,
        formatter: this.formatter,
        context,
        no_note_type: true,
      });
    }
    const fields = this.getFields();
    const identifier = resolveClozeIdentifier(
      this.identifier,
      this.note_type,
      fields,
    );
    return AnkiNoteBuilder.build({
      noteType: this.note_type,
      fields,
      identifier,
      tags: this.tags,
      deck,
      url,
      frozen_fields_dict,
      data,
      formatter: this.formatter,
      context,
      no_note_type: false,
    });
  }
}

async function settingToData(app, settings, fields_dict) {
  let result = {};
  //Some processing required
  result.vault_name = app.vault.getName();
  result.fields_dict = fields_dict;
  result.custom_regexps = settings.CUSTOM_REGEXPS;
  result.file_link_fields = settings.FILE_LINK_FIELDS;
  result.context_fields = settings.CONTEXT_FIELDS;
  result.folder_decks = settings.FOLDER_DECKS;
  result.folder_tags = settings.FOLDER_TAGS;
  result.template = {
    deckName: settings.Defaults.Deck,
    modelName: "",
    fields: {},
    options: {
      // allowDuplicate: false, // upstream
      allowDuplicate: true, // VAULT PATCH
      duplicateScope: "deck",
    },
    tags: [settings.Defaults.Tag],
  };
  result.EXISTING_IDS = await invoke("findNotes", { query: "" });
  result.existingIdSet = buildExistingIdSet(result.EXISTING_IDS);
  //RegExp section
  result.FROZEN_REGEXP = new RegExp(
    escapeRegex(settings.Syntax["Frozen Fields Line"]) +
      String.raw` - (.*?):\n((?:[^\n][\n]?)+)`,
    "g",
  );
  result.DECK_REGEXP = new RegExp(
    String.raw`^` +
      escapeRegex(settings.Syntax["Target Deck Line"]) +
      String.raw`(?:\n|: )(.*)`,
    "m",
  );
  result.TAG_REGEXP = new RegExp(
    String.raw`^` +
      escapeRegex(settings.Syntax["File Tags Line"]) +
      String.raw`(?:\n|: )(.*)`,
    "m",
  );
  result.NOTE_REGEXP = new RegExp(
    String.raw`^` +
      escapeRegex(settings.Syntax["Begin Note"]) +
      String.raw`\n([\s\S]*?\n)` +
      escapeRegex(settings.Syntax["End Note"]),
    "gm",
  );
  result.INLINE_REGEXP = new RegExp(
    escapeRegex(settings.Syntax["Begin Inline Note"]) +
      String.raw`(.*?)` +
      escapeRegex(settings.Syntax["End Inline Note"]),
    "g",
  );
  result.EMPTY_REGEXP = new RegExp(
    escapeRegex(settings.Syntax["Delete Note Line"]) + ID_REGEXP_STR,
    "g",
  );
  //Just a simple transfer
  result.curly_cloze = settings.Defaults.CurlyCloze;
  result.highlights_to_cloze =
    settings.Defaults["CurlyCloze - Highlights to Clozes"];
  result.add_file_link = settings.Defaults["Add File Link"];
  result.comment = settings.Defaults["ID Comments"];
  result.add_context = settings.Defaults["Add Context"];
  result.add_obs_tags = settings.Defaults["Add Obsidian Tags"];
  result.ignored_file_globs = settings.IGNORED_FILE_GLOBS ?? [];
  return result;
}
