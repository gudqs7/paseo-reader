import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Platform, Text, View, type TextProps } from "react-native";
import type { Position } from "../shared/library";
import { browserLineStarts } from "./web";

export type Lines = { starts: number[]; origin: number };

const COLUMN_GAP = 24;
export const readingWidth = (spread: boolean) => spread ? 2 * (820 + COLUMN_GAP) + 1 : 820;

export function PageColumns({ spread, divider, children, right }: {
  spread: boolean; divider: string; children: ReactNode; right?: ReactNode;
}) {
  if (!spread) return <>{children}</>;
  return <View style={{ flex: 1, flexDirection: "row", gap: COLUMN_GAP, minHeight: 0 }}>
    <View testID="page-left" style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>{children}</View>
    <View style={{ width: 1, backgroundColor: divider }} />
    <View testID="page-right" style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>{right}</View>
  </View>;
}

// Native text layout reports each line as a substring. Android and iOS may
// include the trailing newline in the line text or omit it.
export function nativeLineStarts(text: string, lines: readonly { text: string }[]) {
  const starts: number[] = [];
  let index = 0;
  for (const line of lines) {
    if (index >= text.length) break;
    starts.push(index);
    index += line.text.length;
    if (!line.text.endsWith("\n") && text[index] === "\n") index++;
  }
  return starts;
}

export function atCharacter(page: number, text: string, index: number): Position {
  return index > 0 ? { page, charOffset: index, offset: index / text.length } : { page, offset: 0 };
}

export function lineAt(starts: number[], index: number) {
  let line = 0;
  while (line + 1 < starts.length && starts[line + 1] <= index) line++;
  return line;
}

// Indent is visual only: two full-width spaces are prepended and mapped back
// before reporting character starts. A stored paragraph starts at the same
// character whether indentation is enabled or not.
// Keep one break fixed at the restored character for this layout. A different
// width may otherwise put that character halfway along a line. The break
// exists only in this rendering, never in the stored text or progress.
export function MeasuredText({ text, anchor, lineHeight, indent = 0, onLines, onLayout, ...props }: TextProps & {
  text: string; anchor?: number; lineHeight: number; indent?: number; onLines?: (lines: Lines) => void;
}) {
  const ref = useRef<Text>(null);
  const [origin] = useState(() => anchor && anchor < text.length ? anchor : 0);
  const split = origin > 0 && text[origin - 1] !== "\n";
  // Full-width spaces are rendering-only; line starts are mapped back to the
  // source text before progress is recorded.
  const indentText = "\u3000\u3000".repeat(indent);
  const content = indentText + (split ? text.slice(0, origin) + "\n" + text.slice(origin) : text);
  const lastSize = useRef<string | undefined>(undefined);
  const report = (indices: number[] | undefined) => {
    if (!indices?.length || !onLines) return;
    const starts = indices.map(i => {
      let index = Math.max(0, i - indentText.length);
      // The anchor adds one rendered newline after the original character at
      // origin. Remove that synthetic character from reported offsets.
      if (split && index > origin) index--;
      return Math.max(0, index);
    });
    onLines({ starts, origin: lineAt(starts, split ? origin : 0) });
  };
  const measure = () => {
    if (!onLines) return;
    const result = browserLineStarts(ref.current, lineHeight, lastSize.current);
    if (result) {
      lastSize.current = result.size;
      report(result.starts);
    }
  };
  // Measure web text before paint. For a reverse turn this lets us record
  // the last screen even if the panel is closed as soon as the text appears.
  useLayoutEffect(() => {
    lastSize.current = undefined;
    measure();
  }, [content, lineHeight, indent]);
  return <Text {...props} ref={ref}
    onLayout={event => {
      onLayout?.(event);
      measure();
    }}
    onTextLayout={Platform.OS === "web" || !onLines ? undefined : event =>
      report(nativeLineStarts(content, event.nativeEvent.lines))}>
    {content}
  </Text>;
}
