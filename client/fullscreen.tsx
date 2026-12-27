import type { ReactNode } from "react";
import { Modal, Platform, SafeAreaView, StatusBar, Text, View } from "react-native";
import type { Colors } from "./ui";

export function FullscreenReader({ children, colors, onClose }: {
  children: ReactNode; colors: Colors; onClose: () => void;
}) {
  // The native modal covers the host workspace, including its panel tabs.
  // Keep the reading area inside the safe area while the background reaches the edges.
  const Surface = SafeAreaView ?? View;
  return <Modal visible animationType="none" presentationStyle="fullScreen"
    supportedOrientations={["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]}
    onRequestClose={onClose}>
    {Platform.OS !== "web" && <StatusBar hidden />}
    <Surface testID="reader-fullscreen" onAccessibilityEscape={onClose} style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {children}
    </Surface>
  </Modal>;
}

export function FullscreenProgress({ page, offset, total, colors }: {
  page: number; offset: number; total: number; colors: Colors;
}) {
  const value = Math.min(100, 100 * (page + offset) / Math.max(1, total));
  return <View pointerEvents="none" style={{ position: "absolute", right: 16, bottom: 5 }}>
    <Text testID="fullscreen-progress" maxFontSizeMultiplier={1.2}
      style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 16, fontVariant: ["tabular-nums"] }}>
      {value.toFixed(2)}%
    </Text>
  </View>;
}
