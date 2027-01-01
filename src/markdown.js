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
    if (!(field in note.fields)) throw new Error(`Unknown file link field "${field}"`);
    note.fields[field] +=
      '<br><a href="' + url + '" class="obsidian-link">Obsidian</a>';
  }
  format_note_with_frozen_fields(note, frozen_fields_dict) {
    for (let field in note.fields) {
      note.fields[field] += frozen_fields_dict[note.modelName][field];
    }
  }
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
}

function id_to_str(identifier, comment) {
  const id = "ID: " + identifier;
  return comment ? "<!--" + id + "-->" : id;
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
function frontmatterLength(text) {
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
  if (!opening) return 0;
  const closing = /^---[ \t]*(?:\r?\n|$)/gm;
  closing.lastIndex = opening[0].length;
  return closing.exec(text) ? closing.lastIndex : 0;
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
    this.newline = file_contents.includes("\r\n") ? "\r\n" : "\n";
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
      const [note_type, fields] = [match[1], match[2].replace(/\r\n/g, "\n")];
      if (!this.data.fields_dict.hasOwnProperty(note_type)) {
        this.reportParseError(match.index, `Unknown frozen field note type "${note_type}"`);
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
    this.rawTargetDeck = result ? result[1] : this.data.template.deckName;
    this.target_deck = this.rawTargetDeck.trim();
    if (!this.target_deck) throw new Error("Empty target deck");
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
      const id = Number(match[1]);
      if (Number.isSafeInteger(id) && id > 0) this.notes_to_delete.push(id);
      else this.reportParseError(match.index, "Invalid deletion ID");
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
  removeEmpties(confirmed) {
    this.file = this.file.replace(this.data.EMPTY_REGEXP, (match, id) =>
      confirmed.has(Number(id)) ? "" : match);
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
  }
  reportParseError(offset, error) {
    const line = this.original_file.slice(0, offset).split("\n").length;
    this.data._syncState?.parseError(`${this.path}:${line}: ${error}`);
  }
  parseMatch(match, makeNote) {
    try {
      const parsed = makeNote().parse(
        this.target_deck,
        this.url,
        this.frozen_fields_dict,
        this.data,
        this.data.add_context ? this.getContextAtIndex(match.index) : "",
      );
      if (parsed.identifier === NOTE_TYPE_ERROR) {
        throw new Error(`Unknown note type "${parsed.note.modelName}"`);
      }
      if (parsed.identifier === CLOZE_ERROR) return null;
      if (parsed.identifier != null && (!Number.isSafeInteger(parsed.identifier) || parsed.identifier <= 0)) {
        throw new Error("Invalid Anki note ID");
      }
      parsed.offset = match.index;
      return parsed;
    } catch (error) {
      this.reportParseError(match.index, error);
      return null;
    }
  }
  queueNote(parsed, position, additions, positions) {
    if (parsed.identifier != null) {
      this.notes_to_edit.push(parsed);
      return;
    }
    parsed.note.tags.push(...splitTagString(this.global_tags));
    additions.push(parsed.note);
    positions.push(position);
  }
  scanDelimited(pattern, NoteClass, additions, positions) {
    for (const match of this.file.matchAll(pattern)) {
      const parsed = this.parseMatch(match, () => new NoteClass(
        match[1].replace(/\r\n/g, "\n"), this.data.fields_dict, this.data.curly_cloze, this.data.highlights_to_cloze, this.formatter,
      ));
      if (!parsed) continue;
      const end = match.index + match[0].indexOf(match[1]) + match[1].length;
      this.queueNote(parsed, end, additions, positions);
    }
  }
  search(note_type, regexp_str) {
    // Most-specific matches claim a span first, so an existing ID cannot
    // fall through to the add path before the remote lookup.
    for (const search_id of [true, false]) {
      for (const search_tags of [true, false]) {
        const id = search_id ? ID_REGEXP_STR : "";
        const tags = search_tags ? TAG_REGEXP_STR : "";
        const regexp = new RegExp(regexp_str + tags + id, "gm");
        for (const match of findignore(regexp, this.file, this.ignore_spans)) {
          const end = match.index + match[0].length;
          const parsed = this.parseMatch(match, () => new RegexNote(
            match, note_type, this.data.fields_dict, search_tags, search_id,
            this.data.curly_cloze, this.data.highlights_to_cloze, this.formatter,
          ));
          if (!parsed) continue;
          this.ignore_spans.push([match.index, end]);
          if (!search_id) {
            if (hasDelMarkerAfterMatch(this.file, end, this.data.delete_marker)) continue;
            const trailing = peekTrailingNoteId(this.file, end);
            if (trailing != null) {
              this.reportParseError(match.index, `Unexpected spacing before ID ${trailing}, skipped creation`);
              continue;
            }
          }
          this.queueNote(parsed, end, this.regex_notes_to_add, this.regex_id_indexes);
        }
      }
    }
  }
  scanFile() {
    this.setupScan();
    this.scanDelimited(this.data.NOTE_REGEXP, Note, this.notes_to_add, this.id_indexes);
    this.scanDelimited(this.data.INLINE_REGEXP, InlineNote, this.inline_notes_to_add, this.inline_id_indexes);
    for (let note_type in this.custom_regexps) {
      const regexp_str = this.custom_regexps[note_type];
      if (regexp_str) {
        try {
          this.search(note_type, regexp_str);
        } catch (error) {
          this.reportParseError(0, `Invalid pattern for ${note_type}: ${error}`);
        }
      }
    }
    this.all_notes_to_add = this.notes_to_add
      .concat(this.inline_notes_to_add)
      .concat(this.regex_notes_to_add);
    this.scanDeletions();
  }
  rebaseFrontmatter(content, cache) {
    const start = frontmatterLength(this.original_file);
    const next = frontmatterLength(content);
    if (this.original_file.slice(start) !== content.slice(next)) return null;

    // A custom pattern can match YAML. Verify both the rendered targets and
    // their positions relative to the body before accepting a metadata edit.
    const data = { ...this.data, _syncState: { parseError(message) { throw new Error(message); } } };
    const latest = new AllFile(content, this.path, this.url, data, cache);
    latest.scanFile();
    const targets = (file, offset) => JSON.stringify([
      file.target_deck, file.global_tags, file.all_notes_to_add, file.notes_to_delete,
      file.notes_to_edit.map(({ identifier, note, offset: pos }) => [identifier, note, pos - offset]),
      ...[file.id_indexes, file.inline_id_indexes, file.regex_id_indexes]
        .map((positions) => positions.map((pos) => pos - offset)),
    ]);
    if (targets(this, start) !== targets(latest, next)) return null;
    if ([...latest.id_indexes, ...latest.inline_id_indexes, ...latest.regex_id_indexes]
      .some((pos) => pos < next) || content.slice(0, next).match(this.data.EMPTY_REGEXP)) return null;
    latest.note_ids = this.note_ids;
    return latest;
  }
  writeIDs() {
    const inserts = [];
    let index = 0;
    for (const positions of [this.id_indexes, this.inline_id_indexes, this.regex_id_indexes]) {
      for (const position of positions) {
        const id = this.note_ids[index++];
        if (!id) continue;
        const marker = id_to_str(id, this.data.comment);
        let text;
        if (positions === this.inline_id_indexes) {
          const space = /\s/.test(this.file[position - 1]) ? "" : " ";
          text = space + marker + " ";
        } else if (positions === this.regex_id_indexes) {
          const before = this.file[position - 1] === "\n" ? "" : this.newline;
          const after = /[\r\n]/.test(this.file[position] ?? "") ? "" : this.newline;
          text = before + marker + after;
        } else {
          text = marker + this.newline;
        }
        inserts.push([position, text]);
      }
    }
    this.file = string_insert(this.file, inserts);
  }
}
