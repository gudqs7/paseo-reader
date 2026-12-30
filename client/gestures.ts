import { useCallback, useLayoutEffect, useRef } from "react";
import type { GestureResponderEvent, View } from "react-native";
import type { Position } from "../shared/library";
import type { Direction, usePageSlide } from "./slide";

const DOUBLE_TAP_MS = 270;
const SHOW_TAP_MS = 65;
export const TAP_SLOP = 7;
const SETTINGS_RADIUS = 44;
const REVERSE_DISTANCE = 6;
export const FULLSCREEN_HOLD_MS = 500;
type Point = { pageX: number; pageY: number };
type Contact = Point & { started: number; moved: boolean; second: boolean; axis?: "x" | "y"; heldX?: number;
  extreme: number; intent?: Direction };
const close = (a: Point, b: Point, distance: number) =>
  Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY) <= distance;

function trackMovement(contact: Contact, dx: number, dy: number, scrolling: boolean) {
  contact.axis ??= Math.abs(dy) > Math.abs(dx) * 1.2 ? "y" : "x";
  // An upward stroke can curve into either preview. Keep nearly vertical
  // swipes going forward until a clear lateral component appears.
  const diagonal = !scrolling && (dy < 0 || (dx > 0 && dy > 0));
  if (diagonal && Math.abs(dx) * 3 >= Math.abs(dy)) contact.axis = "x";
  // Keep the preview at dx, but measure intent along the whole diagonal.
  // Easing off one axis while still moving outward isn't a reversal.
  const delta = contact.axis === "y" ? dy : diagonal ? Math.sign(dx) * Math.hypot(dx, dy) : dx;
  // Follow the latest deliberate movement, ignoring small lift-off jitter.
  // Track the extremum so several slow one-pixel moves also count as a reversal.
  const change = delta - contact.extreme;
  if (!contact.intent || Math.abs(change) >= REVERSE_DISTANCE) contact.intent = change < 0 ? 1 : -1;
  if (change * contact.intent < 0) contact.extreme = delta;
  return delta;
}

export function useReadingGestures({ fullscreen, scrolling, position, toggle, openSettings, next, previous, blocked, previewTap, confirmTap, slide }: {
  openSettings: () => void;
  fullscreen: boolean; scrolling: boolean; position: Position & { tentative?: boolean };
  toggle: () => void; next: () => boolean; previous: () => boolean; blocked: boolean;
  previewTap: () => void; confirmTap: () => void; slide: ReturnType<typeof usePageSlide>;
}) {
  const touch = useRef<Contact | null>(null);
  const hold = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelHold = () => clearTimeout(hold.current);
  useLayoutEffect(() => cancelHold, []);
  const center = useRef<Point | null>(null);
  const measureSurface = (view: View | null) => {
    view?.measure((_x, _y, width, height, pageX, pageY) => {
      center.current = { pageX: pageX + width / 2, pageY: pageY + height / 2 };
    });
  };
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
    const settings = center.current && close(center.current, { pageX, pageY }, SETTINGS_RADIUS);
    if (fullscreen) {
      if (settings) openSettings();
      else if (!scrolling && !busy()) next();
      return;
    }
    const second = isSecond({ pageX, pageY });
    cancelTap();
    if (second) { toggle(); return; }
    // Show the new text quickly, but keep the saved position untouched
    // until we know the tap wasn't the first half of a double tap.
    const preview = scrolling || settings ? undefined : setTimeout(previewTap, SHOW_TAP_MS);
    const timer = setTimeout(() => {
      pending.current = null;
      if (settings) openSettings();
      else if (!scrolling) confirmTap();
    }, DOUBLE_TAP_MS);
    pending.current = { pageX, pageY, timer, preview, time: Date.now() };
  };
  const cancelTouch = () => {
    cancelHold();
    cancelTap();
    confirmTap();
    slide.finish();
    touch.current = null;
    ignoreClickUntil.current = Date.now() + 500;
  };
  const onTouchStart = ({ nativeEvent: event }: GestureResponderEvent) => {
    cancelHold();
    if (event.touches.length !== 1) { cancelTouch(); return; }
    if (fullscreen) slide.interrupt();
    const point = event.touches[0];
    const second = isSecond(point);
    if (pending.current && !second) confirmTap();
    cancelTap();
    touch.current = { pageX: point.pageX, pageY: point.pageY, started: Date.now(), moved: false, second, extreme: 0 };
    hold.current = setTimeout(() => {
      touch.current = null;
      toggle();
    }, FULLSCREEN_HOLD_MS);
  };
  const onTouchMove = ({ nativeEvent: event }: GestureResponderEvent) => {
    if (event.touches.length !== 1) { cancelTouch(); return; }
    const start = touch.current;
    const point = event.touches[0];
    if (!start || (!start.moved && close(start, point, TAP_SLOP))) return;
    if (!start.moved) cancelHold();
    start.moved = true;
    if (fullscreen) {
      const dx = point.pageX - start.pageX;
      const dy = point.pageY - start.pageY;
      trackMovement(start, dx, dy, scrolling);
      if (start.axis === "x") {
        if (busy() || swipes.current.length) start.heldX = dx;
        else slide.move(dx);
      }
    }
  };
  const onTouchEnd = ({ nativeEvent: event }: GestureResponderEvent) => {
    cancelHold();
    const start = touch.current;
    const end = event.changedTouches[0];
    touch.current = null;
    ignoreClickUntil.current = Date.now() + 500;
    if (!start || !end || event.touches.length) { cancelTouch(); return; }
    if (!start.moved && close(start, end, TAP_SLOP)) {
      if (start.second || Date.now() - start.started >= FULLSCREEN_HOLD_MS) toggle();
      else tap(end);
      return;
    }
    if (start.second) confirmTap();
    if (!fullscreen) return;
    const dx = end.pageX - start.pageX;
    const dy = end.pageY - start.pageY;
    // Let a vertical drag keep its ordinary meaning inside ScrollView.
    const delta = trackMovement(start, dx, dy, scrolling);
    const axis = start.axis;
    if (scrolling && axis === "y") return;
    const direction = delta < 0 ? 1 : -1;
    // Count diagonal travel toward the tap threshold, but don't let drift
    // on the other axis turn a page after the finger returns to the origin.
    const travel = Math.min(Math.hypot(dx, dy), Math.SQRT2 * Math.abs(delta));
    const commit = travel > TAP_SLOP && start.intent === direction;
    if (busy() || swipes.current.length) {
      if (commit) swipes.current.push(direction);
      return;
    }
    const turn = commit ? direction === 1 ? next : previous : undefined;
    if (axis === "x") {
      slide.move(dx);
      slide.finish(turn);
    } else {
      slide.finish();
      turn?.();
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
    measureSurface,
    click,
  };
}
