import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Animated, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { MAX_FULLSCREEN_BOTTOM_LINES, readPage, savePreferences, type Book, type Position, type Preferences } from "../shared/library";
import { cachedPage } from "./cache";
import { rememberPreferences, type ProgressQueue } from "./progress";
import { Button, ErrorMessage, percent, type Colors } from "./ui";
import { ChapterDirectory } from "./directory";
import { bindPageTurns, bindReadingSurface, enterBrowserFullscreen } from "./web";
import { FullscreenProgress, FullscreenReader } from "./fullscreen";
import { useReadingGestures } from "./gestures";
import { PagePreview, usePageSlide, type Direction, type Neighbor } from "./slide";
import { atCharacter, lineAt, MeasuredText, PageColumns, readingWidth, type Lines } from "./lines";
import { useReadingScreen } from "./awake";

const themes = {
  light: { surface0: "#fffefa", surface1: "#f6f4ed", surface2: "#e7edf5", border: "#dad9d2",
    foreground: "#242526", foregroundMuted: "#5f6367", accent: "#235a95", accentForeground: "#fff", statusDanger: "#ac2830" },
  dark: { surface0: "#17191e", surface1: "#22252c", surface2: "#313641", border: "#393f4a",
    foreground: "#dedfe2", foregroundMuted: "#abb3c1", accent: "#a5c8ff", accentForeground: "#122344", statusDanger: "#ff9b99" },
  eye: { surface0: "#dcebd7", surface1: "#d1e4cc", surface2: "#bcd8b7", border: "#adc6a6",
    foreground: "#263b2d", foregroundMuted: "#46604b", accent: "#285e40", accentForeground: "#f2f9f1", statusDanger: "#972527" },
  sand: { surface0: "#f3e7cb", surface1: "#ebdbb9", surface2: "#e3cda2", border: "#c9b68f",
    foreground: "#423524", foregroundMuted: "#6c5639", accent: "#79502a", accentForeground: "#fff8e9", statusDanger: "#952727" },
  mist: { surface0: "#dce9ec", surface1: "#cfdee3", surface2: "#bad2da", border: "#a3bec7",
    foreground: "#263942", foregroundMuted: "#415e6b", accent: "#27596a", accentForeground: "#f2fbff", statusDanger: "#992f34" },
};

type Target = Position & { save?: boolean; tentative?: boolean };
type Block = { text: string; title: string; volume?: string; chapterStart: boolean;
  chapters: { title: string; page: number; volume?: string; isVolume?: boolean }[] };

function bodyText(format: Book["format"], block: Block) {
  return format === "EPUB" && block.text.startsWith(block.title + "\n")
    ? block.text.slice(block.title.length).trimStart() || block.text : block.text;
}

function chapterAt(block: Block, page: number) {
  let found: Block["chapters"][number] | undefined;
  for (const chapter of block.chapters) if (chapter.page <= page) found = chapter;
  return found;
}

function pageTitle(_book: Book, block: Block, page: number, target: Position) {
  const chapter = chapterAt(block, page);
  if (chapter?.isVolume) return "";
  return chapter?.page === page && target.offset === 0 && target.charOffset === undefined ? chapter.title : block.title;
}

function pageVolume(_book: Book, block: Block, page: number) {
  const chapter = chapterAt(block, page);
  return chapter?.isVolume ? undefined : chapter?.volume;
}

// Brief network activity shouldn't change the header on every tap.
function useDelayedFlag(active: boolean) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!active) { setVisible(false); return; }
    const timer = setTimeout(() => setVisible(true), 500);
    return () => clearTimeout(timer);
  }, [active]);
  return active && visible;
}

type ReaderProps = {
  book: Book; host: string; queue: ProgressQueue; cached: boolean;
  initialPreferences: Preferences; colors: Colors; onExit: () => void;
};

