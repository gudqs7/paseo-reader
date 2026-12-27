import { useLayoutEffect, useRef } from "react";
import type { GestureResponderEvent } from "react-native";
import type { Position } from "../shared/library";

const DOUBLE_TAP_MS = 270;
const TAP_SLOP = 12;
const SWIPE_DISTANCE = 42;
type Point = { pageX: number; pageY: number };
const close = (a: Point, b: Point, distance: number) =>
  Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY) <= distance;

export function useReadingGestures({ fullscreen, scrolling, position, toggle, next, previous }: {
  fullscreen: boolean; scrolling: boolean; position: Position;
  toggle: () => void; next: () => void; previous: () => void;
}) {
  const touch = useRef<(Point & { started: number; moved: boolean; second: boolean }) | null>(null);
  const pending = useRef<(Point & { time: number; timer: ReturnType<typeof setTimeout> }) | null>(null);
  const ignoreClickUntil = useRef(0);

  const cancelTap = () => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
  };
  useLayoutEffect(() => () => {
    cancelTap();
    touch.current = null;
  }, [fullscreen, scrolling, position.page, position.offset, position.charOffset]);

  const isSecond = (point: Point) => !!pending.current &&
    Date.now() - pending.current.time <= DOUBLE_TAP_MS && close(pending.current, point, 36);
  const tap = ({ pageX, pageY }: Point) => {
    const second = isSecond({ pageX, pageY });
    cancelTap();
    if (second) { toggle(); return; }
    // Wait until a double tap is ruled out before turning or saving a page.
    const timer = setTimeout(() => {
      pending.current = null;
      if (!scrolling) next();
    }, DOUBLE_TAP_MS);
    pending.current = { pageX, pageY, timer, time: Date.now() };
  };
  const cancelTouch = () => {
    cancelTap();
    touch.current = null;
    ignoreClickUntil.current = Date.now() + 500;
  };
  const onTouchStart = ({ nativeEvent: event }: GestureResponderEvent) => {
    if (event.touches.length !== 1) { cancelTouch(); return; }
    const point = event.touches[0];
    const second = isSecond(point);
    cancelTap();
    touch.current = { pageX: point.pageX, pageY: point.pageY, started: Date.now(), moved: false, second };
  };
  const onTouchMove = ({ nativeEvent: event }: GestureResponderEvent) => {
    if (event.touches.length !== 1) { cancelTouch(); return; }
    const start = touch.current;
    if (start && !close(start, event.touches[0], TAP_SLOP)) start.moved = true;
  };
  const onTouchEnd = ({ nativeEvent: event }: GestureResponderEvent) => {
    const start = touch.current;
    const end = event.changedTouches[0];
    cancelTouch();
    if (!start || !end || event.touches.length) return;
    if (!start.moved && close(start, end, TAP_SLOP)) {
      if (Date.now() - start.started > 400) return;
      if (start.second) toggle();
      else tap(end);
      return;
    }
    if (!fullscreen) return;
    const dx = end.pageX - start.pageX;
    const dy = end.pageY - start.pageY;
    // Let a vertical drag keep its ordinary meaning inside ScrollView.
    const horizontal = Math.abs(dx) > Math.abs(dy) * 1.2;
    const vertical = !scrolling && Math.abs(dy) > Math.abs(dx) * 1.2;
    const delta = horizontal ? dx : vertical ? dy : 0;
    if (delta <= -SWIPE_DISTANCE) next();
    else if (delta >= SWIPE_DISTANCE) previous();
  };
  const click = (point: Point & { pointerType?: string }) => {
    // Native Pressable and mobile browsers may emit a click after a touch.
    if (point.pointerType !== "touch" && !touch.current && Date.now() >= ignoreClickUntil.current) tap(point);
  };
  return {
    handlers: { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel: cancelTouch },
    secondTouch: () => !!touch.current?.second,
    click,
  };
}
