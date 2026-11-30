import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const assets = join(root, "apps/server/assets");
const bin = join(root, "apps/desktop/bin");
const csvPath = join(assets, ".ecdict-source.csv");
const databasePath = join(assets, "ecdict.sqlite");
const commit = "39cfb9672c0906b63569e0453c2e6abfb9ab182a";
const checksum =
  "d1ecbdf9ee2b920afb6f430ca6b6bb9f559588cf0dff86e04bd255f9390843cc";
const version = 4;
// Match the runtime's lookup scope: keeping longer phrases would displace
// tens of thousands of entries the reader can actually look up.
const headword = /^[a-z][a-z0-9'’.-]*(?: [a-z][a-z0-9'’.-]*)?$/i;
const key = (word) => word.toLowerCase().replaceAll("’", "'");

// CSV fields can contain commas, doubled quotes and literal newlines.
function* csvRows(text) {
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))([,\r\n]|$)/y;
  let row = [];
  while (field.lastIndex < text.length) {
    const match = field.exec(text);
    if (!match) throw new Error("Invalid ECDICT CSV");
    row.push(
      match[1] === undefined ? match[2] : match[1].replaceAll('""', '"'),
    );
    if (match[3] === ",") continue;
    if (match[3] === "\r" && text[field.lastIndex] === "\n") field.lastIndex++;
    yield row;
    row = [];
  }
}

function count(path, expectedVersion) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (
      expectedVersion !== undefined &&
      db.prepare("PRAGMA user_version").get().user_version !== expectedVersion
    )
      throw new Error("ECDICT database version changed");
    db.prepare(
      "SELECT word, display, phonetic, translation FROM entries LIMIT 0",
    ).all();
    db.prepare("SELECT form, lemma FROM lemmas LIMIT 0").all();
    const entries =
      expectedVersion === undefined
        ? db.prepare("SELECT count(*) AS n FROM entries").get().n
        : db
            .prepare("SELECT value AS n FROM metadata WHERE key = 'entries'")
            .get()?.n;
    if (!entries) throw new Error("ECDICT database is empty");
    return entries;
  } finally {
    db.close();
  }
}

async function readSource() {
  const digest = (data) => createHash("sha256").update(data).digest("hex");
  let data = await readFile(csvPath).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!data || digest(data) !== checksum) {
    const url = `https://raw.githubusercontent.com/skywind3000/ECDICT/${commit}/ecdict.csv`;
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok)
      throw new Error(`ECDICT download failed (HTTP ${response.status})`);
    data = Buffer.from(await response.arrayBuffer());
    if (digest(data) !== checksum)
      throw new Error("ECDICT CSV SHA-256 mismatch");
    await writeFile(csvPath, data);
  }
  return data.toString("utf8");
}

function build(path, csv) {
  const candidates = [];
  const rows = csvRows(csv);
  const header = rows.next().value;
  if (
    header?.join(",") !==
    "word,phonetic,definition,translation,pos,collins,oxford,tag,bnc,frq,exchange,detail,audio"
  )
    throw new Error("Unexpected ECDICT CSV columns");
  for (const row of rows) {
    const [
      display,
      phonetic,
      ,
      translation,
      ,
      collins,
      oxford,
      tag,
      bnc,
      frq,
      exchange,
    ] = row;
    if (row.length !== header.length) throw new Error("Invalid ECDICT CSV row");
    if (
      display.length > 48 ||
      !headword.test(display) ||
      !/\p{Script=Han}/u.test(translation)
    )
      continue;
    // Keep ranked headwords and marked technical terms ahead of uncategorized
    // glosses so two-word phrases such as "inner product" survive the cap.
    const technical = /(?:^|\\n|\n)\[(?!网络\])\p{Script=Han}{1,5}\]/u.test(
      translation,
    );
    const quality =
      (collins > 0 || oxford === "1" || tag !== "" ? 16 : 0) +
      (bnc > 0 || frq > 0 ? 8 : 0) +
      (technical ? 8 : 0) +
      (translation.startsWith("[网络]") ? 0 : 4) +
      (display.includes(" ") ? 0 : 2) +
      (phonetic ? 1 : 0);
    candidates.push({
      word: key(display),
      display,
      phonetic,
      translation,
      exchange,
      quality,
    });
  }
  // The source is already sorted. Keep ordering stable for equal quality.
  candidates.sort((a, b) => b.quality - a.quality);
  const entries = new Map();
  for (const entry of candidates) {
    if (!entries.has(entry.word)) entries.set(entry.word, entry);
    if (entries.size === 430_000) break;
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA journal_mode=DELETE;
      PRAGMA user_version=${version};
      CREATE TABLE entries (
        word TEXT PRIMARY KEY, display TEXT NOT NULL, phonetic TEXT NOT NULL,
        translation TEXT NOT NULL, exchange TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE lemmas (form TEXT PRIMARY KEY, lemma TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
      BEGIN;
    `);
    const insert = db.prepare("INSERT INTO entries VALUES (?, ?, ?, ?, ?)");
    db.prepare("INSERT INTO metadata VALUES ('entries', ?)").run(entries.size);
    const addLemma = db.prepare("INSERT OR IGNORE INTO lemmas VALUES (?, ?)");
    const setLemma = db.prepare("INSERT OR REPLACE INTO lemmas VALUES (?, ?)");
    for (const {
      word,
      display,
      phonetic,
      translation,
      exchange,
    } of entries.values()) {
      insert.run(word, display, phonetic, translation, exchange);
    }
    for (const { word, exchange } of entries.values()) {
      for (const relation of exchange.split("/")) {
        const [kind, value] = relation.split(":");
        if (!value) continue;
        // ECDICT's 0 denotes the base form; the other codes denote inflections.
        const base = key(value);
        if (kind === "0") {
          if (base !== word && entries.has(base)) setLemma.run(word, base);
        } else if (
          /^[pdi3rst]$/.test(kind) &&
          headword.test(base) &&
          base !== word
        ) {
          addLemma.run(base, word);
        }
      }
    }
    db.exec("COMMIT; VACUUM;");
    return entries.size;
  } finally {
    db.close();
  }
}

async function publish(source, destination) {
  if (resolve(source) === resolve(destination)) return;
  const temporary = destination + "." + randomUUID();
  try {
    await copyFile(source, temporary);
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function prepareDictionary() {
  await mkdir(bin, { recursive: true });
  const override = process.env.NEOREAD_BUILD_ECDICT_DB;
  let entries;
  if (override) {
    entries = count(override);
  } else {
    try {
      entries = count(databasePath, version);
    } catch {
      const temporary = join(assets, ".ecdict-" + randomUUID() + ".sqlite");
      try {
        entries = build(temporary, await readSource());
        await rename(temporary, databasePath);
      } finally {
        await rm(temporary, { force: true });
      }
    }
  }
  await publish(override || databasePath, join(bin, "ecdict.sqlite"));
  await copyFile(
    join(assets, "ecdict-LICENSE.txt"),
    join(bin, "ecdict-LICENSE.txt"),
  );
  console.log(`ECDICT ready: ${entries.toLocaleString("en-US")} entries`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await prepareDictionary();
}