export function Reader({ book, host, queue, cached, initialPreferences, colors, onExit }: ReaderProps) {
  const getPage = useRpc(readPage);
  const savePrefs = useRpc(savePreferences);
  const client = useQueryClient();
  const [target, setTarget] = useState<Target>(book.position);
  const [prefs, setPrefs] = useState(initialPreferences);
  const [panel, setPanel] = useState<"toc" | "settings" | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const closeBrowser = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => closeBrowser.current?.(), []);
  const [prefsError, setPrefsError] = useState<unknown>();
  const prefWrites = useRef(Promise.resolve());
  const c = prefs.theme === "system" ? colors : { ...colors, ...themes[prefs.theme] };
  const entry = queue.entry(book.id);
  const page = target.page;
  const pageQuery = useCallback((number: number) => ({
    queryKey: ["novel-page", host, book.id, number, cached],
    queryFn: () => cached ? cachedPage(host, book.id, number) : getPage({ id: book.id, page: number }),
    networkMode: "always" as const, staleTime: Infinity, gcTime: 60_000, retry: false,
  }), [host, book.id, cached, getPage]);
  const data = useQuery({
    ...pageQuery(page),
    placeholderData: previous => previous,
  });
  const waiting = data.isPlaceholderData;
  const screen = useReadingScreen(prefs.keepAwake && !!data.data && !panel && !entry?.conflict);
  const desktop = Platform.OS === "web" && !screen.mobile;
  const pendingStatus = useDelayedFlag(!!entry?.pending);
  const loadingStatus = useDelayedFlag(waiting);
  // Prefetch around the requested block even while the previous one is still
  // visible. The next request can overlap a slow chapter transition.
  const before = useQuery({ ...pageQuery(page - 1), enabled: !!data.data && page > 0 });
  const after = useQuery({ ...pageQuery(page + 1), enabled: !!data.data && page + 1 < book.pageCount });
  const updatePrefs = (next: Preferences) => {
    setPrefs(next);
    setPrefsError(undefined);
    rememberPreferences(host, next);
    client.setQueryData(["novels", host], (old: { books: Book[]; preferences: Preferences } | undefined) =>
      old && { ...old, preferences: next });
    prefWrites.current = prefWrites.current.then(async () => {
      try { await savePrefs(next); setPrefsError(undefined); }
      catch { setPrefsError(new Error("排版仅在本机生效，未能保存到主机。")); }
    });
  };
  const go = (position: Position, tentative = false) => {
    if (waiting) return;
    screen.touch();
    setPanel(null);
    setTarget(tentative ? { ...position, tentative: true } : { ...position, save: true });
  };
  const confirmTap = useCallback(() => {
    setTarget(current => {
      if (!current.tentative) return current;
      const { tentative, ...position } = current;
      return { ...position, save: true };
    });
  }, []);
  // A failed read can unmount the gesture handler before its confirmation
  // timer fires. Keep the normal retry / return-to-page path available.
  useEffect(() => {
    if (target.tentative && data.error && !data.data) confirmTap();
  }, [target.tentative, data.error, data.data, confirmTap]);
  const lastShown = useRef(book.position);
  const visibleTap = useRef<Position | undefined>(undefined);
  // Closing the whole panel confirms a tap that is already on screen.
  // Double tapping only replaces the inner surface, so it never saves here.
  useLayoutEffect(() => () => {
    if (visibleTap.current) queue.turn(book, visibleTap.current);
  }, [book, queue]);
  const remember = useCallback((position: Position) => { lastShown.current = position; }, []);
  const displayed = useRef<Position>(book.position);
  const exitFullscreen = () => {
    closeBrowser.current?.();
    closeBrowser.current = undefined;
    setTarget(lastShown.current);
    setPanel(null);
    setFullscreen(false);
  };
  const enterFullscreen = () => {
    closeBrowser.current = enterBrowserFullscreen(exitFullscreen);
    setTarget(lastShown.current);
    setPanel(null);
    setFullscreen(true);
  };
  // Resolve conflicts and loading errors in the normal panel. Fullscreen
  // stays free of menus, including when a background request fails.
  useLayoutEffect(() => {
    if (fullscreen && (entry?.conflict || (data.error && !data.data))) {
      closeBrowser.current?.();
      closeBrowser.current = undefined;
      setFullscreen(false);
    }
  }, [fullscreen, entry?.conflict, data.error, data.data]);
  const toggle = (name: "toc" | "settings") => {
    // Opening a panel cancels a still-pending turn. A late response may warm
    // the cache but must not move the reader or save a different chapter.
    if (target.tentative && !waiting) confirmTap();
    else if (waiting || !target.save) setTarget(lastShown.current);
    setPanel(panel === name ? null : name);
  };
  // A backwards turn to an unseen block needs its last screen measured first.
  // Never persist the temporary end-of-block marker as a reading position.
  useLayoutEffect(() => {
    visibleTap.current = undefined;
    if (waiting || data.data?.page !== target.page) return;
    displayed.current = target;
    if (target.tentative) {
      const { tentative, ...position } = target;
      visibleTap.current = position;
      return;
    }
    if (!target.save || target.offset === 1) return;
    const { save, ...position } = target;
    lastShown.current = position;
    queue.turn(book, position);
    setTarget(position);
  }, [data.data, waiting, target, book, queue]);
  const status = entry?.conflict ? "选择进度" : loadingStatus ? "正在加载…" : pendingStatus
    ? queue.volatile ? "待同步 · 仅本次会话" : "进度待同步"
    : cached ? "已缓存" : "在线阅读";
  const content = <View style={{ flex: 1, minHeight: 0, backgroundColor: c.surface0 }} onTouchStart={screen.touch}>
    {!fullscreen && <View style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 8, borderBottomWidth: 1, borderColor: c.border }}>
      <Button colors={c} onPress={onExit}>书架</Button>
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 15, fontWeight: "600" }}>{book.title}</Text>
        <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11 }}>{status}</Text>
      </View>
      <Button colors={c} primary={panel === "toc"} disabled={!data.data}
        onPress={() => toggle("toc")}>目录</Button>
      <Button colors={c} primary={panel === "settings"}
        onPress={() => toggle("settings")}>排版</Button>
      {screen.mobile && <Button colors={c} disabled={!data.data || !!entry?.conflict}
        onPress={enterFullscreen}>全屏</Button>}
    </View>}
    {entry?.conflict ? <View style={{ padding: 16, gap: 12 }}>
      <Text style={{ color: c.foreground }}>另一台设备也更新了进度，请选择继续阅读的位置。</Text>
      <Button colors={c} onPress={() => queue.resolve(book.id, true)}>保留本机 {percent(entry.book, 2)}%</Button>
      <Button colors={c} onPress={() => {
        lastShown.current = entry.conflict!.position;
        setTarget(lastShown.current);
        queue.resolve(book.id, false);
      }}>使用主机 {percent(entry.conflict, 2)}%</Button>
    </View> : panel === "settings" ? <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 16 }}>
      <Text style={{ color: c.foreground, fontWeight: "600" }}>{desktop && fullscreen ? "退出全屏后的阅读方式" : "阅读方式"}</Text>
      {desktop && <Text style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 20 }}>
        右键点击正文进入或退出全屏。电脑全屏时自动双页显示，从左读到右，点击正文、滚动滚轮或按方向键翻页。
      </Text>}
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Button colors={c} primary={prefs.mode === "scroll"} onPress={() => updatePrefs({ ...prefs, mode: "scroll" })}>滚动</Button>
        <Button colors={c} primary={prefs.mode === "page"} onPress={() => updatePrefs({ ...prefs, mode: "page" })}>翻页</Button>
      </View>
      <Text style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 20 }}>{prefs.mode === "page"
        ? Platform.OS === "web"
          ? "点击正文翻到下一页。阅读区内按 ← 或 ↑、滚轮向上翻上一页，按 → 或 ↓、滚轮向下翻下一页。翻页时保存进度。"
          : "单击正文翻到下一页，点「上一页」返回。翻页时保存进度。"
        : "上下滚动阅读，停止滚动后自动保存进度。"}</Text>
      <Text style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 20 }}>
        单击阅读区中心打开排版。长按正文半秒进入或退出全屏，也可双击进入。全屏时向左轻滑前进，向右轻滑返回，松手前稍微回拉即可取消。{prefs.mode === "page" ? "上滑或向左上斜滑前进，下滑、向右上或右下斜滑返回。" : "上下滑动仍可滚动正文。"}
      </Text>
      {screen.mobile && <View style={{ gap: 8 }}>
        <Text style={{ color: c.foreground, fontWeight: "600" }}>阅读保亮</Text>
        {screen.available && <View style={{ flexDirection: "row", gap: 8 }}>
          <Button colors={c} primary={prefs.keepAwake} onPress={() => updatePrefs({ ...prefs, keepAwake: true })}>10 分钟</Button>
          <Button colors={c} primary={!prefs.keepAwake} onPress={() => updatePrefs({ ...prefs, keepAwake: false })}>跟随系统</Button>
        </View>}
        <Text style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 20 }}>
          {!screen.available ? "当前客户端不支持阅读保亮，将跟随系统自动锁屏。"
            : !prefs.keepAwake ? "按系统设置自动锁屏。"
            : screen.failed ? "系统未允许保亮，返回正文后会重试。"
            : "阅读时保持亮屏，连续 10 分钟无操作后恢复系统自动锁屏。"}
        </Text>
      </View>}
      <Text style={{ color: c.foreground, fontWeight: "600" }}>阅读主题</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {([["system","跟随系统"],["light","亮色"],["dark","暗色"],["eye","护眼"],["sand","暖米黄"],["mist","浅青灰"]] as const).map(([theme, label]) =>
          <Button key={theme} colors={theme === "system" ? colors : { ...colors, ...themes[theme] }}
            primary={prefs.theme === theme} onPress={() => updatePrefs({ ...prefs, theme })}>{label}</Button>)}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
        <Text style={{ color: c.foreground }}>字号 {prefs.fontSize}</Text>
        <Button colors={c} label="缩小字号" disabled={prefs.fontSize <= 16} onPress={() => updatePrefs({ ...prefs, fontSize: prefs.fontSize - 2 })}>A−</Button>
        <Button colors={c} label="放大字号" disabled={prefs.fontSize >= 32} onPress={() => updatePrefs({ ...prefs, fontSize: prefs.fontSize + 2 })}>A＋</Button>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button colors={c} primary={prefs.serif} onPress={() => updatePrefs({ ...prefs, serif: !prefs.serif })}>{prefs.serif ? "宋体" : "系统字体"}</Button>
        <Button colors={c} onPress={() => updatePrefs({ ...prefs, lineHeight: prefs.lineHeight === 1.9 ? 2.2 : prefs.lineHeight === 2.2 ? 1.6 : 1.9 })}>行距 {prefs.lineHeight}</Button>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
        <Text style={{ color: c.foreground }}>全屏底部留空</Text>
        <Button colors={c} label="减少全屏底部留空" disabled={prefs.fullscreenBottomLines <= 0}
          onPress={() => updatePrefs({ ...prefs, fullscreenBottomLines: Math.max(0, prefs.fullscreenBottomLines - 1) })}>−</Button>
        <Text style={{ color: c.foreground }}>{prefs.fullscreenBottomLines} 行</Text>
        <Button colors={c} label="增加全屏底部留空" disabled={prefs.fullscreenBottomLines >= MAX_FULLSCREEN_BOTTOM_LINES}
          onPress={() => updatePrefs({ ...prefs, fullscreenBottomLines: Math.min(MAX_FULLSCREEN_BOTTOM_LINES, prefs.fullscreenBottomLines + 1) })}>＋</Button>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <Button colors={c} disabled={!prefs.fullscreenBottomLines || prefs.fullscreenBottomLines === prefs.rememberedBottomLines}
          onPress={() => updatePrefs({ ...prefs, rememberedBottomLines: prefs.fullscreenBottomLines })}>记忆</Button>
        <Button colors={c} disabled={!prefs.rememberedBottomLines || prefs.fullscreenBottomLines === prefs.rememberedBottomLines}
          onPress={() => updatePrefs({ ...prefs, fullscreenBottomLines: prefs.rememberedBottomLines })}>
          {prefs.rememberedBottomLines ? `恢复 ${prefs.rememberedBottomLines} 行` : "恢复"}
        </Button>
        <Button colors={c} disabled={!prefs.fullscreenBottomLines}
          onPress={() => updatePrefs({ ...prefs, fullscreenBottomLines: 0,
            rememberedBottomLines: prefs.rememberedBottomLines || prefs.fullscreenBottomLines })}>重置</Button>
      </View>
      <Text style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 20 }}>
        全屏时在正文下方留出视频小窗的位置。重置为 0 行后，仍可恢复记忆的行数。
      </Text>
      <ErrorMessage error={prefsError} colors={c} />
      <Button colors={c} onPress={() => setPanel(null)}>返回阅读</Button>
    </ScrollView> : data.data ? panel === "toc"
      ? <ChapterDirectory chapters={data.data.chapters} page={page} colors={c}
        onSelect={next => { if (next === page && lastShown.current.offset === 0) setPanel(null); else go({ page: next, offset: 0 }); }} />
      : <Page book={book} colors={c} prefs={prefs} target={waiting ? displayed.current : target} pageChapterStart={data.data.chapterStart}
          title={pageTitle(book, data.data, page, target)} volume={pageVolume(book, data.data, page)}
          fullscreen={fullscreen} spread={desktop && fullscreen}
          toggleFullscreen={fullscreen ? exitFullscreen : enterFullscreen} openSettings={() => toggle("settings")}
          remember={remember} onActivity={screen.touch}
          saveScroll={position => queue.turn(book, position)}
          text={bodyText(book.format, data.data)}
          before={before.data && bodyText(book.format, before.data)}
          after={after.data && bodyText(book.format, after.data)}
          beforeChapterStart={before.data?.chapterStart}
          afterChapterStart={after.data?.chapterStart}
          waiting={waiting} go={go} confirmTap={confirmTap} />
      : data.error ? <View style={{ padding: 16, gap: 12 }}>
        <ErrorMessage error={data.error} colors={c} />
        <Button colors={c} onPress={() => void data.refetch()}>重新加载正文</Button>
        {target.save && <Button colors={c} onPress={() => setTarget(lastShown.current)}>返回原页</Button>}
      </View> : <Text style={{ color: c.foregroundMuted, padding: 24 }}>正在打开正文…</Text>}
  </View>;
  return fullscreen
    ? <FullscreenReader colors={c} onClose={exitFullscreen}>{content}</FullscreenReader>
    : content;
}

