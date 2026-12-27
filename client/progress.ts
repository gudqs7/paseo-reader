import { z } from "zod";
import { bookSchema, preferencesSchema, type Book, type Position, type Preferences, type Progress } from "../shared/library";

const entrySchema = z.object({
  book: bookSchema,
  pending: z.string().optional(),
  conflict: bookSchema.optional(),
  time: z.number(),
});
type Entry = z.infer<typeof entrySchema>;
type Send = (input: Progress) => Promise<{ ok: boolean; book: Book }>;
const storageKey = (host: string) => "novel-reader:v1:" + JSON.stringify(host);

export function localPreferences(host: string) {
  try { return preferencesSchema.parse(JSON.parse(localStorage.getItem(storageKey(host) + ":prefs") ?? "{}")); }
  catch { return preferencesSchema.parse({}); }
}
export function rememberPreferences(host: string, prefs: Preferences) {
  try { localStorage.setItem(storageKey(host) + ":prefs", JSON.stringify(prefs)); } catch { /* Session only. */ }
}

// One sender per book across panels. Keep the newest turn even when an earlier
// request finishes later, and retry independently of the reader's lifetime.
export class ProgressQueue {
  private entries = new Map<string, Entry>();
  private sending = new Set<string>();
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private revision = 0;
  volatile = false;
  constructor(private host: string, private send: Send) {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey(host)) ?? "[]");
      for (const entry of entrySchema.array().parse(saved)) this.entries.set(entry.book.id, entry);
    } catch { this.volatile = true; }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = () => this.revision;
  entry(id: string) { return this.entries.get(id); }

  current(book: Book): Book {
    const entry = this.entry(book.id);
    if (!entry) return book;
    if (entry.pending) return entry.book;
    return entry.book.lastReadAt > book.lastReadAt ? entry.book : book;
  }

  readTime(book: Book) {
    const entry = this.entry(book.id);
    return entry?.pending ? entry.time : book.lastReadAt;
  }

  start() {
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.flush);
      window.addEventListener("focus", this.flush);
    }
    this.flush();
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.flush);
      window.removeEventListener("focus", this.flush);
    }
  }

  private update(entry: Entry) {
    if (this.stopped) return;
    this.entries.set(entry.book.id, entry);
    try {
      localStorage.setItem(storageKey(this.host), JSON.stringify([...this.entries.values()]));
      this.volatile = false;
    } catch { this.volatile = true; }
    this.revision++;
    this.listeners.forEach(listener => listener());
  }

  turn(book: Book, position: Position) {
    const old = this.entry(book.id);
    // A pending item's display time comes from the device. Only compare
    // timestamps issued by the server, even if the device clock is ahead.
    const base = this.current(book);
    const time = Date.now();
    this.update({
      book: { ...base, position }, time, conflict: old?.conflict,
      pending: old?.pending ?? time.toString(36) + "-" + Math.random().toString(36).slice(2),
    });
    this.flush();
  }

  resolve(id: string, keepLocal: boolean) {
    const entry = this.entry(id);
    if (!entry?.conflict) return;
    const book = entry.conflict;
    this.update({ book, time: book.lastReadAt });
    if (keepLocal) this.turn(book, entry.book.position);
  }

  flush = () => {
    if (this.stopped) return;
    let pending = false;
    for (const [id, entry] of this.entries) {
      if (!entry.pending || entry.conflict) continue;
      pending = true;
      if (!this.sending.has(id)) void this.sync(id, entry);
    }
    if (pending && !this.timer) this.timer = setInterval(this.flush, 10000);
    if (!pending) { clearInterval(this.timer); this.timer = undefined; }
  };

  private async sync(id: string, entry: Entry) {
    this.sending.add(id);
    try {
      const { ok, book } = await this.send({
        id, position: entry.book.position, base: entry.book.lastReadAt, syncId: entry.pending,
      });
      const latest = this.entries.get(id)!;
      if (!ok) this.update({ ...latest, conflict: book });
      else if (latest === entry) this.update({ book, time: book.lastReadAt });
      else this.update({ ...latest, book: { ...book, position: latest.book.position } });
    } catch {
      // Leave the durable entry queued even if the transport is still down.
      return;
    } finally { this.sending.delete(id); }
    this.flush();
  }
}
