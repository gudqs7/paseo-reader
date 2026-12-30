import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync, rmSync, utimesSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { build } from "esbuild";

const require = createRequire(import.meta.url);

// Match the Expo native file interface with real disk I/O in a temporary
// app container. A fresh bundle cannot depend on any previous in-memory map.
function documents(folder) {
  const path = uri => {
    const value = resolve(fileURLToPath(uri));
    assert.ok(value === folder || value.startsWith(folder + sep));
    return value;
  };
  return {
    documentDirectory: pathToFileURL(folder).href + "/",
    FileSystemDirectory: class {
      constructor(uri) { this.path = path(uri); }
      get exists() { return existsSync(this.path); }
      create(options) { mkdirSync(this.path, { recursive: options.intermediates }); }
      info() { return { files: readdirSync(this.path) }; }
      rename(name) {
        assert.match(name, /^[0-9a-f]{24}$/);
        const target = join(dirname(this.path), name);
        renameSync(this.path, target);
        this.path = target;
      }
      delete() {
        assert.ok(this.path.startsWith(folder + sep));
        rmSync(this.path, { recursive: true });
      }
    },
    FileSystemFile: class {
      constructor(uri) { this.path = path(uri); }
      get exists() { return existsSync(this.path); }
      write(value) { writeFileSync(this.path, value, "utf8"); }
      textSync() { return readFileSync(this.path, "utf8"); }
      async text() { return this.textSync(); }
    },
  };
}

test("native documents retain TXT, preferences and unsynced position after a cold start", async t => {
  const sandbox = await mkdtemp(join(tmpdir(), "reader-device-"));
  const bundle = join(sandbox, "client.cjs");
  const original = globalThis.expo;
  t.after(async () => {
    globalThis.expo = original;
    delete require.cache[bundle];
    await rm(sandbox, { recursive: true, force: true });
  });
  await build({
    stdin: { contents: 'export * from "./client/cache"; export * from "./client/progress";', resolveDir: process.cwd() },
    bundle: true, format: "cjs", platform: "node", outfile: bundle,
    plugins: [{ name: "native", setup(b) {
      b.onResolve({ filter: /^react-native$/ }, () => ({ path: "ios", namespace: "rn" }));
      b.onLoad({ filter: /.*/, namespace: "rn" }, () => ({ contents:
        'export const Platform={OS:"ios"}, AppState={addEventListener: () => ({remove(){}})};' }));
    } }],
  });
  let folder = join(sandbox, "first");
  mkdirSync(folder);
  const load = () => {
    globalThis.expo = { modules: { FileSystem: documents(folder) } };
    delete require.cache[bundle];
    return require(bundle);
  };
  const a = load();
  assert.equal(a.persistent, true);
  const host = "host:/../远端";
  const book = {
    id: "ab".repeat(12), title: "缓存", author: "", filename: "缓存.txt", format: "TXT", encoding: "UTF-8",
    addedAt: 1, lastReadAt: 0, position: { page: 0, offset: 0 }, pageCount: 69, chapterCount: 1,
  };
  const text = "星河🌿".repeat(530);
  const fetch = async ({ start }) => ({
    chapters: start ? undefined : [{ title: "第一章", page: 0 }],
    pages: Array.from({ length: Math.min(32, book.pageCount - start) }, (_, i) => ({
      title: "第一章", text: String(start + i) + text,
    })),
  });
  await assert.rejects(a.cacheTxt(host, book, async input => {
    if (input.start > 0) throw new Error("offline");
    return fetch(input);
  }, () => {}), /offline/);
  assert.deepEqual(await a.cachedBooks(host), []);
  assert.ok(!readdirSync(folder, { recursive: true }).some(path => path.includes("partial-")));
  await a.cacheTxt(host, book, fetch, () => {});
  await a.cacheTxt("other", book, fetch, () => {});
  a.rememberPreferences(host, { mode: "page", theme: "mist" });
  const pending = a.createProgressQueue(host, async () => { throw new Error("offline"); });
  t.after(() => pending.stop());
  const position = { page: 68, offset: 0.37, charOffset: 792 };
  pending.turn(book, { page: 55, offset: 0 });
  pending.turn(book, position);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.volatile, false);
  pending.stop();

  // Simulate old content and a changed iOS container URI after an app update.
  for (const item of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (item.isFile()) utimesSync(join(item.parentPath, item.name), 1, 1);
  }
  const moved = join(sandbox, "new-container");
  renameSync(folder, moved);
  folder = moved;
  const b = load();
  assert.deepEqual(await b.cachedBooks(host), [book]);
  assert.deepEqual(await b.cachedBooks("unrelated"), []);
  assert.equal((await b.cachedPage(host, book.id, 68)).text, "68" + text);
  assert.equal(b.localPreferences(host).theme, "mist");
  const sent = [];
  const resumed = b.createProgressQueue(host, async request => {
    sent.push(request);
    return { ok: true, book: { ...book, lastReadAt: 2, position: request.position } };
  });
  t.after(() => resumed.stop());
  assert.deepEqual(resumed.current(book).position, position);
  resumed.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].position, position);
  resumed.stop();
  const c = load();
  const synced = c.createProgressQueue(host, () => assert.fail("unexpected duplicate sync"));
  assert.equal(synced.entry(book.id).pending, undefined);
  assert.deepEqual(synced.current(book).position, position);
  await c.removeCached(host, book.id);
  assert.deepEqual(await load().cachedBooks(host), []);
  assert.equal((await load().cachedPage("other", book.id, 34)).text, "34" + text);
  await assert.rejects(c.removeCached(host, "../other"));
});

