import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Script } from "node:vm";
import { tokenizer } from "acorn";
import { format } from "prettier";

const release = "https://github.com/ObsidianToAnki/Obsidian_to_Anki/releases/download/3.6.0/main.js";
const cache = ".cache/upstream-3.6.0.js";
const digest = (text) => createHash("sha256").update(text).digest("hex");
const read = (file) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");

function upstream() {
  const path = process.argv[2] || cache;
  const download = path === cache && !existsSync(path);
  const source = download
    ? execFileSync("curl", ["-fsSL", "--retry", "2", "--max-time", "90", release], {
        encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
      }).replace(/\r\n/g, "\n")
    : read(path);
  if (digest(source) !== "626f007f12fe51d1ea65e3aecd0e97ea1e5a58e36f5dd03867b1c61a34b7e9b4") {
    throw new Error("Expected the unmodified Obsidian_to_Anki 3.6.0 release main.js");
  }
  if (download) {
    mkdirSync(".cache", { recursive: true });
    writeFileSync(cache, source);
  }
  return source;
}

// Match the installed bundle's spelling of redundant escapes inside string
// literals. Regular expressions, comments and template literals stay intact.
function normalizeStrings(code) {
  let output = "";
  let offset = 0;
  for (const token of tokenizer(code, { ecmaVersion: 2024 })) {
    if (token.type.label !== "string") continue;
    output += code.slice(offset, token.start);
    output += code.slice(token.start, token.end).replace(
      /\\([^\r\n\u2028\u2029\\'"bfnrtv0-9xu])|\\./g,
      (match, character) => character ?? match,
    );
    offset = token.end;
  }
  return output + code.slice(offset);
}

const source = upstream();
async function section(start, end) {
  const block = source.slice(source.indexOf("\n" + start) + 1, source.indexOf("\n" + end));
  return format(block, { parser: "babel", endOfLine: "lf" });
}

const markdownLibs = normalizeStrings(
  await section("var commonjsGlobal =", "const ANKI_MATH_REGEXP ="),
) + "\n\n\n";
const globLibs = await section("var balancedMatch = balanced;", "function difference(setA, setB)") + "\n";
if (digest(markdownLibs) !== "225e2fef6ed8a81d7bd5868fbc9b6348f4782a854c35cbf4ba58d798cf0ae014" ||
    digest(globLibs) !== "3a308d3fcb76b361f1537ae068172e1ddc507f7992e107c56acf7489d5b97a4e") {
  throw new Error("Unexpected dependency output. Install the locked versions with npm ci.");
}

const bundle = read("src/notes.js") + markdownLibs + read("src/markdown.js") + "\n" +
  globLibs + read("src/sync.js");
new Script(bundle, { filename: "main.js" });
writeFileSync("main.js", bundle);
console.log("main.js SHA-256", digest(bundle));
