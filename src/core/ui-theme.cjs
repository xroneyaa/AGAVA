'use strict';
const DEFAULT_THEME = Object.freeze({
  background: '#0b0b0d', sidebar: '#121215', panel: '#141418', foreground: '#f4f4f6',
  muted: '#9a9aa4', line: '#27272c', accent: '#2563eb', onAccent: '#ffffff',
  font: '"Segoe WPC", "Segoe UI", system-ui, sans-serif',
});
function color(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^#[0-9a-f]{6}$/i.test(text)) return text;
  if (/^#[0-9a-f]{3}$/i.test(text)) return '#' + [...text.slice(1)].map(c => c + c).join('');
  const m = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d*(?:\.\d+)?))?\s*\)$/i.exec(text);
  if (!m || (m[4] !== undefined && Number(m[4]) < 0.95)) return null;
  const rgb = m.slice(1, 4).map(Number);
  return rgb.every(c => c >= 0 && c <= 255) ? '#' + rgb.map(c => Math.round(c).toString(16).padStart(2, '0')).join('') : null;
}
function luminance(hex) {
  return [1,3,5].map(i => parseInt(hex.slice(i, i+2), 16) / 255)
    .map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4)
    .reduce((sum, c, i) => sum + c * [.2126,.7152,.0722][i], 0);
}
function hexToRgb(hex) {
  return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
}
function rgbToHex(rgb) {
  return '#' + rgb.map(c => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0')).join('');
}
function mixHex(a, b, amount) {
  const ra = hexToRgb(a);
  const rb = hexToRgb(b);
  return rgbToHex(ra.map((v, i) => v + (rb[i] - v) * amount));
}
function rgbaFromHex(hex, alpha) {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
function contrast(a, b) { const x = luminance(a), y = luminance(b); return (Math.max(x,y)+.05)/(Math.min(x,y)+.05); }
function normalizeIdeTheme(input = {}) {
  if (!input || typeof input !== 'object') input = {};
  const t = {};
  for (const key of ['background','sidebar','panel','foreground','muted','line','accent','onAccent']) t[key] = color(input[key]) || DEFAULT_THEME[key];
  const rawInputBg = color(input.input);
  const rawButtonBg = color(input.button);
  const rawLink = color(input.link);
  const rawSelection = color(input.selection);
  const light = luminance(t.background) > .45;
  const surfaces = () => [t.background, t.sidebar, t.panel];
  const surfaceDistance = (a, b) => Math.abs(luminance(a) - luminance(b));
  if (!color(input.sidebar) || (input.sidebar && surfaceDistance(t.background, t.sidebar) < .001)) {
    t.sidebar = light ? mixHex(t.background, '#000000', 0.04) : mixHex(t.background, '#ffffff', 0.03);
  }
  if (!color(input.panel) || (input.panel && surfaceDistance(t.background, t.panel) < .001)) {
    t.panel = light ? mixHex(t.background, '#ffffff', 0.5) : mixHex(t.background, '#ffffff', 0.05);
  }
  const readable = c => surfaces().every(bg => contrast(c, bg) >= 4.5);
  if (!readable(t.foreground)) {
    t.foreground = light ? '#202020' : '#f4f4f6';
    if (!readable(t.foreground)) { t.sidebar = light ? '#f3f3f3' : '#121215'; t.panel = light ? '#ffffff' : '#141418'; }
  }
  if (surfaces().some(bg => contrast(t.muted, bg) < 3)) t.muted = light ? '#595959' : '#b0b0b8';
  if (surfaces().some(bg => contrast(t.muted,bg) < 3)) t.muted = t.foreground;
  if (contrast(t.onAccent, t.accent) < 4.5) t.onAccent = contrast('#ffffff',t.accent) >= contrast('#111111',t.accent) ? '#ffffff' : '#111111';
  t.input = rawInputBg && Math.abs(luminance(rawInputBg) - luminance(t.panel)) < 0.3 ? rawInputBg : (light ? mixHex(t.background, '#000000', 0.02) : mixHex(t.background, '#ffffff', 0.035));
  t.button = rawButtonBg && contrast(t.foreground, rawButtonBg) >= 4 ? rawButtonBg : t.panel;
  t.buttonHover = light ? mixHex(t.button, '#000000', 0.06) : mixHex(t.button, '#ffffff', 0.08);
  t.selection = rawSelection && contrast(t.foreground, rawSelection) >= 3.5 ? rawSelection : mixHex(t.sidebar, t.accent, light ? 0.14 : 0.22);
  t.accentHover = light ? mixHex(t.accent, '#000000', 0.12) : mixHex(t.accent, '#ffffff', 0.14);
  t.accentOutline = rgbaFromHex(t.accent, 0.55);
  t.link = rawLink && contrast(rawLink, t.background) >= 3 ? rawLink : (contrast(t.accent, t.background) >= 3 ? t.accent : mixHex(t.accent, light ? '#000000' : '#ffffff', 0.25));
  t.lineMuted = rgbaFromHex(t.foreground, light ? 0.08 : 0.06);
  t.outline = rgbaFromHex(t.foreground, light ? 0.16 : 0.14);
  t.outlineStrong = rgbaFromHex(t.foreground, light ? 0.28 : 0.24);
  t.font = typeof input.font === 'string' && input.font.length <= 240 && !/[;{}<>\\]|url\(/i.test(input.font) && input.font.trim() ? input.font : DEFAULT_THEME.font;
  t.colorScheme = light ? 'light' : 'dark';
  return t;
}
function sanitizeTriggerRect(rect) {
  if (!rect || !['x','y','width','height'].every(k => Number.isFinite(rect[k]) && Math.abs(rect[k]) <= 100000) || rect.width < 0 || rect.height < 0) return null;
  return Object.fromEntries(['x','y','width','height'].map(k => [k, rect[k]]));
}
function snapshotIdeTheme() {
  const root = getComputedStyle(document.documentElement), body = getComputedStyle(document.body);
  const style = selectors => { const node = document.querySelector(selectors); return node ? getComputedStyle(node) : null; };
  const sidebar = style('[aria-label="Sidebar"], [role="navigation"][aria-label], [data-testid="sidebar"], .sidebar, .part.sidebar, [class*="bg-sidebar"], [class*="bg-surface-sidebar"]');
  const panel = style('[role="dialog"], .settings-editor, .monaco-editor-background, [class*="bg-card"], [class*="bg-popover"]');
  const input = style('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea, select');
  const button = style('button.primary, .monaco-button:not(.secondary), button[class*="bg-primary"], button[data-variant="primary"]');
  const secondaryBtn = style('button.secondary, button[class*="bg-secondary"]');
  const link = style('a[href]');
  const pickVar = (...names) => {
    for (const name of names) {
      const value = root.getPropertyValue(name).trim() || body.getPropertyValue(name).trim();
      if (value) return value;
    }
    return '';
  };
  const nonTransparent = value => {
    if (!value || value === 'transparent' || value === 'rgba(0, 0, 0, 0)') return '';
    return value;
  };
  return {
    background: pickVar('--vscode-editor-background', '--background', '--color-background') || nonTransparent(body.backgroundColor),
    sidebar: nonTransparent(sidebar?.backgroundColor) || pickVar('--vscode-sideBar-background', '--sidebar', '--sidebar-background', '--color-sidebar'),
    panel: nonTransparent(panel?.backgroundColor) || pickVar('--vscode-editorWidget-background', '--card', '--popover', '--color-card'),
    input: pickVar('--vscode-input-background', '--input', '--color-input') || nonTransparent(input?.backgroundColor),
    button: pickVar('--vscode-button-secondaryBackground', '--secondary', '--color-secondary') || nonTransparent(secondaryBtn?.backgroundColor),
    selection: pickVar('--vscode-list-activeSelectionBackground', '--vscode-list-inactiveSelectionBackground', '--sidebar-accent'),
    foreground: pickVar('--vscode-foreground', '--foreground', '--color-foreground') || body.color,
    muted: pickVar('--vscode-descriptionForeground', '--muted-foreground', '--color-muted-foreground'),
    line: pickVar('--vscode-widget-border', '--vscode-panel-border', '--border', '--color-border') || nonTransparent(sidebar?.borderRightColor),
    accent: pickVar('--vscode-button-background', '--vscode-focusBorder', '--primary', '--ring', '--color-primary') || nonTransparent(button?.backgroundColor) || nonTransparent(link?.color),
    onAccent: pickVar('--vscode-button-foreground', '--primary-foreground', '--color-primary-foreground') || button?.color,
    link: pickVar('--vscode-textLink-foreground', '--link'),
    font: body.fontFamily,
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
  };
}
const themeSnapshotScript = '(' + snapshotIdeTheme.toString() + ')()';
module.exports = { DEFAULT_THEME, color, contrast, normalizeIdeTheme, sanitizeTriggerRect, themeSnapshotScript };
