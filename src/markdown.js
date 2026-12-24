const ANKI_MATH_REGEXP = /(\\\[[\s\S]*?\\\])|(\\\([\s\S]*?\\\))/g;
const HIGHLIGHT_REGEXP = /==(.*?)==/g;
const MATH_REPLACE = "OBSTOANKIMATH";
const OBS_DISPLAY_MATH_REPLACE = "OBSTOANKIOBSDMATH";
const OBS_INLINE_MATH_REPLACE = "OBSTOANKIOBSIMATH";
const ANKI_CLOZE_REPLACE = "OBSTOANKICLOZE";
const INLINE_CODE_REPLACE = "OBSTOANKICODEINLINE";
const DISPLAY_CODE_REPLACE = "OBSTOANKICODEDISPLAY";
const OBS_MARK_STYLE = "background-color:#ffeb3b99";
const CLOZE_REGEXP =
  /(?:(?<!{){(?:c?(\d+)[:|])?(?!{))((?:[^\n][\n]?)+?)(?:(?<!})}(?!}))/g;
const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".gif", ".bmp", ".svg", ".tiff"];
const AUDIO_EXTS = [".wav", ".m4a", ".flac", ".mp3", ".wma", ".aac", ".webm"];
const PARA_OPEN = "<p>";
const PARA_CLOSE = "</p>";
let cloze_unset_num = 1;
let converter = new showdown.Converter({
  simplifiedAutoLink: true,
  literalMidWordUnderscores: true,
  tables: true,
  tasklists: true,
  simpleLineBreaks: true,
  requireSpaceBeforeHeadingText: true,
  extensions: [lib],
});
function escapeHtml(unsafe) {
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// ===== L2: MdFieldProcessor — raw Markdown field content =====
function extractObsidianTags(text) {
  const tags = [];
  const cleaned = text.replace(OBS_TAG_REGEXP, (match, tag) => {
    tags.push(tag);
    return "";
  });
  return [cleaned, tags];
}
function unescapeObsidianMarkdownEscapes(text) {
  return text.replace(/\\([\`*_{}\[\]()>#+.!~=|:-])/g, "$1");
}
const MdFieldProcessor = {
  processField(md, options, formatter) {
    let note_text = md.trim();
    if (options.extractObsTags && options.tagCollector) {
      const [cleaned, tags] = extractObsidianTags(note_text);
      note_text = cleaned;
      options.tagCollector.tags.push(...tags);
    }
    let anki_cloze_matches;
    let obs_display_math_matches;
    let obs_inline_math_matches;
    let inline_code_matches;
    let display_code_matches;
    let math_matches;
    const cloze =
      (options.noteType || "").includes("Cloze") && options.curlyCloze;
    const highlights_to_cloze = options.highlightsToCloze;
    [note_text, anki_cloze_matches] = formatter.censor(
      note_text,
      ANKI_CLOZE_REGEXP,
      ANKI_CLOZE_REPLACE,
    );
    [note_text, obs_display_math_matches] = formatter.censor(
      note_text,
      OBS_DISPLAY_MATH_REGEXP,
      OBS_DISPLAY_MATH_REPLACE,
    );
    [note_text, obs_inline_math_matches] = formatter.censor(
      note_text,
      OBS_INLINE_MATH_REGEXP,
      OBS_INLINE_MATH_REPLACE,
    );
    [note_text, display_code_matches] = formatter.censor(
      note_text,
      OBS_DISPLAY_CODE_REGEXP,
      DISPLAY_CODE_REPLACE,
    );
    [note_text, inline_code_matches] = formatter.censor(
      note_text,
      OBS_CODE_REGEXP,
      INLINE_CODE_REPLACE,
    );
    note_text = unescapeObsidianMarkdownEscapes(note_text);
    note_text = formatter.restoreObsidianMathAsAnki(
      note_text,
      obs_display_math_matches,
      obs_inline_math_matches,
    );
    [note_text, math_matches] = formatter.censor(
      note_text,
      ANKI_MATH_REGEXP,
      MATH_REPLACE,
    );
    if (cloze) {
      if (highlights_to_cloze) {
        note_text = note_text.replace(HIGHLIGHT_REGEXP, "{$1}");
      }
      note_text = formatter.curly_to_cloze(note_text);
    }
    note_text = formatter.getAndFormatMedias(note_text);
    note_text = formatter.formatLinks(note_text);
    note_text = note_text.replace(
      HIGHLIGHT_REGEXP,
      '<mark style="' + OBS_MARK_STYLE + '">$1</mark>',
    );
    return {
      md: note_text,
      masks: {
        math_matches,
        anki_cloze_matches,
        inline_code_matches,
        display_code_matches,
      },
    };
  },
};

// ===== L3: MdToAnkiHtml — showdown conversion + mask restore =====
const MdToAnkiHtml = {
  convertField(processed, formatter) {
    let note_text = processed.md;
    const {
      math_matches,
      anki_cloze_matches,
      inline_code_matches,
      display_code_matches,
    } = processed.masks;
    const add_highlight_css = display_code_matches.length > 0;
    note_text = formatter.decensor(
      note_text,
      DISPLAY_CODE_REPLACE,
      display_code_matches,
      false,
    );
    note_text = formatter.decensor(
      note_text,
      INLINE_CODE_REPLACE,
      inline_code_matches,
      false,
    );
    note_text = converter.makeHtml(note_text);
    note_text = note_text.replace(/&;/g, "&amp;");
    note_text = formatter.decensor(note_text, MATH_REPLACE, math_matches, false);
    note_text = formatter
      .decensor(note_text, ANKI_CLOZE_REPLACE, anki_cloze_matches, false)
      .trim();
    if (note_text.startsWith(PARA_OPEN) && note_text.endsWith(PARA_CLOSE)) {
      note_text = note_text.slice(PARA_OPEN.length, -1 * PARA_CLOSE.length);
    }
    if (add_highlight_css) {
      note_text =
        '<link href="' + CODE_CSS_URL + '" rel="stylesheet">' + note_text;
    }
    return note_text;
  },
};

class FormatConverter {
  file_cache;
  vault_name;
  detectedMedia;
  constructor(file_cache, vault_name) {
    this.vault_name = vault_name;
    this.file_cache = file_cache;
    this.detectedMedia = new Set();
  }
  getUrlFromLink(link) {
    return (
      "obsidian://open?vault=" +
      encodeURIComponent(this.vault_name) +
      String.raw`&file=` +
      encodeURIComponent(link)
    );
  }
  format_note_with_url(note, url, field) {
    note.fields[field] +=
      '<br><a href="' + url + '" class="obsidian-link">Obsidian</a>';
  }
  format_note_with_frozen_fields(note, frozen_fields_dict) {
    for (let field in note.fields) {
      note.fields[field] += frozen_fields_dict[note.modelName][field];
    }
  }
  /*
  // --- upstream obsidian_to_anki_math() (disabled; conflates $ math with \\[ escapes) ---
  obsidian_to_anki_math(note_text) {
    return note_text
      .replace(OBS_DISPLAY_MATH_REGEXP, "\\[$1\\]")
      .replace(OBS_INLINE_MATH_REGEXP, "\\($1\\)");
  }
  // --- end upstream ---
  */
  restoreObsidianMathAsAnki(
    note_text,
    display_math_matches,
    inline_math_matches,
  ) {
    for (let match of display_math_matches) {
      note_text = note_text.replace(
        OBS_DISPLAY_MATH_REPLACE,
        "\\[" + match.slice(2, -2) + "\\]",
      );
    }
    for (let match of inline_math_matches) {
      note_text = note_text.replace(
        OBS_INLINE_MATH_REPLACE,
        "\\(" + match.slice(1, -1) + "\\)",
      );
    }
    return note_text;
  }
  cloze_repl(_1, match_id, match_content) {
    if (match_id == undefined) {
      let result =
        "{{c" + cloze_unset_num.toString() + "::" + match_content + "}}";
      cloze_unset_num += 1;
      return result;
    }
    let result = "{{c" + match_id + "::" + match_content + "}}";
    return result;
  }
  curly_to_cloze(text) {
    /*Change text in curly brackets to Anki-formatted cloze.*/
    text = text.replace(CLOZE_REGEXP, this.cloze_repl);
    cloze_unset_num = 1;
    return text;
  }
  getAndFormatMedias(note_text) {
    if (!this.file_cache.embeds?.length || !note_text.includes("!")) return note_text;
    this.embeds ??= this.indexLinks(this.file_cache.embeds);
    for (const embed of this.embeds.values()) {
      if (!note_text.includes(embed.original)) continue;
      this.detectedMedia.add(embed.link);
      const ext = path$1.extname(embed.link);
      const filename = path$1.basename(embed.link);
      if (AUDIO_EXTS.includes(ext)) {
        note_text = note_text.replaceAll(embed.original, () => `[sound:${filename}]`);
      } else if (IMAGE_EXTS.includes(ext)) {
        note_text = note_text.replaceAll(embed.original, () => `<img src="${filename}" alt="${embed.displayText}">`);
      } else {
        console.warn("Unsupported extension: ", ext);
      }
    }
    return note_text;
  }
  indexLinks(links) {
    const byText = new Map();
    for (const link of links) {
      if (link.original && !byText.has(link.original)) byText.set(link.original, link);
    }
    return byText;
  }
  formatLinks(note_text) {
    if (!this.file_cache.links?.length || !note_text.includes("[")) return note_text;
    this.links ??= this.indexLinks(this.file_cache.links);
    for (const link of this.links.values()) {
      if (!note_text.includes(link.original)) continue;
      const html = `<a href="${this.getUrlFromLink(link.link)}">${link.displayText}</a>`;
      note_text = note_text.replaceAll(link.original, () => html);
    }
    return note_text;
  }
  censor(note_text, regexp, mask) {
    const matches = [];
    const masked = note_text.replace(ensureGlobalRegExp(regexp), (match) => {
      matches.push(match);
      return mask;
    });
    return [masked, matches];
  }
  decensor(note_text, mask, replacements, escape) {
    for (let replacement of replacements) {
      note_text = note_text.replace(
        mask,
        escape ? escapeHtml(replacement) : replacement,
      );
    }
    return note_text;
  }
  formatRawFields(rawFields, options) {
    const htmlFields = {};
    for (let key in rawFields) {
      const processed = MdFieldProcessor.processField(
        rawFields[key],
        options,
        this,
      );
      htmlFields[key] = MdToAnkiHtml.convertField(processed, this).trim();
    }
    return htmlFields;
  }
  format(note_text, cloze, highlights_to_cloze) {
    const processed = MdFieldProcessor.processField(
      note_text,
      {
        noteType: cloze ? "Cloze" : "",
        curlyCloze: cloze,
        highlightsToCloze: highlights_to_cloze,
        extractObsTags: false,
      },
      this,
    );
    return MdToAnkiHtml.convertField(processed, this);
  }
  // formatObsidianSemantic absorbed into MdFieldProcessor + MdToAnkiHtml
  /*
  // --- upstream format() body (obsidian-to-anki-plugin original; disabled) ---
  format_upstream_DISABLED(note_text, cloze, highlights_to_cloze) {
    note_text = this.obsidian_to_anki_math(note_text);
    let math_matches;
    let inline_code_matches;
    let display_code_matches;
    const add_highlight_css = note_text.match(OBS_DISPLAY_CODE_REGEXP)
      ? true
      : false;
    [note_text, math_matches] = this.censor(
      note_text,
      ANKI_MATH_REGEXP,
      MATH_REPLACE
    );
    [note_text, display_code_matches] = this.censor(
      note_text,
      OBS_DISPLAY_CODE_REGEXP,
      DISPLAY_CODE_REPLACE
    );
    [note_text, inline_code_matches] = this.censor(
      note_text,
      OBS_CODE_REGEXP,
      INLINE_CODE_REPLACE
    );
    if (cloze) {
      if (highlights_to_cloze) {
        note_text = note_text.replace(HIGHLIGHT_REGEXP, "{$1}");
      }
      note_text = this.curly_to_cloze(note_text);
    }
    note_text = this.getAndFormatMedias(note_text);
    note_text = this.formatLinks(note_text);
    note_text = note_text.replace(
      HIGHLIGHT_REGEXP,
      String.raw`<mark>$1</mark>`
    );
    note_text = this.decensor(
      note_text,
      DISPLAY_CODE_REPLACE,
      display_code_matches,
      false
    );
    note_text = this.decensor(
      note_text,
      INLINE_CODE_REPLACE,
      inline_code_matches,
      false
    );
    note_text = converter.makeHtml(note_text);
    note_text = this.decensor(
      note_text,
      MATH_REPLACE,
      math_matches,
      true
    ).trim();
    if (note_text.startsWith(PARA_OPEN) && note_text.endsWith(PARA_CLOSE)) {
      note_text = note_text.slice(PARA_OPEN.length, -1 * PARA_CLOSE.length);
    }
    if (add_highlight_css) {
      note_text =
        '<link href="' + CODE_CSS_URL + '" rel="stylesheet">' + note_text;
    }
    return note_text;
  }
  // --- end upstream format() ---
  */
}

/*Performing plugin operations on markdown file contents*/
const double_regexp = /(?:\r\n|\r|\n)((?:\r\n|\r|\n)(?:<!--)?ID: \d+)/g;
function id_to_str(identifier, inline = false, comment = false) {
  let result = "ID: " + identifier.toString();
  if (comment) {
    result = "<!--" + result + "-->";
  }
  if (inline) {
    result += " ";
  } else {
    result += "\n";
  }
  return result;
}
function string_insert(text, position_inserts) {
  /*Insert strings in position_inserts into text, at indices.

    position_inserts will look like:
    [(0, "hi"), (3, "hello"), (5, "beep")]*/
  let offset = 0;
  const parts = [];
  for (const [position, insertion] of position_inserts.sort((a, b) => a[0] - b[0])) {
    parts.push(text.slice(offset, position), insertion);
    offset = position;
  }
  parts.push(text.slice(offset));
  return parts.join("");
}
function spans(pattern, text) {
  /*Return a list of span-tuples for matches of pattern in text.*/
  let output = [];
  const globalPattern = ensureGlobalRegExp(pattern);
  let matches = text.matchAll(globalPattern);
  for (let match of matches) {
    output.push([match.index, match.index + match[0].length]);
  }
  return output;
}
function* findignore(pattern, text, ignore_spans) {
  // RegExp matches arrive in order. Only the furthest end of an eligible
  // interval matters for containment. Retain the original one-character margin.
  const sorted = ignore_spans.slice().sort((a, b) => a[0] - b[0]);
  let index = 0;
  let end = -Infinity;
  for (const match of text.matchAll(ensureGlobalRegExp(pattern))) {
    while (index < sorted.length && sorted[index][0] <= match.index + 1) {
      end = Math.max(end, sorted[index++][1]);
    }
    const matchEnd = match.index + match[0].length;
    if (matchEnd <= end + 1) continue;
    const previousCount = ignore_spans.length;
    yield match;
    if (ignore_spans.length > previousCount) end = Math.max(end, matchEnd);
  }
}
class AbstractFile {
  file;
  path;
  url;
  original_file;
  data;
  file_cache;
  frozen_fields_dict;
  target_deck;
  global_tags;
  notes_to_add;
  id_indexes;
  notes_to_edit;
  notes_to_delete;
  all_notes_to_add;
  note_ids;
  card_ids;
  tags;
  formatter;
  constructor(file_contents, path, url, data, file_cache) {
    this.data = data;
    this.file = file_contents;
    this.path = path;
    this.url = url;
    this.original_file = this.file;
    this.file_cache = file_cache ?? {};
    this.formatter = new FormatConverter(this.file_cache, this.data.vault_name);
  }
  setup_frozen_fields_dict() {
    let frozen_fields_dict = {};
    for (let note_type in this.data.fields_dict) {
      let fields = this.data.fields_dict[note_type];
      let temp_dict = {};
      for (let field of fields) {
        temp_dict[field] = "";
      }
      frozen_fields_dict[note_type] = temp_dict;
    }
    for (let match of this.file.matchAll(this.data.FROZEN_REGEXP)) {
      const [note_type, fields] = [match[1], match[2]];
      if (!this.data.fields_dict.hasOwnProperty(note_type)) {
        console.warn(
          "Unknown note type in frozen fields:",
          note_type,
          "in file",
          this.path,
        );
        continue;
      }
      const virtual_note = note_type + "\n" + fields;
      const parsed_fields = new Note(
        virtual_note,
        this.data.fields_dict,
        this.data.curly_cloze,
        this.data.highlights_to_cloze,
        this.formatter,
      ).getFields();
      frozen_fields_dict[note_type] = parsed_fields;
    }
    this.frozen_fields_dict = frozen_fields_dict;
  }
  setup_target_deck() {
    const result = this.file.match(this.data.DECK_REGEXP);
    this.target_deck = result ? result[1] : this.data.template["deckName"];
  }
  setup_global_tags() {
    const result = this.file.match(this.data.TAG_REGEXP);
    this.global_tags = result ? result[1] : "";
  }
  getHash() {
    if (this.originalHash && this.original_file === this.file) return this.originalHash;
    return md5.Md5.hashStr(this.file);
  }
  scanDeletions() {
    for (let match of this.file.matchAll(this.data.EMPTY_REGEXP)) {
      this.notes_to_delete.push(parseInt(match[1]));
    }
  }
  getContextAtIndex(position) {
    if (!this.file_cache.headings?.length) return this.path;
    if (!this.contexts) {
      const stack = [];
      this.contexts = this.file_cache.headings.map(({ level, heading, position }) => {
        while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
        stack.push({ level, heading });
        return {
          offset: position.start.offset,
          value: [this.path, ...stack.map((item) => item.heading)].join(" > "),
        };
      });
    }
    // Separate regex passes may visit the same headings out of order.
    let low = 0;
    let high = this.contexts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.contexts[mid].offset <= position) low = mid + 1;
      else high = mid;
    }
    return low ? this.contexts[low - 1].value : this.path;
  }
  removeEmpties() {
    this.file = this.file.replace(this.data.EMPTY_REGEXP, "");
  }
  getCreateDecks() {
    let actions = [];
    for (let note of this.all_notes_to_add) {
      actions.push(createDeck(note.deckName));
    }
    return multi(actions);
  }
  getAddNotes() {
    let actions = [];
    for (let note of this.all_notes_to_add) {
      actions.push(addNote(note));
    }
    return multi(actions);
  }
  getDeleteNotes() {
    return deleteNotes(this.notes_to_delete);
  }
  getUpdateFields() {
    let actions = [];
    for (let parsed of this.notes_to_edit) {
      actions.push(updateNoteFields(parsed.identifier, parsed.note.fields));
    }
    return multi(actions);
  }
  getNoteInfo() {
    let IDs = [];
    for (let parsed of this.notes_to_edit) {
      IDs.push(parsed.identifier);
    }
    return notesInfo(IDs);
  }
  getChangeDecks() {
    return changeDeck(this.card_ids ?? [], this.target_deck);
  }
  getClearTags() {
    let actions = [];
    for (let parsed of this.notes_to_edit) {
      const tags = managedTagsForNote(this, parsed);
      if (tags) {
        actions.push(removeTags([parsed.identifier], tags));
      }
    }
    return multi(actions);
  }
  getAddTags() {
    let actions = [];
    for (let parsed of this.notes_to_edit) {
      const tags = managedTagsForNote(this, parsed);
      if (tags) {
        actions.push(addTags([parsed.identifier], tags));
      }
    }
    return multi(actions);
  }
}
class AllFile extends AbstractFile {
  ignore_spans;
  custom_regexps;
  inline_notes_to_add;
  inline_id_indexes;
  regex_notes_to_add;
  regex_id_indexes;
  constructor(file_contents, path, url, data, file_cache) {
    super(file_contents, path, url, data, file_cache);
    this.custom_regexps = data.custom_regexps;
  }
  add_spans_to_ignore() {
    this.ignore_spans = [];
    this.ignore_spans.push(...spans(this.data.FROZEN_REGEXP, this.file));
    const deck_result = this.file.match(this.data.DECK_REGEXP);
    if (deck_result) {
      this.ignore_spans.push([
        deck_result.index,
        deck_result.index + deck_result[0].length,
      ]);
    }
    const tag_result = this.file.match(this.data.TAG_REGEXP);
    if (tag_result) {
      this.ignore_spans.push([
        tag_result.index,
        tag_result.index + tag_result[0].length,
      ]);
    }
    this.ignore_spans.push(...spans(this.data.NOTE_REGEXP, this.file));
    this.ignore_spans.push(...spans(this.data.INLINE_REGEXP, this.file));
    this.ignore_spans.push(...spans(OBS_INLINE_MATH_REGEXP, this.file));
    this.ignore_spans.push(...spans(OBS_DISPLAY_MATH_REGEXP, this.file));
    this.ignore_spans.push(...spans(OBS_CODE_REGEXP, this.file));
    this.ignore_spans.push(...spans(OBS_DISPLAY_CODE_REGEXP, this.file));
  }
  setupScan() {
    this.setup_frozen_fields_dict();
    this.setup_target_deck();
    this.setup_global_tags();
    if (Object.values(this.custom_regexps).some(Boolean)) this.add_spans_to_ignore();
    this.notes_to_add = [];
    this.inline_notes_to_add = [];
    this.regex_notes_to_add = [];
    this.id_indexes = [];
    this.inline_id_indexes = [];
    this.regex_id_indexes = [];
    this.notes_to_edit = [];
    this.notes_to_delete = [];
    this.card_ids = [];
    this.note_ids = [];
    this.deferred_id_notes = [];
  }
  scanNotes() {
    for (let note_match of this.file.matchAll(this.data.NOTE_REGEXP)) {
      let [note, position] = [
        note_match[1],
        note_match.index +
          note_match[0].indexOf(note_match[1]) +
          note_match[1].length,
      ];
      // That second thing essentially gets the index of the end of the first capture group.
      let parsed = new Note(
        note,
        this.data.fields_dict,
        this.data.curly_cloze,
        this.data.highlights_to_cloze,
        this.formatter,
      ).parse(
        this.target_deck,
        this.url,
        this.frozen_fields_dict,
        this.data,
        this.data.add_context ? this.getContextAtIndex(note_match.index) : "",
      );
      if (parsed.identifier == null) {
        // Need to make sure global_tags get added
        parsed.note.tags.push(...splitTagString(this.global_tags));
        this.notes_to_add.push(parsed.note);
        this.id_indexes.push(position);
      } else if (!isExistingAnkiNote(parsed.identifier, this.data)) {
        if (parsed.identifier == CLOZE_ERROR) {
          continue;
        }
        // Need to show an error otherwise
        else if (parsed.identifier == NOTE_TYPE_ERROR) {
          console.warn(
            "Did not recognise note type ",
            parsed.note.modelName,
            " in file ",
            this.path,
          );
          recordFileScanWarning(this.data, this.path);
        } else {
          console.warn(
            "Note with id",
            parsed.identifier,
            " in file ",
            this.path,
            " does not exist in Anki!",
          );
          recordFileScanWarning(this.data, this.path, true);
          deferUnresolvedIdNote(this, parsed);
        }
      } else {
        this.notes_to_edit.push(parsed);
      }
    }
  }
  scanInlineNotes() {
    for (let note_match of this.file.matchAll(this.data.INLINE_REGEXP)) {
      let [note, position] = [
        note_match[1],
        note_match.index +
          note_match[0].indexOf(note_match[1]) +
          note_match[1].length,
      ];
      // That second thing essentially gets the index of the end of the first capture group.
      let parsed = new InlineNote(
        note,
        this.data.fields_dict,
        this.data.curly_cloze,
        this.data.highlights_to_cloze,
        this.formatter,
      ).parse(
        this.target_deck,
        this.url,
        this.frozen_fields_dict,
        this.data,
        this.data.add_context ? this.getContextAtIndex(note_match.index) : "",
      );
      if (parsed.identifier == null) {
        // Need to make sure global_tags get added
        parsed.note.tags.push(...splitTagString(this.global_tags));
        this.inline_notes_to_add.push(parsed.note);
        this.inline_id_indexes.push(position);
      } else if (!isExistingAnkiNote(parsed.identifier, this.data)) {
        // Need to show an error
        if (parsed.identifier == CLOZE_ERROR) {
          continue;
        }
        console.warn(
          "Note with id",
          parsed.identifier,
          " in file ",
          this.path,
          " does not exist in Anki!",
        );
        recordFileScanWarning(this.data, this.path, true);
        deferUnresolvedIdNote(this, parsed);
      } else {
        this.notes_to_edit.push(parsed);
      }
    }
  }
  search(note_type, regexp_str) {
    //Search the file for regex matches
    //ignoring matches inside ignore_spans,
    //and adding any matches to ignore_spans.
    for (let search_id of [true, false]) {
      for (let search_tags of [true, false]) {
        let id_str = search_id ? ID_REGEXP_STR : "";
        let tag_str = search_tags ? TAG_REGEXP_STR : "";
        let regexp = new RegExp(regexp_str + tag_str + id_str, "gm");
        for (let match of findignore(regexp, this.file, this.ignore_spans)) {
          this.ignore_spans.push([match.index, match.index + match[0].length]);
          const parsed = new RegexNote(
            match,
            note_type,
            this.data.fields_dict,
            search_tags,
            search_id,
            this.data.curly_cloze,
            this.data.highlights_to_cloze,
            this.formatter,
          ).parse(
            this.target_deck,
            this.url,
            this.frozen_fields_dict,
            this.data,
            this.data.add_context ? this.getContextAtIndex(match.index) : "",
          );
          if (search_id) {
            if (!isExistingAnkiNote(parsed.identifier, this.data)) {
              if (parsed.identifier == null) {
                this.ignore_spans.pop();
                continue;
              }
              if (parsed.identifier == CLOZE_ERROR) {
                // This means it wasn't actually a note! So we should remove it from ignore_spans
                this.ignore_spans.pop();
                continue;
              }
              if (parsed.identifier == NOTE_TYPE_ERROR) {
                console.warn(
                  "Did not recognise note type ",
                  parsed.note.modelName,
                  " in file ",
                  this.path,
                );
                recordFileScanWarning(this.data, this.path);
                this.ignore_spans.pop();
                continue;
              }
              console.warn(
                "Note with id",
                parsed.identifier,
                " in file ",
                this.path,
                " does not exist in Anki!",
              );
              recordFileScanWarning(this.data, this.path, true);
              deferUnresolvedIdNote(this, parsed);
            } else {
              this.notes_to_edit.push(parsed);
            }
          } else {
            if (parsed.identifier == CLOZE_ERROR) {
              // This means it wasn't actually a note! So we should remove it from ignore_spans
              this.ignore_spans.pop();
              continue;
            }
            if (parsed.identifier == NOTE_TYPE_ERROR) {
              console.warn(
                "Did not recognise note type ",
                parsed.note.modelName,
                " in file ",
                this.path,
              );
              recordFileScanWarning(this.data, this.path);
              this.ignore_spans.pop();
              continue;
            }
            const afterPos = match.index + match[0].length;
            if (hasDelMarkerAfterMatch(this.file, afterPos)) {
              continue;
            }
            const trailingId = peekTrailingNoteId(this.file, afterPos);
            if (
              trailingId != null &&
              isExistingAnkiNote(trailingId, this.data)
            ) {
              continue;
            }
            parsed.note.tags.push(...splitTagString(this.global_tags));
            this.regex_notes_to_add.push(parsed.note);
            this.regex_id_indexes.push(match.index + match[0].length);
          }
        }
      }
    }
  }
  scanFile() {
    this.setupScan();
    this.scanNotes();
    this.scanInlineNotes();
    for (let note_type in this.custom_regexps) {
      const regexp_str = this.custom_regexps[note_type];
      if (regexp_str) {
        this.search(note_type, regexp_str);
      }
    }
    this.all_notes_to_add = this.notes_to_add
      .concat(this.inline_notes_to_add)
      .concat(this.regex_notes_to_add);
    this.scanDeletions();
  }
  fix_newline_ids() {
    this.file = this.file.replace(double_regexp, "$1");
  }
  writeIDs() {
    let normal_inserts = [];
    this.id_indexes.forEach((id_position, index) => {
      const identifier = this.note_ids[index];
      if (identifier) {
        normal_inserts.push([
          id_position,
          id_to_str(identifier, false, this.data.comment),
        ]);
      }
    });
    let inline_inserts = [];
    this.inline_id_indexes.forEach((id_position, index) => {
      const identifier = this.note_ids[index + this.notes_to_add.length]; //Since regular then inline
      if (identifier) {
        inline_inserts.push([
          id_position,
          id_to_str(identifier, true, this.data.comment),
        ]);
      }
    });
    let regex_inserts = [];
    this.regex_id_indexes.forEach((id_position, index) => {
      const identifier =
        this.note_ids[
          index + this.notes_to_add.length + this.inline_notes_to_add.length
        ]; // Since regular then inline then regex
      if (identifier) {
        regex_inserts.push([
          id_position,
          "\n" + id_to_str(identifier, false, this.data.comment),
        ]);
      }
    });
    this.file = string_insert(
      this.file,
      normal_inserts.concat(inline_inserts).concat(regex_inserts),
    );
    this.fix_newline_ids();
  }
}