// Server pages are immutable text blocks. Render the entire block at its true
// width so line wrapping is identical on both sides of every screen boundary.
// A non-scrollable window exposes an integral number of lines at a time.
function Page({ book, colors: c, prefs, target: requested, pageChapterStart, title: heading, volume, text: body, go, remember,
  onActivity, saveScroll, fullscreen, spread, toggleFullscreen, openSettings, before, after, beforeChapterStart, afterChapterStart, waiting, confirmTap }: {
  book: Book; colors: Colors; prefs: Preferences; target: Target; pageChapterStart: boolean; title: string; volume?: string; text: string;
  go: (position: Position, tentative?: boolean) => void;
  before?: string; after?: string; beforeChapterStart?: boolean; afterChapterStart?: boolean; waiting: boolean; confirmTap: () => void;
  remember: (position: Position) => void; onActivity: () => void; saveScroll: (position: Position) => void;
  fullscreen: boolean; spread: boolean; toggleFullscreen: () => void; openSettings: () => void;
}) {
  const lineHeight = Math.round(prefs.lineHeight * prefs.fontSize);
  const fullscreenBottom = fullscreen ? Math.max(25, prefs.fullscreenBottomLines * lineHeight) : 0;
  const fontFamily = prefs.serif ? Platform.OS === "android" ? "serif" : Platform.OS === "ios" ? "Songti SC" : "Songti SC, SimSun, serif" : undefined;
  const bodyStyle = { fontSize: prefs.fontSize, lineHeight, fontFamily, includeFontPadding: false, color: c.foreground };
  const scrolling = !spread && prefs.mode === "scroll";
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const { width, height } = viewport;
  // Keep the old text in place while the new block wraps at the actual
  // viewport width. The measured node becomes the visible node in one commit,
  // including when turning backwards to the last screen of a long chapter.
  const incoming = { target: requested, title: heading, volume, text: body, indent: pageChapterStart ? 1 : 0 };
  const visible = useRef(incoming);
  const [layout, setLayout] = useState<Lines & { page: number }>({ page: requested.page, starts: [], origin: 0 });
  const switching = !scrolling && layout.page !== requested.page;
  const shown = switching ? visible.current : incoming;
  const { target, title, text } = shown;
  useLayoutEffect(() => {
    if (!switching) visible.current = incoming;
  });
  const lines = layout.starts.length;
  const columnRows = Math.max(1, Math.floor(height / lineHeight));
  const capacity = spread ? columnRows * 2 : columnRows;
  const legacyLine = Math.max(0, Math.min(lines - 1, Math.round(target.offset * lines)));
  const start = target.charOffset !== undefined
    ? lineAt(layout.starts, target.charOffset)
    : Math.floor(legacyLine / capacity) * capacity;
  // Keep the whole chapter block measured with its first-line indent. The
  // indent is then naturally off-screen on later screens of the same block,
  // while restoring at a saved character offset preserves identical wrapping.
  const indent = shown.indent;
  // When the restored line isn't on this device's old screen boundary,
  // the first screen can be shorter. Back then forward must be reversible.
  const rows = start === 0 ? layout.origin % capacity || capacity : capacity;
  const end = Math.min(lines, start + rows);
  const ready = scrolling || lines > 0 && height >= lineHeight;
  const { page } = target;
  const first = page === 0 && (scrolling || start === 0);
  // If the left page finishes a block, start the next one on the right.
  // Measure that block at the actual column width to resume after its visible lines.
  const [rightLayout, setRightLayout] = useState<{ page: number; width: number; starts: number[] }>();
  // Preserve the starting boundary when going back into an unseen chapter:
  // its last spread must not repeat the next spread's left page on the right.
  const boundaries = useMemo(() => new Set<number>(), [width, height, lineHeight]);
  const across = spread && ready && !switching && !waiting && end === lines && end <= start + columnRows
    && !boundaries.has(page + 1) && !!after;
  const rightStarts = across && rightLayout?.page === page + 1 && rightLayout.width === width
    ? rightLayout.starts : undefined;
  const last = (page === book.pageCount - 1 && (scrolling || end === lines))
    || (page + 2 === book.pageCount && !!rightStarts && rightStarts.length <= columnRows);
  const previousEnd = useRef<Position | undefined>(undefined);
  // A spread may consume part of the next block or skip two short blocks.
  // Remember the actual left page for reverse turns at these boundaries.
  const crossings = useMemo(() => new Map<string, Position>(), [width, height, lineHeight]);
  const positionKey = (p: Position) => `${p.page}:${p.charOffset ?? 0}`;
  useLayoutEffect(() => {
    if (scrolling || !ready || switching) return;
    if (target.save && target.offset === 1) go(atCharacter(page, text, layout.starts[start]));
    else if (!target.save && target.charOffset === undefined && target.offset > 0) {
      // Older progress records only store a ratio. Retain the visible line
      // locally when entering a different viewport without writing a turn.
      remember(atCharacter(page, text, layout.starts[start]));
    }
  }, [scrolling, ready, switching, target, page, text, layout, start, go, remember]);
  const destination = (direction: Direction): Position | undefined => {
    if (waiting || !ready || switching || (direction === 1 ? last : first)) return;
    if (direction === 1) {
      if (!scrolling && end < lines) return atCharacter(page, text, layout.starts[end]);
      if (across && after) {
        if (!rightStarts) return;
        return rightStarts.length > columnRows ? atCharacter(page + 1, after, rightStarts[columnRows])
          : { page: page + 2, offset: 0 };
      }
      return { page: page + 1, offset: 0 };
    }
    const prior = spread && crossings.get(positionKey(target));
    if (prior) return prior;
    if (!scrolling && start > 0) return atCharacter(page, text, layout.starts[Math.max(0, start - capacity)]);
    if (!scrolling && previousEnd.current?.page === page - 1) return previousEnd.current;
    return { page: page - 1, offset: scrolling ? 0 : 1 };
  };
  const turn = (direction: Direction, tentative = false) => {
    const to = destination(direction);
    if (!to) return false;
    if (spread && to.offset === 1) boundaries.add(page);
    if (!scrolling && to.page > page) {
      const left = atCharacter(page, text, layout.starts[start]);
      if (spread) crossings.set(positionKey(to), left);
      else previousEnd.current = left;
    }
    go(to, tentative);
    return true;
  };
  const next = () => turn(1);
  const previous = () => turn(-1);
  const neighbor = (direction: Direction): Neighbor | undefined => {
    const to = destination(direction);
    if (!to) return;
    if (to.page === page) {
      const line = lineAt(layout.starts, to.charOffset ?? 0);
      return { text, line, rows: line === 0 ? layout.origin % capacity || capacity : capacity,
        anchor: layout.starts[layout.origin] };
    }
    if (Math.abs(to.page - page) > 1) return;
    const adjacent = direction === 1 ? after : before;
    if (!adjacent) return;
    const adjacentIndent = direction === 1 && to.page === page + 1 && to.offset === 0 &&
      to.charOffset === undefined && !!afterChapterStart
      ? 1 : direction === -1 && to.charOffset === undefined && !!beforeChapterStart ? 1 : 0;
    return { text: adjacent.slice(to.charOffset ?? 0), line: to.offset === 1 ? "last" : 0, rows: capacity, indent: adjacentIndent };
  };
  const slide = usePageSlide(target, neighbor);
  const pane = useRef<View>(null);
  const surface = useRef<View>(null);
  const gestures = useReadingGestures({ fullscreen, scrolling, position: target, previous, next, toggle: toggleFullscreen, openSettings,
    blocked: waiting || switching || !ready || !!target.save, previewTap: () => turn(1, true), confirmTap, slide });
  const actions = useRef({ click: gestures.click, toggleFullscreen, previous, next });
  useLayoutEffect(() => { actions.current = { click: gestures.click, toggleFullscreen, previous, next }; });
  useLayoutEffect(() => bindReadingSurface(surface.current, scrolling, fullscreen,
    event => actions.current.click(event), gestures.suppressClick, () => actions.current.toggleFullscreen()),
    [scrolling, fullscreen, gestures.suppressClick]);
  // Keep the same wheel gesture across re-renders, including sync updates
  // and chapter boundaries, while always using the latest navigation limits.
  useLayoutEffect(() => {
    if (scrolling) return;
    return bindPageTurns(pane.current, direction => {
      if (direction === 1) actions.current.next();
      else actions.current.previous();
    });
  }, [scrolling]);
  const [scrollFraction, setScrollFraction] = useState(target.offset);
  const fraction = scrolling ? scrollFraction : last && ready ? book.pageCount - page
    : (layout.starts[start] ?? 0) / Math.max(1, text.length);
  const progress = Math.floor(100 * (page + fraction) / book.pageCount);
  const rightRows = across ? columnRows : Math.max(0, end - start - columnRows);
  const rightIndent = across && after && (afterChapterStart ?? false) ? 1 : 0;
  const rightPage = spread && rightRows > 0 && <View style={{ height: rightRows * lineHeight, overflow: "hidden" }}>
    <MeasuredText key={`${across ? page + 1 : page}:${width}:${height}`}
      text={across ? after : text} anchor={across ? undefined : layout.starts[layout.origin]}
      lineHeight={lineHeight} indent={across ? rightIndent : indent} allowFontScaling={false} suppressHighlighting
      onLines={across ? measured => setRightLayout({ page: page + 1, width, starts: measured.starts }) : undefined}
      style={{ ...bodyStyle, position: "absolute", left: 0, right: 0, top: 0,
        transform: [{ translateY: across ? 0 : -(start + columnRows) * lineHeight }] }} />
  </View>;
  return <View ref={pane} tabIndex={!scrolling && Platform.OS === "web" ? -1 : undefined} style={{ flex: 1, minHeight: 0 }}>
    <View ref={surface} testID="reading-surface" style={{ flex: 1, minHeight: 0, overflow: "hidden" }}
      onLayout={event => {
        slide.resize(event.nativeEvent.layout.width);
        gestures.measureSurface(surface.current);
      }} {...gestures.handlers}>
      <Animated.View testID="page-track" shouldRasterizeIOS={!!slide.sheet} renderToHardwareTextureAndroid={!!slide.sheet}
        style={{ flex: 1, minHeight: 0, transform: [{ translateX: slide.x }] }}>
        {scrolling ? <ScrollBody target={target}
          onMove={position => { onActivity(); remember(position); }} save={saveScroll}
          title={shown.title} volume={shown.volume} text={text} indent={indent} colors={c} bodyStyle={bodyStyle} last={last} next={next} fullscreen={fullscreen}
          bottomPadding={fullscreenBottom} setFraction={setScrollFraction} />
        : <Pressable accessibilityRole="button" accessibilityLabel={last ? "全书完" : "点击正文下一页"}
          onPress={event => gestures.click(event.nativeEvent)}
          style={{ flex: 1, minHeight: 0, paddingHorizontal: 16, paddingTop: 10, paddingBottom: fullscreen ? fullscreenBottom : 10 }}>
          <View style={{ flex: 1, width: "100%", maxWidth: readingWidth(spread), alignSelf: "center", gap: 8 }} pointerEvents="none">
            {!fullscreen && <View aria-label="当前章节" testID="reader-title" style={{ flexDirection: "row", gap: 4 }}>
              {shown.volume && <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 20 }}>{shown.title ? shown.volume + " · " : shown.volume}</Text>}
              {!!shown.title && <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 20 }}>{shown.title}</Text>}
            </View>}
            <View onLayout={event => {
              const size = event.nativeEvent.layout;
              setViewport({ width: size.width, height: size.height });
            }} style={{ flex: 1, minHeight: 0 }}>
              <PageColumns spread={spread} divider={c.border} right={rightPage}>
                <View style={{ height: Math.min(rows, columnRows) * lineHeight, overflow: "hidden", opacity: ready ? 1 : 0 }}>
                  {(switching ? [shown, incoming] : [shown]).map(block => {
                    const number = block.target.page;
                    const hidden = number !== page;
                    return <MeasuredText key={`${number}:${width}:${height}`} suppressHighlighting allowFontScaling={false}
                      text={block.text} anchor={block.target.charOffset} lineHeight={lineHeight} indent={block.indent}
                      accessibilityElementsHidden={hidden} importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
                      aria-hidden={hidden}
                      onLines={number === requested.page ? measured => setLayout({ page: number, ...measured }) : undefined}
                      style={{ ...bodyStyle, position: "absolute", left: 0, right: 0, top: 0,
                        opacity: hidden ? 0 : 1, transform: [{ translateY: hidden ? 0 : -start * lineHeight }] }} />;
                  })}
                </View>
              </PageColumns>
              {height > 0 && !ready && lines > 0 && <Text style={{ color: c.foregroundMuted }}>请增大窗口高度或缩小字号。</Text>}
            </View>
          </View>
        </Pressable>}
      </Animated.View>
      {slide.sheet && <PagePreview key={`${slide.sheet.source}:${slide.sheet.direction}`} sheet={slide.sheet}
        style={bodyStyle} colors={c} lineHeight={lineHeight} indent={indent} scrolling={scrolling} columnRows={spread ? columnRows : undefined}
        bottomPadding={fullscreen ? fullscreenBottom : 25} onReady={slide.ready} />}
      {fullscreen && <FullscreenProgress page={page} total={book.pageCount} colors={c} offset={fraction} />}
    </View>
    {!fullscreen && <View style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 8, borderTopWidth: 1, borderColor: c.border }}>
      <Button colors={c} disabled={!ready || first} onPress={previous}>上一页</Button>
      <View style={{ flex: 1, alignItems: "center" }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{scrolling ? `${page + 1} / ${book.pageCount}` : ready ? last ? "全书完" : `${progress}%` : "…"}</Text>
      </View>
      <Button colors={c} disabled={!ready || last} onPress={next}>下一页</Button>
    </View>}
  </View>;
}

