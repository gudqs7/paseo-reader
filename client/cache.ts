import { CHUNK_PAGES, normalizeChapterVolumes, type Book, type TxtChunk } from "../shared/library";
import { Platform } from "react-native";
import { deviceCache, hasDeviceFiles } from "./device";
import { requestPersistentStorage } from "./web";

type Chapter = NonNullable<TxtChunk["chapters"]>[number];
type Cached = { book: Book; chapters: Chapter[]; version?: 2 };
type Download = (args: { id: string; start: number }) => Promise<TxtChunk>;

// Use memory only when neither a native document store nor IndexedDB
// is available. Completed downloads do not expire.
const memory = new Map<string, { meta: Cached; chunks: TxtChunk["pages"][] }>();
export const persistent = hasDeviceFiles || (Platform.OS === "web" && typeof indexedDB !== "undefined");
let connection: Promise<IDBDatabase> | undefined;

function database() {
  if (!connection) {
    connection = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("novel-reader-v1", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("books");
        request.result.createObjectStore("chunks");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { connection = undefined; throw error; });
  }
  return connection;
}

async function read<T>(store: string, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await database();
  return new Promise<T>((resolve, reject) => {
    const request = action(db.transaction(store).objectStore(store));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function edit(db: IDBDatabase, action: (books: IDBObjectStore, chunks: IDBObjectStore) => void) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["books", "chunks"], "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("无法写入离线缓存，请检查剩余空间。"));
    try { action(tx.objectStore("books"), tx.objectStore("chunks")); }
    catch (error) { tx.abort(); reject(error); }
  });
}

export async function cachedBooks(host: string): Promise<Book[]> {
  const device = deviceCache(host);
  if (device) return device.list();
  if (!persistent) {
    return [...memory].filter(([key]) => key.startsWith(JSON.stringify(host) + "/")).map(([, value]) => value.meta.book);
  }
  const rows: Cached[] = await read("books", store => store.getAll(IDBKeyRange.bound([host], [host, []])));
  return rows.map(row => row.book);
}

const keyOf = (host: string, id: string) => JSON.stringify(host) + "/" + id;

export async function cacheTxt(host: string, book: Book, fetch: Download, progress: (percent: number) => void) {
  if (book.format !== "TXT") throw new Error("目前仅支持缓存 TXT。");
  if (persistent && !hasDeviceFiles) requestPersistentStorage();
  const download = deviceCache(host)?.begin(book.id);
  const chunks: TxtChunk["pages"][] = [];
  let chapters: Chapter[] | undefined;
  try {
    for (let start = 0; start < book.pageCount; start += CHUNK_PAGES) {
      const part = await fetch({ id: book.id, start });
      if (!start) chapters = part.chapters;
      if (part.pages.length !== Math.min(CHUNK_PAGES, book.pageCount - start)) throw new Error("下载不完整，请重试。");
      if (download) download.write(start / CHUNK_PAGES, part.pages);
      else chunks.push(part.pages);
      progress(Math.floor((start + part.pages.length) / book.pageCount * 100));
    }
    if (!chapters?.length) throw new Error("缺少章节目录，请重试。");
    // Cached files written before volume support retain flat chapters; the
    // reader derives a conservative fallback for those older records.
    const meta: Cached = { book, chapters, version: 2 };
    if (download) download.publish(meta);
    else if (!persistent) memory.set(keyOf(host, book.id), { meta, chunks });
    else await edit(await database(), (books, pages) => {
      books.put(meta, [host, book.id]);
      chunks.forEach((part, index) => pages.put(part, [host, book.id, index]));
    });
  } catch (error) {
    try { download?.abort(); } catch { /* Preserve the original download error. */ }
    throw error;
  }
}

export async function removeCached(host: string, id: string) {
  const device = deviceCache(host);
  if (device) return device.remove(id);
  if (!persistent) memory.delete(keyOf(host, id));
  else await edit(await database(), (books, pages) => {
    books.delete([host, id]);
    pages.delete(IDBKeyRange.bound([host, id], [host, id, []]));
  });
}

export async function cachedPage(host: string, id: string, page: number) {
  const index = Math.floor(page / CHUNK_PAGES);
  const device = deviceCache(host);
  if (device) {
    const { meta, pages } = await device.read(id, index);
    const part = pages?.[page % CHUNK_PAGES];
    if (!part) throw new Error("离线缓存不可用，请连接主机后重新缓存。");
    const chunkStart = index * CHUNK_PAGES;
    const chapters = normalizeChapterVolumes(meta.chapters, chapter => {
      const offset = chapter.page - chunkStart;
      const pageText = offset >= 0 && offset < (pages?.length ?? 0) ? pages?.[offset]?.text : undefined;
      return pageText === undefined ? undefined : pageText === chapter.title;
    });
    const chapter = chapters.find(item => item.page === page);
    return { ...meta, page, ...part, ...(chapter?.volume ? { volume: chapter.volume } : {}),
      chapterStart: !!chapter && !chapter.isVolume, chapters };
  }
  const session = memory.get(keyOf(host, id));
  const [meta, pages]: [Cached | undefined, TxtChunk["pages"] | undefined] = persistent
    ? await Promise.all([
      read("books", store => store.get([host, id])),
      read("chunks", store => store.get([host, id, index])),
    ]) : [session?.meta, session?.chunks[index]];
  const part = pages?.[page % CHUNK_PAGES];
  if (!meta || !part) throw new Error("离线缓存不可用，请连接主机后重新缓存。");
  const chunkStart = index * CHUNK_PAGES;
  const chapters = normalizeChapterVolumes(meta.chapters, chapter => {
    const offset = chapter.page - chunkStart;
    const pageText = offset >= 0 && offset < (pages?.length ?? 0) ? pages?.[offset]?.text : undefined;
    return pageText === undefined ? undefined : pageText === chapter.title;
  });
  const chapter = chapters.find(item => item.page === page);
  const chapterStart = !!chapter && !chapter.isVolume;
  return { ...meta, page, ...part, ...(chapter?.volume ? { volume: chapter.volume } : {}),
    chapterStart, chapters };
}
