import { useLayoutEffect, useRef, useState } from "react";
import { View, Text, Pressable, ScrollView } from "react-native";
import { Field, type Colors } from "./ui";

type Chapter = { title: string; page: number; volume?: string; isVolume?: boolean };
const ROW = 64;

export function ChapterDirectory({ chapters, page, colors: c, onSelect }: {
  chapters: Chapter[]; page: number; colors: Colors; onSelect: (page: number) => void;
}) {
  const [filter, setFilter] = useState("");
  const [height, setHeight] = useState(0);
  const [top, setTop] = useState(0);
  const scroll = useRef<ScrollView>(null);
  // Older Hermes builds don't implement Array.prototype.findLast.
  let current: Chapter | undefined;
  for (let i = chapters.length - 1; i >= 0; i--) {
    if (chapters[i].page <= page) { current = chapters[i]; break; }
  }
  const search = filter.trim().toLowerCase();
  const matches = chapters.filter(chapter => !chapter.isVolume && (!search
    || chapter.title.toLowerCase().includes(search)
    || chapter.volume?.toLowerCase().includes(search)));
  // Keep every group's header searchable while hiding unrelated sections.
  const rows: (Chapter | { title: string; page?: undefined; volume: string })[] = [];
  let volume: string | undefined;
  for (const chapter of matches) {
    if (chapter.volume !== volume) {
      volume = chapter.volume;
      if (volume) rows.push({ title: volume, volume });
    }
    rows.push(chapter);
  }
  const index = current ? rows.indexOf(current) : -1;
  // Do not rely on the active row's onLayout: web can report its coordinates
  // before the viewport exists, or relative to a different ancestor.
  useLayoutEffect(() => {
    if (!height) return;
    const target = Math.max(0, Math.min((index + 0.5) * ROW - height / 2, rows.length * ROW - height));
    setTop(Math.floor(target / ROW));
    scroll.current?.scrollTo({ y: target, animated: false });
  }, [height, index, rows.length, search]);
  // Keep a small buffer around the visible rows for multi-thousand chapter books.
  const first = rows.length <= 100 ? 0 : Math.min(rows.length, Math.max(0, top - 12));
  const end = rows.length <= 100 ? rows.length : Math.min(rows.length, top + Math.ceil(height / ROW) + 13);
  return <View style={{ flex: 1, minHeight: 0, padding: 12, gap: 10 }}>
    <View style={{ flexDirection: "row" }}>
      <Field colors={c} label="搜索章节" placeholder="搜索章节" value={filter} onChangeText={setFilter} />
    </View>
    <ScrollView ref={scroll} style={{ flex: 1 }} onLayout={event => setHeight(event.nativeEvent.layout.height)}
      scrollEventThrottle={16} onScroll={event => setTop(Math.max(0, Math.floor(event.nativeEvent.contentOffset.y / ROW)))}>
      {rows.length === 0 && <Text style={{ color: c.foregroundMuted, padding: 12 }}>没有匹配的章节</Text>}
      <View style={{ height: first * ROW }} />
      {rows.slice(first, end).map(chapter => chapter.page === undefined
        ? <View key={"volume:" + chapter.volume} accessibilityRole="header" style={{ height: ROW, paddingHorizontal: 12, justifyContent: "center",
            marginTop: 4, borderRadius: 6, backgroundColor: c.surface1, borderLeftWidth: 3, borderLeftColor: c.accent }}>
            <Text numberOfLines={2} style={{ color: c.foreground, fontSize: 15, lineHeight: 22, fontWeight: "700" }}>{chapter.title}</Text>
          </View>
        : <Pressable key={chapter.page} accessibilityRole="button"
          accessibilityLabel={`跳转章节 ${chapter.title}`} accessibilityState={{ selected: chapter === current }} aria-selected={chapter === current}
          onPress={() => onSelect(chapter.page)}
          style={({ pressed }) => ({ height: ROW, paddingLeft: chapter.volume ? 26 : 12, paddingRight: 12, justifyContent: "center", borderRadius: 6,
            backgroundColor: pressed || chapter === current ? c.surface2 : c.surface0 })}>
          <Text numberOfLines={2} style={{ color: chapter === current ? c.accent : c.foreground,
            fontSize: chapter.volume ? 14 : 15, lineHeight: 22, fontWeight: chapter === current ? "600" : "400" }}>{chapter.title}</Text>
        </Pressable>)}
      <View style={{ height: (rows.length - end) * ROW }} />
    </ScrollView>
  </View>;
}
