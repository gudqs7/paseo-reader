import type { ReactNode } from "react";
import { Modal, Platform, Pressable, SafeAreaView, StatusBar, Text, View } from "react-native";
import type { Colors } from "./ui";

export function FullscreenReader({ children, colors, onClose }: {
  children: ReactNode; colors: Colors; onClose: () => void;
}) {
  // The native modal covers the host workspace, including its panel tabs.
  // Keep controls inside the safe area while the background reaches the edges.
  const Surface = SafeAreaView ?? View;
  return <Modal visible animationType="none" presentationStyle="fullScreen"
    supportedOrientations={["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]}
    onRequestClose={onClose}>
    {Platform.OS !== "web" && <StatusBar hidden />}
    <Surface testID="reader-fullscreen" style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {children}
    </Surface>
  </Modal>;
}

export type FullscreenActions = {
  directory: () => void; settings: () => void; exit: () => void;
  notice?: string;
};

export function FullscreenBar({ colors: c, actions, previous, next, first, last, progress }: {
  colors: Colors; actions: FullscreenActions; previous: () => void; next: () => void;
  first: boolean; last: boolean; progress: string;
}) {
  const control = (label: string, action: () => void, symbol?: string, disabled = false) =>
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
      disabled={disabled} onPress={action}
      style={({ pressed }) => ({ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center",
        paddingHorizontal: 6, borderRadius: 6, backgroundColor: pressed ? c.surface2 : c.surface0, opacity: disabled ? 0.35 : 1 })}>
      <Text numberOfLines={1} maxFontSizeMultiplier={1.15} style={{ color: c.foreground, fontSize: symbol ? 26 : 14 }}>{symbol ?? label}</Text>
    </Pressable>;
  return <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between",
    borderTopWidth: 1, borderColor: c.border, paddingHorizontal: 6, paddingBottom: Platform.OS === "android" ? 8 : 0 }}>
    {control("上一页", previous, "‹", first)}
    <Text numberOfLines={1} style={{ fontSize: 12, color: c.foregroundMuted, flexShrink: 1 }}>{actions.notice ?? progress}</Text>
    {control("下一页", next, "›", last)}
    {control("目录", actions.directory)}
    {control("排版", actions.settings)}
    {control("退出全屏", actions.exit)}
  </View>;
}
