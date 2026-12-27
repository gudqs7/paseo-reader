import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import { mobileBrowserScreen } from "./web";

const IDLE_MS = 10 * 60 * 1000;
let sequence = 0;

type ScreenLease = { released?: boolean; release(): Promise<unknown> };
export type ScreenDriver = {
  acquire(): Promise<ScreenLease>;
  observe(listener: (foreground: boolean) => void): () => void;
};

type NativeScreen = {
  activate(tag: string): Promise<unknown>;
  deactivate(tag: string): Promise<unknown>;
};

// Paseo bundles expo-keep-awake in its mobile app. It is not a plugin import,
// so look for the registered Expo module and tolerate builds without it.
function phoneScreen(): ScreenDriver | null | undefined {
  if (Platform.OS === "web") return mobileBrowserScreen();
  if (Platform.OS !== "ios" && Platform.OS !== "android") return undefined;
  try {
    const runtime = globalThis as typeof globalThis & { expo?: { modules?: { ExpoKeepAwake?: NativeScreen } } };
    const native = runtime.expo?.modules?.ExpoKeepAwake;
    if (!native || typeof native.activate !== "function" || typeof native.deactivate !== "function"
      || typeof AppState?.addEventListener !== "function") return null;
    return {
      async acquire() {
        // Separate tags keep late cleanup from unlocking another reader or voice session.
        const tag = `novel-reader-${Date.now()}-${++sequence}`;
        await native.activate(tag);
        return { release: () => native.deactivate(tag) };
      },
      observe(listener) {
        const subscription = AppState.addEventListener("change", state => listener(state === "active"));
        listener(AppState.currentState == null || AppState.currentState === "active");
        return () => subscription.remove();
      },
    };
  } catch { return null; }
}

async function release(lease: ScreenLease) {
  try { await lease.release(); } catch { /* The OS may already have released it. */ }
}

export function useReadingScreen(enabled: boolean) {
  const [driver] = useState(phoneScreen);
  const [failed, setFailed] = useState(false);
  const activity = useRef<(() => void) | null>(null);
  const touch = useCallback(() => activity.current?.(), []);

  useEffect(() => {
    if (!enabled || !driver) return;
    let foreground = false;
    let retryAfter = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: { lease?: ScreenLease } | undefined;
    const stop = () => {
      clearTimeout(timer);
      const lease = current?.lease;
      current = undefined;
      if (lease) void release(lease);
    };
    const renew = () => {
      if (!foreground) return;
      clearTimeout(timer);
      timer = setTimeout(stop, IDLE_MS);
      if ((current && !current.lease?.released) || Date.now() < retryAfter) return;
      const attempt: { lease?: ScreenLease } = {};
      current = attempt;
      void driver.acquire().then(lease => {
        // An acquisition can finish after backgrounding, timeout or unmount.
        if (current !== attempt) return release(lease);
        attempt.lease = lease;
        setFailed(false);
      }, () => {
        if (current !== attempt) return;
        current = undefined;
        // A denied lock must not trigger another request per scroll event.
        retryAfter = Date.now() + 5_000;
        setFailed(true);
      });
    };
    activity.current = renew;
    const unwatch = driver.observe(active => {
      if (foreground === active) return;
      foreground = active;
      if (active) { retryAfter = 0; renew(); }
      else stop();
    });
    return () => {
      activity.current = null;
      foreground = false;
      stop();
      unwatch();
    };
  }, [enabled, driver]);

  return { touch, mobile: driver !== undefined, available: !!driver, failed };
}
