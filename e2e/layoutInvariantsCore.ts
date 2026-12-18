/**
 * Pure layout geometry and WCAG dark-mode luminance rules shared by `e2e/layoutInvariants.ts`
 * and Vitest unit tests (`src/ui/layoutInvariants.test.ts`).
 */

export interface LayoutInvariantOptions {
  expectDark?: boolean;
  checkPhoneNotifyHidden?: boolean;
  allowOverflow?: boolean;
  allowMissingHeader?: boolean;
}

export interface RectSnapshot {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ControlSnapshot {
  descriptor: string;
  rect: RectSnapshot;
}

export interface OverlapViolation {
  a: ControlSnapshot;
  b: ControlSnapshot;
  overlapX: number;
  overlapY: number;
}

export interface OverlaySnapshot {
  role: string;
  descriptor: string;
  rect: RectSnapshot;
  bgColor?: string;
  textColor?: string;
}

export interface HeadSnapshot {
  h1: { text: string; rect: RectSnapshot } | null;
  bgColor?: string;
  textColor?: string;
  controls: ControlSnapshot[];
  overlappingControls: OverlapViolation[];
}

export interface PageSnapshot {
  viewportWidth: number;
  viewportHeight: number;
  docScrollWidth: number;
  overflowSamples: ControlSnapshot[];
  bodyBgColor: string;
  htmlBgColor: string;
  bodyTextColor: string;
  heads: HeadSnapshot[];
  visibleNotifyButtons: ControlSnapshot[];
  overlays: OverlaySnapshot[];
}

export const LAYOUT_THRESHOLDS = {
  /** Boxes <=0.5px are effectively invisible sub-pixel artifacts, not painted controls. */
  minBoxPx: 0.5,
  /** 1px accommodates sub-pixel DPR rounding on scrollWidth and viewport-edge buttons. */
  overflowTolerancePx: 1,
  /** 2px ignores hairline borders/focus rings on adjacent buttons without masking real overlap. */
  overlapTolerancePx: 2,
  /** 2px allows drop-shadow/border bleed on popovers and bottom sheets at viewport edges. */
  overlayBoundsTolerancePx: 2,
  /** Minimum legible title box so flex crowding can't crush a heading to a tiny sliver. */
  minHeadingWidthPx: 24,
  minHeadingHeightPx: 16,
  /** Minimum size for a rendered dialog, menu, or listbox so collapsed overlays fail. */
  minOverlayWidthPx: 48,
  minOverlayHeightPx: 24,
  /** Dark-theme canvas luminance ceiling; catches light-mode fallback without pinning exact hex values. */
  darkBgMaxLuminance: 0.25,
  /** Dark-theme body text luminance floor; catches dark-on-dark unreadable text. */
  darkFgMinLuminance: 0.5,
  /** Colors below 50% alpha are treated as see-through so transparent `body` falls back to `<html>`. */
  minOpaqueAlpha: 0.5,
} as const;

export function formatRect(r: RectSnapshot): string {
  return `[${Math.round(r.left)},${Math.round(r.top)} -> ${Math.round(r.right)},${Math.round(r.bottom)} (${Math.round(r.width)}x${Math.round(r.height)})]`;
}

function linearizeChannel(srgb: number): number {
  const c = Math.max(0, Math.min(1, srgb));
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const STRICT_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(%)?$/i;

function parseStrictNumeric(raw: string): { value: number; isPercent: boolean } | null {
  const trimmed = raw.trim();
  const m = STRICT_NUMBER.exec(trimmed);
  if (!m) return null;
  const isPercent = Boolean(m[1]);
  const value = Number(isPercent ? trimmed.slice(0, -1) : trimmed);
  return Number.isFinite(value) ? { value, isPercent } : null;
}

/**
 * Computes WCAG 2.1 relative luminance in `[0, 1]` from a computed CSS color string (`rgb()`, `rgba()`, `color(srgb ...)`).
 * Returns `null` if the color is transparent/translucent (`alpha < minAlpha`) or unparseable.
 */
export function parseCssColorLuminance(color: string, minAlpha: number = LAYOUT_THRESHOLDS.minOpaqueAlpha): number | null {
  const s = color.trim().toLowerCase();
  if (!s || s === 'transparent') return null;

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/.exec(s);
  const srgbMatch = !rgbMatch ? /^color\(\s*srgb\s+([^)]+)\s*\)$/.exec(s) : null;
  const inner = (rgbMatch?.[1] ?? srgbMatch?.[1])?.trim();
  if (!inner) return null;

  const scale = rgbMatch ? 255 : 1;
  const slashParts = inner.split('/');
  if (slashParts.length > 2) return null;
  const channelsRaw = slashParts[0].trim().split(/[\s,]+/).filter(Boolean);
  if (channelsRaw.length < 3 || channelsRaw.length > (rgbMatch && slashParts.length === 1 ? 4 : 3)) return null;

  const alphaRaw = slashParts[1] ?? (rgbMatch && channelsRaw.length === 4 ? channelsRaw[3] : undefined);
  if (alphaRaw !== undefined) {
    const parsedAlpha = parseStrictNumeric(alphaRaw);
    if (!parsedAlpha) return null;
    const alpha = parsedAlpha.isPercent ? parsedAlpha.value / 100 : parsedAlpha.value;
    if (alpha < minAlpha) return null;
  }

  const rgb: number[] = [];
  for (let i = 0; i < 3; i++) {
    const parsed = parseStrictNumeric(channelsRaw[i]);
    if (!parsed) return null;
    rgb.push(parsed.isPercent ? parsed.value / 100 : parsed.value / scale);
  }

  return 0.2126 * linearizeChannel(rgb[0]) + 0.7152 * linearizeChannel(rgb[1]) + 0.0722 * linearizeChannel(rgb[2]);
}

function checkDarkSurface(
  violations: string[],
  label: string,
  surfaceName: string,
  bgColor: string | undefined,
  textColor: string | undefined,
) {
  const T = LAYOUT_THRESHOLDS;
  if (bgColor) {
    // Only fail opaque surfaces with light backgrounds; transparent containers inherit their parent's dark canvas.
    const bgLum = parseCssColorLuminance(bgColor);
    if (bgLum !== null && bgLum >= T.darkBgMaxLuminance) {
      violations.push(
        `[${label}] ${surfaceName} has light background in dark mode (luminance=${bgLum.toFixed(4)} >= ${T.darkBgMaxLuminance}): background="${bgColor}".`,
      );
    }
  }
  if (textColor) {
    const fgLum = parseCssColorLuminance(textColor);
    if (fgLum !== null && fgLum <= T.darkFgMinLuminance) {
      violations.push(
        `[${label}] ${surfaceName} has dark text in dark mode (luminance=${fgLum.toFixed(4)} <= ${T.darkFgMinLuminance}): color="${textColor}".`,
      );
    }
  }
}

/** Evaluates all layout and dark-mode invariants against a captured DOM snapshot. */
export function collectLayoutViolations(
  snapshot: PageSnapshot,
  label: string,
  options: LayoutInvariantOptions = {},
): string[] {
  const {
    expectDark = false,
    checkPhoneNotifyHidden = false,
    allowOverflow = false,
    allowMissingHeader = false,
  } = options;
  const T = LAYOUT_THRESHOLDS;
  const violations: string[] = [];

  if (!allowOverflow && snapshot.docScrollWidth > snapshot.viewportWidth + T.overflowTolerancePx) {
    const sampleText = snapshot.overflowSamples.length
      ? ` Offenders: ${snapshot.overflowSamples.map((s) => `${s.descriptor} ${formatRect(s.rect)}`).join('; ')}`
      : '';
    violations.push(
      `[${label}] Horizontal overflow: scrollWidth=${snapshot.docScrollWidth}px > viewportWidth=${snapshot.viewportWidth}px (+${T.overflowTolerancePx}px tolerance).${sampleText}`,
    );
  }

  if (!allowMissingHeader && snapshot.heads.length === 0) {
    violations.push(`[${label}] Expected at least one visible .page__head element, found 0.`);
  }

  for (const head of snapshot.heads) {
    if (head.h1 && (head.h1.rect.width < T.minHeadingWidthPx || head.h1.rect.height < T.minHeadingHeightPx)) {
      violations.push(
        `[${label}] .page__head h1 "${head.h1.text}" is crushed: ${formatRect(head.h1.rect)} (expected width >= ${T.minHeadingWidthPx} and height >= ${T.minHeadingHeightPx}).`,
      );
    }

    for (const ctrl of head.controls) {
      if (ctrl.rect.left < -T.overflowTolerancePx || ctrl.rect.right > snapshot.viewportWidth + T.overflowTolerancePx) {
        violations.push(
          `[${label}] .page__head control exceeds viewport [0..${snapshot.viewportWidth}]: ${ctrl.descriptor} ${formatRect(ctrl.rect)}.`,
        );
      }
    }

    for (const pair of head.overlappingControls) {
      violations.push(
        `[${label}] .page__head elements overlap (${Math.round(pair.overlapX)}x${Math.round(pair.overlapY)}px): ${pair.a.descriptor} ${formatRect(pair.a.rect)} overlaps ${pair.b.descriptor} ${formatRect(pair.b.rect)}.`,
      );
    }

    if (expectDark) {
      checkDarkSurface(violations, label, '.page__head', head.bgColor, head.textColor);
    }
  }

  if (checkPhoneNotifyHidden) {
    for (const btn of snapshot.visibleNotifyButtons) {
      violations.push(
        `[${label}] .vault-notify-btn must be hidden at compact/phone widths (moved into SpaceMenu), but is visible: ${btn.descriptor} ${formatRect(btn.rect)}.`,
      );
    }
  }

  for (const overlay of snapshot.overlays) {
    if (
      overlay.rect.left < -T.overlayBoundsTolerancePx ||
      overlay.rect.right > snapshot.viewportWidth + T.overlayBoundsTolerancePx
    ) {
      violations.push(
        `[${label}] Visible [role="${overlay.role}"] overflows viewport horizontally [0..${snapshot.viewportWidth}]: ${overlay.descriptor} ${formatRect(overlay.rect)}.`,
      );
    }
    if (
      overlay.rect.top < -T.overlayBoundsTolerancePx ||
      overlay.rect.bottom > snapshot.viewportHeight + T.overlayBoundsTolerancePx
    ) {
      violations.push(
        `[${label}] Visible [role="${overlay.role}"] overflows viewport vertically [0..${snapshot.viewportHeight}]: ${overlay.descriptor} ${formatRect(overlay.rect)}.`,
      );
    }
    if (overlay.rect.width < T.minOverlayWidthPx) {
      violations.push(
        `[${label}] Visible [role="${overlay.role}"] has collapsed width (< ${T.minOverlayWidthPx}px): ${overlay.descriptor} ${formatRect(overlay.rect)}.`,
      );
    }
    if (overlay.rect.height < T.minOverlayHeightPx) {
      violations.push(
        `[${label}] Visible [role="${overlay.role}"] has collapsed height (< ${T.minOverlayHeightPx}px): ${overlay.descriptor} ${formatRect(overlay.rect)}.`,
      );
    }
    if (expectDark) {
      checkDarkSurface(violations, label, `[role="${overlay.role}"] ${overlay.descriptor}`, overlay.bgColor, overlay.textColor);
    }
  }

  if (expectDark) {
    // `body` often inherits its canvas color from `<html>` with a transparent background, so fall back to `html`.
    const bgLum = parseCssColorLuminance(snapshot.bodyBgColor) ?? parseCssColorLuminance(snapshot.htmlBgColor);
    const fgLum = parseCssColorLuminance(snapshot.bodyTextColor);
    if (bgLum === null || bgLum >= T.darkBgMaxLuminance) {
      violations.push(
        `[${label}] Expected dark background (relative luminance < ${T.darkBgMaxLuminance}), got body background="${snapshot.bodyBgColor}" (html="${snapshot.htmlBgColor}", luminance=${bgLum === null ? 'unparseable' : bgLum.toFixed(4)}).`,
      );
    }
    if (fgLum === null || fgLum <= T.darkFgMinLuminance) {
      violations.push(
        `[${label}] Expected light text in dark mode (relative luminance > ${T.darkFgMinLuminance}), got body color="${snapshot.bodyTextColor}" (luminance=${fgLum === null ? 'unparseable' : fgLum.toFixed(4)}).`,
      );
    }
  }

  return violations;
}
