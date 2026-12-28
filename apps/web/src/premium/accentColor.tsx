import { useLayoutEffect, type CSSProperties, type ReactElement } from "react";
import { useAppData } from "../appData";
import { defaultAccentColor, defaultAccentTextColor, type AccentTextColor, type AppTheme } from "../types/account";
import {
  accentForeground, darkenAccentForLightTheme, mapChannels, parseHexColorChannels, scaleColorChannels, type RgbChannels,
} from "./lightThemeAccent";
import { useStylePreview } from "./styleSettings";
import { useAccountTheme } from "./theme";

export const accentPresets = [
  { name: "default", color: defaultAccentColor },
  { name: "blue", color: "#4D8DFF" },
  { name: "purple", color: "#A78BFA" },
  { name: "pink", color: "#F472B6" },
  { name: "teal", color: "#2DD4BF" },
  { name: "gold", color: "#EAB308" },
] as const;

/** The shade of an accent color shown in a theme; the saved color itself never changes. */
export function displayedAccentColor(color: string, theme: AppTheme): string {
  return theme === "light" ? darkenAccentForLightTheme(color) : color;
}

type AccentColors = Readonly<{
  displayedColor: string;
  channels: RgbChannels;
  hoverChannels: RgbChannels;
  foreground: ReturnType<typeof accentForeground>;
  hoverForeground: ReturnType<typeof accentForeground>;
  lowContrast: boolean;
}>;

export function resolveAccentColors(color: string, textColor: AccentTextColor, theme: AppTheme): AccentColors {
  const displayedColor = displayedAccentColor(color, theme);
  const channels = parseHexColorChannels(displayedColor);
  // Hover moves away from the page: lighter on Dark, darker on Light.
  const hoverChannels = theme === "light"
    ? scaleColorChannels(channels, 0.88)
    : color === defaultAccentColor
      ? parseHexColorChannels("#FF7A3D")
      : mapChannels(channels, (channel) => Math.round(channel + (255 - channel) * 0.12));
  const foreground = accentForeground(channels, textColor);
  const hoverForeground = accentForeground(hoverChannels, textColor);
  return {
    displayedColor, channels, hoverChannels, foreground, hoverForeground,
    lowContrast: Math.min(foreground.contrast, hoverForeground.contrast) < 4.5,
  };
}

export function useAccountAccentColor(): AccentColors & Readonly<{
  selectedColor: string;
  effectiveColor: string;
  effectiveTextColor: AccentTextColor;
  canCustomize: boolean;
}> {
  const session = useAppData().session;
  const selectedColor = session?.preferences.accentColor ?? defaultAccentColor;
  const { active } = useStylePreview();
  const { effectiveTheme, canCustomize } = useAccountTheme();
  const effectiveColor = canCustomize ? selectedColor : active?.changes.accent_color ?? defaultAccentColor;
  const effectiveTextColor = (canCustomize ? session?.preferences.accentTextColor : active?.changes.accent_text_color)
    ?? defaultAccentTextColor;
  return {
    selectedColor, effectiveColor, effectiveTextColor, canCustomize,
    ...resolveAccentColors(effectiveColor, effectiveTextColor, effectiveTheme),
  };
}

export function usePurchaseColors(): CSSProperties {
  const { channels, hoverChannels } = useAccountAccentColor();
  return {
    "--purchase-text": accentForeground(channels, "automatic").color,
    "--purchase-hover-text": accentForeground(hoverChannels, "automatic").color,
  } as CSSProperties;
}

export function AccountAccentTheme(): ReactElement | null {
  const { displayedColor, channels, hoverChannels, foreground, hoverForeground } = useAccountAccentColor();
  const rgb = channels.join(", ");
  const hoverColor = `rgb(${hoverChannels.join(", ")})`;
  const text = foreground.color;
  const hoverText = hoverForeground.color;
  useLayoutEffect(() => {
    const style = document.documentElement.style;
    style.setProperty("--accent", displayedColor);
    style.setProperty("--accent-rgb", rgb);
    style.setProperty("--accent-strong", hoverColor);
    style.setProperty("--on-accent", text);
    style.setProperty("--on-accent-strong", hoverText);
    return (): void => {
      style.removeProperty("--accent");
      style.removeProperty("--accent-rgb");
      style.removeProperty("--accent-strong");
      style.removeProperty("--on-accent");
      style.removeProperty("--on-accent-strong");
    };
  }, [displayedColor, rgb, hoverColor, text, hoverText]);
  return null;
}
