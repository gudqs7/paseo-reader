import { useLayoutEffect, useRef, useState } from "react";
import { Animated, Easing, Platform, Text, View, type TextStyle } from "react-native";
import type { Position } from "../shared/library";
import { MeasuredText } from "./lines";
import type { Colors } from "./ui";

export type Direction = -1 | 1;
export type Neighbor = {
  text: string;
  line: number | "last";
  rows: number;
  anchor?: number;
};
type Sheet = { direction: Direction; content: Neighbor };

// Only mount the exposed neighbour when dragging. Its placement and the
// current page share a single transform, so the seam stays under the finger.
export function usePageSlide(position: Position, neighbor: (direction: Direction) => Neighbor | undefined) {
  const [x] = useState(() => new Animated.Value(0));
  const [sheet, setSheet] = useState<Sheet>();
  const active = useRef<Sheet | undefined>(undefined);
  const width = useRef(0);
  const held = useRef(0);
  const settling = useRef(false);
  const reset = () => {
    settling.current = false;
    active.current = undefined;
    x.setValue(0);
    setSheet(undefined);
  };
  useLayoutEffect(() => {
    held.current = 0;
    if (active.current) reset();
    return () => x.stopAnimation();
  }, [x, position.page, position.offset, position.charOffset]);

  const translate = (dx: number) => x.setValue(Math.max(-width.current, Math.min(dx, width.current)));
  // Mount the incoming page before moving the current one out of the way.
  useLayoutEffect(() => {
    if (sheet && sheet === active.current && !settling.current) translate(held.current);
  }, [sheet]);

  const move = (dx: number) => {
    if (settling.current || !width.current) return;
    held.current = dx;
    if (!dx) {
      if (active.current) x.setValue(0);
      return;
    }
    const direction = dx < 0 ? 1 : -1;
    if (active.current?.direction !== direction) {
      const content = neighbor(direction);
      if (!content) {
        if (active.current) reset();
        return;
      }
      active.current = { direction, content };
      setSheet(active.current);
      return;
    }
    translate(dx);
  };
  // If a prefetched neighbour arrives under a stationary finger, reveal it
  // at the held distance. Until then keep the current text fully visible.
  useLayoutEffect(() => {
    if (held.current && !active.current) move(held.current);
  });
  const finish = (dx: number, turn?: () => void) => {
    held.current = 0;
    if (settling.current) return;
    if (!active.current) { turn?.(); return; }
    const destination = turn ? -active.current.direction * width.current : 0;
    const remaining = Math.min(1, Math.abs(destination - dx) / width.current);
    settling.current = true;
    Animated.timing(x, {
      toValue: destination, duration: Math.round(70 + 100 * remaining),
      easing: Easing.out(Easing.cubic), useNativeDriver: Platform.OS !== "web",
    }).start(({ finished }) => {
      if (!finished) return;
      // Keep the incoming text in view until Page confirms its layout.
      if (turn) turn();
      else reset();
    });
  };
  const resize = (value: number) => {
    if (value !== width.current) {
      held.current = 0;
      if (active.current) reset();
    }
    width.current = value;
  };
  return { x, sheet, move, finish, resize, settling };
}

export function PagePreview({ sheet, style, lineHeight, colors: c, scrolling }: {
  sheet: Sheet; style: TextStyle; lineHeight: number; colors: Colors; scrolling: boolean;
}) {
  const { direction, content } = sheet;
  const [lastStart, setLastStart] = useState<number>();
  const start = content.line === "last" ? lastStart : content.line;
  const clipHeight = content.rows * lineHeight;
  return <View testID={direction === 1 ? "preview-next" : "preview-previous"}
    pointerEvents="none" aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={{ position: "absolute", left: direction === 1 ? "100%" : "-100%", width: "100%", top: 0, bottom: 0,
      backgroundColor: c.surface0, paddingTop: scrolling ? 12 : 10, paddingBottom: 25, paddingHorizontal: 16 }}>
    <View style={{ width: "100%", maxWidth: 820, alignSelf: "center", overflow: "hidden",
      ...(scrolling ? { flex: 1 } : { height: clipHeight }) }}>
      {scrolling ? <Text style={style}>{content.text}</Text> :
        <MeasuredText text={content.text} anchor={content.anchor} lineHeight={lineHeight} allowFontScaling={false}
          onLines={content.line === "last" ? lines =>
            setLastStart(Math.floor((lines.starts.length - 1) / content.rows) * content.rows) : undefined}
          style={{ ...style, position: "absolute", left: 0, right: 0, top: 0,
            opacity: start === undefined ? 0 : 1, transform: [{ translateY: -(start ?? 0) * lineHeight }] }} />}
    </View>
    <View style={{ position: "absolute", top: 0, bottom: 0, width: 1, backgroundColor: c.border,
      ...(direction === 1 ? { left: 0 } : { right: 0 }) }} />
  </View>;
}
