// Native test adapter. The renderer is Chromium, but the plugin gets the
// native Text event with line strings instead of access to DOM ranges.
import { forwardRef, useLayoutEffect, useRef } from "react";
import { Animated as WebAnimated, Text as WebText } from "react-native-web";
export * from "react-native-web";
export const Platform = { OS: "ios" };
// Emulate a native view that retains its last driver-written transform when
// React replaces an Animated.Value with an unchanged static zero.
export const Animated = {
  ...WebAnimated,
  timing(value, config) {
    // Sample the configured motion at a few display intervals. This checks
    // the curve, not the actual refresh rate of a physical phone.
    if (window.motionProfiles) window.motionProfiles.push({
      native: config.useNativeDriver,
      duration: config.duration,
      curves: [60, 90, 120].map(rate => {
        const steps = Math.round(config.duration * rate / 1000);
        return Array.from({ length: steps + 1 }, (_, index) => config.easing(index / steps));
      }),
    });
    return WebAnimated.timing(value, config);
  },
  View: forwardRef(function AnimatedView({ style, ...props }, ref) {
    const driver = useRef(null);
    if (window.retainNativeTranslation && props.testID === "page-track") {
      const x = style.transform[0].translateX;
      if (x && typeof x === "object") driver.current = x;
      else if (driver.current) style = { ...style, transform: [{ translateX: driver.current }] };
    }
    return <WebAnimated.View {...props} ref={ref} style={style} />;
  }),
};
const listeners = new Set();
export const AppState = {
  currentState: "active",
  addEventListener(name, callback) {
    listeners.add(callback);
    window.changeAppState = state => {
      AppState.currentState = state;
      for (const listener of listeners) listener(state);
    };
    window.resumeReader = () => window.changeAppState("active");
    return { remove() {
      listeners.delete(callback);
      if (!listeners.size) {
        delete window.resumeReader;
        delete window.changeAppState;
      }
    } };
  },
};

export const Text = forwardRef(function Text({ onTextLayout, children, ...props }, ref) {
  const measured = useRef(null);
  useLayoutEffect(() => {
    if (!onTextLayout) return;
    const element = measured.current;
    const node = element.firstChild;
    const range = document.createRange();
    const lines = [];
    let start = 0;
    let previousY = null;
    for (let i = 0; i < node.length; i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const rect = range.getBoundingClientRect();
      const y = (rect.top + rect.bottom) / 2;
      if (previousY !== null && Math.abs(y - previousY) > 12) {
        lines.push({ text: node.data.slice(start, i) });
        start = i;
      }
      previousY = y;
    }
    lines.push({ text: node.data.slice(start) });
    onTextLayout({ nativeEvent: { lines } });
  }, [children, !!onTextLayout]);
  return <WebText {...props} ref={onTextLayout ? measured : ref}>{children}</WebText>;
});
