import { RGBA } from "@opentui/core";
import type { SidebarAgent } from "./sidebar-model";

export type SidebarColor = string | RGBA;

function normalizeColor(value: unknown): SidebarColor | undefined {
  if (typeof value === "string" && value.startsWith("#")) return value;
  if (!value || typeof value !== "object") return undefined;
  const buffer = (value as { buffer?: unknown }).buffer;
  if (buffer && typeof buffer === "object" && "length" in buffer &&
    typeof (buffer as { length: unknown }).length === "number") {
    try {
      const channels = Array.from(buffer as ArrayLike<number>).slice(0, 4);
      if (channels.length === 4 && channels.every(Number.isFinite)) {
        return RGBA.fromArray(Uint16Array.from(channels));
      }
    } catch {
      // Fall through to the public toInts representation.
    }
  }
  const toInts = (value as { toInts?: unknown }).toInts;
  if (typeof toInts !== "function") return undefined;
  try {
    const channels = toInts.call(value) as unknown;
    if (!Array.isArray(channels) || channels.length < 3 ||
      !channels.slice(0, 4).every((channel) => typeof channel === "number" && Number.isFinite(channel))) {
      return undefined;
    }
    const [red, green, blue, alpha = 255] = channels as number[];
    return RGBA.fromInts(red, green, blue, alpha);
  } catch {
    return undefined;
  }
}

function colorAt400(scale: unknown): SidebarColor | undefined {
  if (!scale || typeof scale !== "object") return undefined;
  return normalizeColor((scale as Record<string | number, unknown>)[400]);
}

function rgba(color: SidebarColor): RGBA {
  return typeof color === "string" ? RGBA.fromHex(color) : color;
}

/** Reproduces the public theme's categorical-400 palette used for agent colors. */
export function categoricalAgentPalette(categorical: unknown): SidebarColor[] {
  if (!Array.isArray(categorical)) return [];
  const palette: SidebarColor[] = [];
  for (const scale of categorical) {
    const color = colorAt400(scale);
    if (!color) continue;
    let duplicate = false;
    try {
      const candidate = rgba(color);
      duplicate = palette.some((existing) => rgba(existing).equals(candidate));
    } catch {
      continue;
    }
    if (!duplicate) palette.push(color);
  }
  return palette;
}

export function configuredAgentColor(value: string | undefined): value is string {
  return !!value && value.startsWith("#");
}

/** Mirrors OMO-Slim's explicit-color, roster-index, then muted fallback order. */
export function resolveAgentColor(
  agentID: string | undefined,
  roster: readonly SidebarAgent[],
  palette: readonly SidebarColor[],
  muted: SidebarColor,
): SidebarColor {
  const configured = roster.find((agent) => agent.id === agentID)?.color;
  if (configuredAgentColor(configured)) return configured;

  const visibleRoster = roster.filter((agent) => !agent.hidden);
  const index = visibleRoster.findIndex((agent) => agent.id === agentID);
  if (roster.length && palette.length) {
    return palette[Math.max(index, 0) % palette.length];
  }
  return configuredAgentColor(configured) ? configured : muted;
}

function findThemeColor(
  theme: unknown,
  paths: readonly (readonly (string | number)[])[],
): SidebarColor | undefined {
  for (const path of paths) {
    let value: unknown = theme;
    for (const key of path) {
      if (!value || typeof value !== "object") {
        value = undefined;
        break;
      }
      value = (value as Record<string | number, unknown>)[key];
    }
    const normalized = normalizeColor(value);
    if (normalized) return normalized;
  }
  return undefined;
}

export function themeColor(
  theme: unknown,
  paths: readonly (readonly (string | number)[])[],
  fallback: SidebarColor,
): SidebarColor {
  return findThemeColor(theme, paths) ?? fallback;
}

export function resolveHoverBackground(theme: unknown): SidebarColor {
  try {
    const hover = findThemeColor(theme, [["hover"]]);
    if (hover && (typeof hover === "string" ? RGBA.fromHex(hover) : hover).a > 0) return hover;
    const background = findThemeColor(theme, [["background", "base"], ["background", "default"], ["background"]]) ??
      RGBA.fromHex("#111111");
    const text = findThemeColor(theme, [["text", "base"], ["text", "default"], ["text"]]) ??
      RGBA.fromHex("#ffffff");
    const bg = typeof background === "string" ? RGBA.fromHex(background) : background;
    const fg = typeof text === "string" ? RGBA.fromHex(text) : text;
    return RGBA.fromValues(
      bg.r * 0.82 + fg.r * 0.18,
      bg.g * 0.82 + fg.g * 0.18,
      bg.b * 0.82 + fg.b * 0.18,
      1,
    );
  } catch {
    return "#2a2a2a";
  }
}
