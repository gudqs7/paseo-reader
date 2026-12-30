import { Platform } from "react-native";
import { bookId, bookSchema, type Book, type TxtChunk } from "../shared/library";
import { browserStorage } from "./web";

interface Directory {
  exists: boolean;
  create(options: { intermediates: boolean; idempotent: boolean }): void;
  info(): { files?: string[] };
  rename(name: string): void;
  delete(): void;
}
interface DataFile {
  exists: boolean;
  write(value: string): void;
  text(): Promise<string>;
  textSync(): string;
}
interface DeviceFiles {
  documentDirectory: string;
  FileSystemDirectory: new (uri: string) => Directory;
  FileSystemFile: new (uri: string) => DataFile;
}

// Paseo supplies Expo on native clients. Never use the OS-purgeable cache
// directory or persist an absolute iOS container path across launches.
function getFiles() {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return;
  try {
    const runtime = globalThis as typeof globalThis & { expo?: { modules?: { FileSystem?: DeviceFiles } } };
    const fs = runtime.expo?.modules?.FileSystem;
    if (!fs?.documentDirectory?.startsWith("file://")) return;
    const directory = new fs.FileSystemDirectory(fs.documentDirectory);
    const file = new fs.FileSystemFile(fs.documentDirectory.replace(/\/+$/, "") + "/novel-reader-v1/probe");
    if ([directory.create, directory.info, directory.rename, directory.delete, file.write, file.text, file.textSync]
      .every(method => typeof method === "function")) return fs;
  } catch { /* Older clients can still use the in-memory reader. */ }
}

const files = getFiles();
export const hasDeviceFiles = !!files;
type Metadata = { book: Book; chapters: NonNullable<TxtChunk["chapters"]>; version?: 2 };
const index = new Map<string, Metadata>();

function root(fs: DeviceFiles, host: string) {
  // No host label, filename or arbitrary path becomes a filesystem component.
  const encoded = Array.from(host, char => char.codePointAt(0)!.toString(16)).join("-");
  const segments = encoded.match(/.{1,120}/g) ?? ["empty"];
  return fs.documentDirectory.replace(/\/+$/, "") + "/novel-reader-v1/h-" + segments.join("/h-");
}

function ensure(fs: DeviceFiles, uri: string) {
  const directory = new fs.FileSystemDirectory(uri);
  if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
  return directory;
}

async function metadata(fs: DeviceFiles, uri: string): Promise<Metadata> {
  const known = index.get(uri);
  if (known) return known;
  const data = JSON.parse(await new fs.FileSystemFile(uri + "/index.json").text());
  const book = bookSchema.parse(data.book);
  if (!uri.endsWith("/" + book.id) || !Array.isArray(data.chapters)) throw new Error("本机目录不完整，请重新缓存。");
  const result = { book, chapters: data.chapters, ...(data.version === 2 ? { version: 2 as const } : {}) };
  index.set(uri, result);
  return result;
}

export function deviceCache(host: string) {
  const fs = files;
  if (!fs) return;
  const base = root(fs, host) + "/books";
  return {
    async list() {
      const dir = new fs.FileSystemDirectory(base);
      if (!dir.exists) return [];
      const names = dir.info().files ?? [];
      const books: Book[] = [];
      for (const name of names) {
        if (!bookId.safeParse(name).success) continue;
        books.push((await metadata(fs, base + "/" + name)).book);
      }
      return books;
    },
    begin(id: string) {
      const name = bookId.parse(id);
      const uri = base + "/partial-" + name + "-" + Date.now() + "-" + Math.random().toString(36).slice(2);
      const staging = ensure(fs, uri);
      return {
        write(part: number, pages: TxtChunk["pages"]) {
          new fs.FileSystemFile(uri + "/" + part + ".json").write(JSON.stringify(pages));
        },
        publish(meta: Metadata) {
          new fs.FileSystemFile(uri + "/index.json").write(JSON.stringify(meta));
          // Only a completed download has a directory named after the book.
          staging.rename(name);
          index.set(base + "/" + name, meta);
        },
        abort() {
          const partial = new fs.FileSystemDirectory(uri);
          if (partial.exists) partial.delete();
        },
      };
    },
    async read(id: string, part: number) {
      const uri = base + "/" + bookId.parse(id);
      const meta = await metadata(fs, uri);
      const pages: TxtChunk["pages"] = JSON.parse(await new fs.FileSystemFile(uri + "/" + part + ".json").text());
      return { meta, pages };
    },
    remove(id: string) {
      const uri = base + "/" + bookId.parse(id);
      const directory = new fs.FileSystemDirectory(uri);
      if (directory.exists) directory.delete();
      index.delete(uri);
    },
  };
}

type RecordType = "preferences" | "progress";
type Snapshot = { revision: number; value: string };

// Keep the last intact record if the app closes halfway through a write.
function snapshot(fs: DeviceFiles, path: string): Snapshot {
  let latest = { revision: 0, value: "" };
  for (const slot of [0, 1]) {
    const file = new fs.FileSystemFile(path + slot + ".json");
    if (!file.exists) continue;
    try {
      const row = JSON.parse(file.textSync());
      if (Number.isSafeInteger(row.revision) && row.revision > latest.revision && typeof row.value === "string")
        latest = row;
    } catch { /* The other slot can still be read. */ }
  }
  return latest;
}

export function localRecord(host: string, kind: RecordType) {
  const fs = files;
  if (!fs) {
    const storage = browserStorage();
    if (!storage) return;
    const key = "novel-reader:v1:" + JSON.stringify(host) + (kind === "preferences" ? ":prefs" : "");
    return { read: () => storage.getItem(key), write: (value: string) => storage.setItem(key, value) };
  }
  const base = root(fs, host);
  const path = base + "/" + kind + "-";
  let revision: number | undefined;
  return {
    read() {
      const row = snapshot(fs, path);
      revision = row.revision;
      return row.value || null;
    },
    write(value: string) {
      ensure(fs, base);
      const next = (revision ?? snapshot(fs, path).revision) + 1;
      new fs.FileSystemFile(path + next % 2 + ".json").write(JSON.stringify({ revision: next, value }));
      revision = next;
    },
  };
}
