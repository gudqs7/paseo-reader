import { useLayoutEffect, useRef, useState } from "react";
import { Animated, PixelRatio, Platform, Text, View, type TextStyle } from "react-native";
import type { Position } from "../shared/library";
import { MeasuredText, PageColumns, readingWidth } from "./lines";
import type { Colors } from "./ui";

export type Direction = -1 | 1;
export type Neighbor = {
  text: string;
  line: number | "last";
  rows: number;
  anchor?: number;
  indent?: number;
};
type Sheet = {
  direction: Direction;
  content: Neighbor;
  source: string;
  width: number;
  x: Animated.AnimatedInterpolation<number>;
  origin: number;
};
type Drag = {
  sheet: Sheet;
  ready: boolean;
  committing: boolean;
  turn?: () => void;
  hurry?: () => void;
  sample: { time: number; dx: number; velocity: number };
  onReady?: () => void;
};

// Hermite interpolation matches the finger's release velocity and arrives
// at rest. Bound the initial slope so a flick cannot skip most of the page
// in the first few frames, or carry a cancelled drag past its endpoint.
function releaseCurve(travel: number, velocity: number, duration: number) {
  const slope = travel === 0 ? 0 : Math.max(0, Math.min(1.35, velocity * duration / travel));
  return (t: number) => t * (slope + t * (3 - 2 * slope + t * (slope - 2)));
}

export function usePageSlide(position: Position, neighbor: (direction: Direction) => Neighbor | undefined) {
  const key = `${position.page}:${position.offset}:${position.charOffset}`;
  // Both layers read one native animation clock. Keep the live transform
  // connected for the entire session, even while hiding it under a preview.
  const [{ motion, home, x }] = useState(() => {
    const motion = new Animated.Value(0);
    const home = new Animated.Value(0);
    return { motion, home, x: Animated.subtract<number>(motion, home) };
  });
  const origin = useRef(0);
  const [sheet, setSheet] = useState<Sheet>();
  const active = useRef<Drag | undefined>(undefined);
  const width = useRef(0);
  const held = useRef(0);
  const settling = useRef(false);
  const lastTurn = useRef(-Infinity);
  const reset = () => {
    active.current = undefined;
    settling.current = false;
    held.current = 0;
    motion.setValue(origin.current);
    setSheet(undefined);
  };
  useLayoutEffect(() => () => {
    active.current = undefined;
    motion.stopAnimation();
  }, [motion]);

  // Keep the incoming layer stationary while explicitly recentering the
  // live text underneath it. Only remove the cover after a paint.
  const landed = !!sheet && sheet.source !== key;
  useLayoutEffect(() => {
    if (!sheet) return;
    if (!landed) {
      // A reverse key press can return to the source during the cover frame.
      if (!active.current) reset();
      return;
    }
    if (!active.current?.committing) { reset(); return; }
    active.current = undefined;
    settling.current = false;
    held.current = 0;
    // Move only the live page's origin. The preview still uses the frozen
    // origin from the start of this swipe and remains exactly centered.
    origin.current = sheet.origin - sheet.direction * sheet.width;
    home.setValue(origin.current);
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setSheet(old => old === sheet ? undefined : old));
    });
    return () => cancelAnimationFrame(frame);
  }, [sheet, landed, home]);

  const translate = (layer: Sheet, dx: number) => {
    const offset = PixelRatio.roundToNearestPixel(Math.max(-layer.width, Math.min(dx, layer.width)));
    motion.setValue(layer.origin + offset);
  };
  const ready = (layer: Sheet) => {
    const drag = active.current;
    if (!drag || drag.sheet !== layer || drag.ready) return;
    drag.ready = true;
    translate(layer, held.current);
    drag.onReady?.();
  };
  const move = (dx: number) => {
    if (settling.current) return;
    held.current = dx;
    if (!width.current) return;
    const current = active.current;
    const direction: Direction = dx < 0 ? 1 : -1;
    if (!dx || current?.sheet.direction === direction) {
      if (current && dx !== current.sample.dx) {
        const sample = current.sample;
        const now = Date.now();
        const dt = now - sample.time;
        const speed = dt > 0 && dt <= 100 ? (dx - sample.dx) / dt : 0;
        sample.velocity = dt > 100 ? 0 : 0.65 * speed + 0.35 * sample.velocity;
        sample.time = now;
        sample.dx = dx;
        if (current.ready) translate(current.sheet, dx);
      }
      return;
    }
    const content = neighbor(direction);
    if (!content) {
      if (current) { reset(); held.current = dx; }
      return;
    }
    if (current) motion.setValue(origin.current);
    const layer: Sheet = {
      direction, content, source: key, width: width.current, origin: origin.current,
      x: Animated.subtract<number>(motion, new Animated.Value(origin.current)),
    };
    active.current = { sheet: layer, ready: false, committing: false, sample: { time: Date.now(), dx, velocity: 0 } };
    setSheet(layer);
  };
  // A slow prefetch may finish while the finger is stationary.
  useLayoutEffect(() => {
    if (held.current && !active.current) move(held.current);
  });

  // Capture the next contact immediately, but ease the previous sheet
  // through its remaining distance instead of jumping to the far edge.
  const interrupt = () => {
    const drag = active.current;
    if (!settling.current || !drag || drag.committing) return;
    if (!drag.turn) { reset(); return; }
    drag.hurry?.();
  };

  const finish = (turn?: () => void) => {
    if (settling.current) return;
    const now = Date.now();
    const interval = now - lastTurn.current;
    if (turn) lastTurn.current = now;
    const drag = active.current;
    if (!drag) { held.current = 0; turn?.(); return; }
    if (!turn && (!drag.ready || Math.abs(held.current) < 1)) { reset(); return; }
    settling.current = true;
    drag.turn = turn;
    const { sheet: layer } = drag;
    const end = turn ? -layer.direction * layer.width : 0;
    const travel = end - held.current;
    const remaining = Math.min(1, Math.abs(travel) / layer.width);
    const normal = turn ? 105 + 145 * remaining : 115 + 90 * remaining;
    // Match a burst's cadence without speeding up deliberate single turns.
    const duration = Math.round(turn && interval < 320
      ? Math.min(normal, Math.max(100, interval * 0.75)) : normal);
    let generation = 0;
    const fastMs = 45;
    const run = (fast = false) => {
      // Starting another timing on this value stops the old one. Its
      // completion may still arrive later, including on the native driver.
      const token = ++generation;
      const started = Date.now();
      const ms = fast ? fastMs : duration;
      drag.hurry = fast ? undefined : () => {
        if (Date.now() - started + fastMs < duration) run(true);
      };
      const velocity = drag.sample.velocity * Math.max(0, 1 - (Date.now() - drag.sample.time) / 80);
      Animated.timing(motion, {
        toValue: layer.origin + end, duration: ms,
        easing: releaseCurve(travel, velocity, ms), useNativeDriver: Platform.OS !== "web",
      }).start(({ finished }) => {
        if (generation !== token || active.current !== drag || drag.committing) return;
        drag.hurry = undefined;
        if (!finished || !turn) { reset(); return; }
        // The native driver reports completion before copying its final
        // offset back to JS. Don't re-render that layer with the old offset.
        const commit = () => {
          if (active.current !== drag || drag.committing) return;
          drag.committing = true;
          turn();
        };
        if (Platform.OS === "web") commit();
        else requestAnimationFrame(commit);
      });
    };
    if (drag.ready) run();
    else {
      drag.onReady = run;
      drag.hurry = () => { drag.onReady = () => run(true); };
    }
  };
  const resize = (value: number) => {
    if (width.current && value !== width.current) reset();
    width.current = value;
    if (held.current && !active.current) move(held.current);
  };
  return { x, sheet, move, finish, interrupt, resize, ready, settling };
}

