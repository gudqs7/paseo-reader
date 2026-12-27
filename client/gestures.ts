import { useCallback, useLayoutEffect, useRef } from "react";
import type { GestureResponderEvent } from "react-native";
import type { Position } from "../shared/library";
import type { Direction, usePageSlide } from "./slide";

const DOUBLE_TAP_MS = 270;
const SHOW_TAP_MS = 65;
const TAP_SLOP = 12;
const SWIPE_DISTANCE = 42;
type Point = { pageX: number; pageY: number };
type Contact = Point & { started: number; moved: boolean; second: boolean; axis?: "x" | "y"; heldX?: number };
const close = (a: Point, b: Point, distance: number) =>
  Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY) <= distance;

// Select an axis once the direction is clear. Natural vertical drift must
// not make a partially exposed page snap back and reappear mid-gesture.
function lockAxis(contact: Contact, dx: number, dy: number) {
  if (!contact.axis) {
    if (Math.abs(dx) > Math.abs(dy) * 1.2) contact.axis = "x";
    else if (Math.abs(dy) > Math.abs(dx) * 1.2) contact.axis = "y";
  }
  return contact.axis;
}

export function useReadingGestures({ fullscreen, scrolling, position, toggle, next, previous, blocked, previewTap, confirmTap, slide }: {
  fullscreen: boolean; scrolling: boolean; position: Position & { tentative?: boolean };
  toggle: () => void; next: () => boolean; previous: () => boolean; blocked: boolean;
  previewTap: () => void; confirmTap: () => void; slide: ReturnType<typeof usePageSlide>;
}) {
  const touch = useRef<Contact | null>(null);
  const swipes = useRef<Direction[]>([]);
  const pending = useRef<(Point & { time: number; timer: ReturnType<typeof setTimeout>;
    preview?: ReturnType<typeof setTimeout> }) | null>(null);
  const ignoreClickUntil = useRef(0);

  const cancelTap = () => {
    if (pending.current) {
      clearTimeout(pending.current.timer);
      clearTimeout(pending.current.preview);
    }
    pending.current = null;
  };
  useLayoutEffect(() => cancelTap, []);
  useLayoutEffect(() => {
    if (position.tentative) return;
    cancelTap();
  }, [fullscreen, scrolling, position.page, position.offset, position.charOffset]);

  // Keep directions, never callbacks tied to the previous screen's layout.
  // Each successful turn must render before the next destination is known.
  const busy = () => blocked || slide.settling.current;
  useLayoutEffect(() => {
    if (!fullscreen || busy()) return;
    const resume = () => {
      while (swipes.current.length) {
        const turn = swipes.current.shift() === 1 ? next : previous;
        if (turn()) return;
      }
      const contact = touch.current;
      if (contact?.heldX !== undefined) {
        slide.move(contact.heldX);
        contact.heldX = undefined;
      }
    };
    if (!swipes.current.length) return resume();
    // Avoid recursively flushing a long network backlog in one layout pass.
    const frame = requestAnimationFrame(resume);
    return () => cancelAnimationFrame(frame);
  });

  const isSecond = (point: Point) => !!pending.current &&
    Date.now() - pending.current.time <= DOUBLE_TAP_MS && close(pending.current, point, 36);
  const tap = ({ pageX, pageY }: Point) => {
    const second = isSecond({ pageX, pageY });
    cancelTap();
    if (second) { toggle(); return; }
    // Show the new text quickly, but keep the saved position untouched
    // until we know the tap wasn't the first half of a double tap.
    const preview = scrolling ? undefined : setTimeout(previewTap, SHOW_TAP_MS);
    const timer = setTimeout(() => {
      pending.current = null;
      if (!scrolling) confirmTap();
    }, DOUBLE_TAP_MS);
    pending.current = { pageX, pageY, timer, preview, time: Date.now() };
  };
  const cancelTouch = () => {
    cancelTap();
    confirmTap();
    slide.finish();
    touch.current = null;
    ignoreClickUntil.current = Date.now() + 500;
  };
  const onTouchStart = ({ nativeEvent: event }: GestureResponderEvent) => {
    if (event.touches.length !== 1) { cancelTouch(); return; }
    if (fullscreen) slide.interrupt();
    const point = event.touches[0];
    const second = isSecond(point);
    if (pending.current && !second) confirmTap();
    cancelTap();
    touch.current = { pageX: point.pageX, pageY: point.pageY, started: Date.now(), moved: false, second };
  };
  const onTouchMove = ({ nativeEvent: event }: GestureResponderEvent) => {
    if (event.touches.length !== 1) { cancelTouch(); return; }
    const start = touch.current;
    const point = event.touches[0];
    if (!start || (!start.moved && close(start, point, TAP_SLOP))) return;
    start.moved = true;
    if (fullscreen) {
      const dx = point.pageX - start.pageX;
      const dy = point.pageY - start.pageY;
      if (lockAxis(start, dx, dy) === "x") {
        if (busy() || swipes.current.length) start.heldX = dx;
        else slide.move(dx);
      }
    }
  };
  const onTouchEnd = ({ nativeEvent: event }: GestureResponderEvent) => {
    const start = touch.current;
    const end = event.changedTouches[0];
    touch.current = null;
    ignoreClickUntil.current = Date.now() + 500;
    if (!start || !end || event.touches.length) { cancelTouch(); return; }
    if (!start.moved && close(start, end, TAP_SLOP)) {
      if (Date.now() - start.started > 400) { confirmTap(); return; }
      if (start.second) toggle();
      else tap(end);
      return;
    }
    if (start.second) confirmTap();
    if (!fullscreen) return;
    const dx = end.pageX - start.pageX;
    const dy = end.pageY - start.pageY;
    // Let a vertical drag keep its ordinary meaning inside ScrollView.
    const axis = lockAxis(start, dx, dy);
    if (busy() || swipes.current.length) {
      const delta = axis === "x" ? dx : !scrolling && axis === "y" ? dy : 0;
      if (Math.abs(delta) >= SWIPE_DISTANCE) swipes.current.push(delta < 0 ? 1 : -1);
      return;
    }
    if (axis === "x") {
      slide.move(dx);
      slide.finish(Math.abs(dx) >= SWIPE_DISTANCE ? dx < 0 ? next : previous : undefined);
    } else {
      slide.finish();
      if (!scrolling && axis === "y" && Math.abs(dy) >= SWIPE_DISTANCE) (dy < 0 ? next : previous)();
    }
  };
  const click = (point: Point & { pointerType?: string; changedTouches?: ArrayLike<unknown> }) => {
    // Real touches are handled exclusively by onTouchEnd. Only mouse and
    // accessibility activation should use Pressable's click fallback.
    if (point.pointerType === "touch" || point.changedTouches?.length || touch.current
      || slide.settling.current || Date.now() < ignoreClickUntil.current) return;
    tap(point);
  };
  const suppressClick = useCallback(() => !!touch.current?.second || touch.current?.axis === "x", []);
  return {
    handlers: { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel: cancelTouch },
    suppressClick,
    click,
  };
}