function ScrollBody({ target, onMove, save, text, title, volume, indent, bodyStyle, colors: c, last, next, fullscreen, bottomPadding, setFraction }: {
  target: Position; onMove: (p: Position) => void; save: (p: Position) => void;
  text: string; title: string; volume?: string; indent: number; colors: Colors; last: boolean; next: () => void;
  fullscreen: boolean; bottomPadding: number; setFraction: (fraction: number) => void;
  bodyStyle: { fontFamily?: string; lineHeight: number; fontSize: number; color: string };
}) {
  const ref = useRef<ScrollView>(null);
  // Keep the scrolling gesture target mounted across turns. Only reset
  // text measurements and the vertical position when a new block arrives.
  const key = `${target.page}:${target.offset}:${target.charOffset}`;
  const bounds = useRef({ viewport: 0, content: 0 });
  const size = useMemo(() => ({
    y: 0, offset: target.offset, charOffset: target.charOffset,
    textY: -1, textHeight: 0, starts: [] as number[],
  }), [key]);
  const dirty = useRef<Position | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = () => {
    clearTimeout(timer.current);
    if (dirty.current) save(dirty.current);
    dirty.current = null;
  };
  useLayoutEffect(() => flush, [key]);
  // Scrolling text honours the device's accessibility font scale.
  const rowHeight = () => {
    const { textHeight, starts } = size;
    return textHeight && starts.length ? textHeight / starts.length : bodyStyle.lineHeight;
  };
  const restore = () => {
    const { viewport, content } = bounds.current;
    if (!viewport || !content) return;
    const limit = Math.max(0, content - viewport);
    if (size.charOffset !== undefined) {
      if (size.textY < 0 || !size.starts.length) return;
      const line = lineAt(size.starts, size.charOffset);
      size.y = Math.min(limit, size.textY + line * rowHeight());
    } else size.y = limit * size.offset;
    if (fullscreen) setFraction(limit > 0 ? size.y / limit : last ? 1 : 0);
    ref.current?.scrollTo({ y: size.y, animated: false });
  };
  useLayoutEffect(() => { restore(); }, [key]);
  return <ScrollView ref={ref} style={{ flex: 1, marginBottom: bottomPadding }}
    showsVerticalScrollIndicator={!fullscreen} scrollEventThrottle={80}
    onLayout={e => { bounds.current.viewport = e.nativeEvent.layout.height; restore(); }}
    onContentSizeChange={(_, height) => { bounds.current.content = height; restore(); }}
    onScroll={event => {
      const { viewport, content } = bounds.current;
      const range = content - viewport;
      if (!viewport || range <= 0) return;
      const y = Math.min(range, Math.max(0, event.nativeEvent.contentOffset.y));
      if (Math.abs(y - size.y) < 1) return;
      size.y = y;
      size.offset = y / range;
      if (fullscreen) setFraction(size.offset);
      const line = Math.floor((y - size.textY) / rowHeight());
      size.charOffset = size.textY >= 0 ? size.starts[line] : undefined;
      dirty.current = { page: target.page, offset: size.offset, charOffset: size.charOffset };
      onMove(dirty.current);
      clearTimeout(timer.current);
      timer.current = setTimeout(flush, 650);
    }}>
    <View pointerEvents={fullscreen ? "none" : "auto"}
      style={{ paddingHorizontal: 16, paddingVertical: 12, maxWidth: 852, width: "100%", alignSelf: "center", gap: 12 }}>
      {!fullscreen && <>
        {volume && <Text style={{ color: c.foregroundMuted, fontSize: bodyStyle.fontSize, fontWeight: "600", fontFamily: bodyStyle.fontFamily }}>{volume}</Text>}
        {!!title && <Text style={{ color: c.foreground, fontSize: bodyStyle.fontSize + 3, fontWeight: "600", fontFamily: bodyStyle.fontFamily }}>{title}</Text>}
      </>}
      <MeasuredText key={key} selectable={!fullscreen} style={bodyStyle} text={text} anchor={target.charOffset} indent={indent} lineHeight={bodyStyle.lineHeight}
        onLayout={e => {
          size.textY = e.nativeEvent.layout.y;
          size.textHeight = e.nativeEvent.layout.height;
          restore();
        }}
        onLines={lines => { size.starts = lines.starts; restore(); }} />
      {!fullscreen && <View onTouchStart={event => event.stopPropagation()}>
        <Button colors={c} disabled={last} onPress={next}>{last ? "全书完" : "继续下一页 →"}</Button>
      </View>}
    </View>
  </ScrollView>;
}