export function PagePreview({ sheet, style, lineHeight, indent = 0, colors: c, scrolling, columnRows, bottomPadding, onReady }: {
  sheet: Sheet; style: TextStyle; lineHeight: number; indent?: number; colors: Colors; scrolling: boolean;
  columnRows?: number; bottomPadding: number; onReady: (sheet: Sheet) => void;
}) {
  const { direction, content } = sheet;
  const [lastStart, setLastStart] = useState<number>();
  const start = content.line === "last" ? lastStart : content.line;
  const [laidOut, setLaidOut] = useState(false);
  useLayoutEffect(() => {
    if (laidOut && start !== undefined) onReady(sheet);
  }, [sheet, laidOut, start, onReady]);
  const clipHeight = Math.min(content.rows, columnRows ?? content.rows) * lineHeight;
  const rightPage = columnRows && content.rows > columnRows && start !== undefined &&
    <View style={{ height: (content.rows - columnRows) * lineHeight, overflow: "hidden" }}>
      <MeasuredText text={content.text} anchor={content.anchor} lineHeight={lineHeight} indent={content.indent ?? indent} allowFontScaling={false}
        style={{ ...style, position: "absolute", left: 0, right: 0, top: 0,
          transform: [{ translateY: -(start + columnRows) * lineHeight }] }} />
    </View>;
  return <Animated.View testID={direction === 1 ? "preview-next" : "preview-previous"}
    shouldRasterizeIOS renderToHardwareTextureAndroid
    pointerEvents="none" aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={{ position: "absolute", left: direction * sheet.width, width: sheet.width, top: 0, bottom: 0,
      transform: [{ translateX: sheet.x }], backgroundColor: c.surface0,
      paddingTop: scrolling ? 12 : 10, paddingBottom: bottomPadding, paddingHorizontal: 16 }}>
    <View style={{ width: "100%", maxWidth: readingWidth(!!columnRows), alignSelf: "center", overflow: "hidden",
      ...(scrolling ? { flex: 1 } : { height: clipHeight }) }}>
      <PageColumns spread={!!columnRows} divider={c.border} right={rightPage}>
        {scrolling ? <Text style={style}
          onLayout={() => setLaidOut(true)}>{"\u3000\u3000".repeat(content.indent ?? indent) + content.text}</Text> :
          <MeasuredText text={content.text} anchor={content.anchor} lineHeight={lineHeight} indent={content.indent ?? indent} allowFontScaling={false}
            onLayout={() => setLaidOut(true)}
            onLines={content.line === "last" ? lines =>
              setLastStart(Math.floor((lines.starts.length - 1) / content.rows) * content.rows) : undefined}
            style={{ ...style, position: "absolute", left: 0, right: 0, top: 0,
              opacity: start === undefined ? 0 : 1, transform: [{ translateY: -(start ?? 0) * lineHeight }] }} />}
      </PageColumns>
    </View>
  </Animated.View>;
}