test("legacy cached chapters gain volume groups without changing page positions", async t => {
  const sandbox = await mkdtemp(join(tmpdir(), "reader-volume-"));
  const bundle = join(sandbox, "legacy.cjs");
  const original = globalThis.expo;
  t.after(async () => {
    globalThis.expo = original;
    delete require.cache[bundle];
    await rm(sandbox, { recursive: true, force: true });
  });
  await build({
    stdin: { contents: 'export * from "./client/cache"; export * from "./shared/library";', resolveDir: process.cwd() },
    bundle: true, format: "cjs", platform: "node", outfile: bundle,
    plugins: [{ name: "native", setup(b) {
      b.onResolve({ filter: /^react-native$/ }, () => ({ path: "ios", namespace: "rn" }));
      b.onLoad({ filter: /.*/, namespace: "rn" }, () => ({ contents:
        'export const Platform={OS:"ios"}, AppState={addEventListener:()=>({remove(){}})};' }));
    } }],
  });
  globalThis.expo = undefined;
  const api = require(bundle);
  const host = "legacy-host";
  const book = {
    id: "cd".repeat(12), title: "旧缓存", author: "", filename: "旧缓存.txt", format: "TXT", encoding: "UTF-8",
    addedAt: 1, lastReadAt: 0, position: { page: 0, offset: 0 }, pageCount: 3, chapterCount: 3,
  };
  const titles = ["第二十四篇 陨落的最强者", "第1章 地图", "第2章 舟"];
  const chapters = titles.map((title, page) => ({ title, page }));
  const pages = titles.map((title, page) => ({ title, text: page ? title.slice(0, 4) + "正文" : title }));
  await api.cacheTxt(host, book, async () => ({ chapters, pages }), () => {});
  const volumePage = await api.cachedPage(host, book.id, 0);
  assert.equal(volumePage.chapterStart, false);
  assert.equal(volumePage.volume, "第二十四篇 陨落的最强者");
  assert.equal(volumePage.chapters[0].isVolume, true);
  assert.equal(volumePage.chapters[1].volume, "第二十四篇 陨落的最强者");
  assert.equal(volumePage.chapters[2].volume, "第二十四篇 陨落的最强者");
  const chapterPage = await api.cachedPage(host, book.id, 1);
  assert.equal(chapterPage.chapterStart, true);
  assert.equal(chapterPage.volume, "第二十四篇 陨落的最强者");
  assert.equal(chapterPage.chapters[1].isVolume, undefined);
  const serverStyle = api.normalizeChapterVolumes(
    [{ title: "第1章 大章", page: 0 }, { title: "第2章 正文", page: 1 }],
    chapter => chapter.page === 0,
  );
  assert.equal(serverStyle[0].isVolume, true);
  assert.equal(serverStyle[0].volume, "第1章 大章");
  assert.equal(serverStyle[1].volume, "第1章 大章");
  assert.equal(serverStyle[1].isVolume, undefined);
});
