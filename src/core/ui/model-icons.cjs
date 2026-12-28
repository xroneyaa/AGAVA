'use strict';
// Model icon presets and auto-detection for AGAVA.
// Pure vector data + DOM builder via createElementNS (zero innerHTML, zero external URLs/CDNs).
// UMD: works via require() in Node/Electron and via <script src="model-icons.cjs"> as window.AgavaModelIcons.
(function expose(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.AgavaModelIcons = api;
})(typeof globalThis === 'object' ? globalThis : this, () => {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // Each shape: [tagName, attributesObject]
  const ICON_PRESETS = Object.freeze({
    auto: Object.freeze({ id: 'auto', label: 'Auto', shapes: Object.freeze([]) }),
    deepseek: Object.freeze({
      id: 'deepseek',
      label: 'DeepSeek',
      shapes: Object.freeze([
        ['path', { d: 'M4 11.2C4.6 6.6 9.1 3.8 13.4 5.1c2.2.7 3.7 2.1 5.6 1.2-.6 1.4-.4 2.4.4 3.6 1.3 1.8 1.2 4.3-.2 6.3-1.8 2.6-5.6 3.6-8.9 2.8-3.6-.9-6.4-3.8-6.3-7.8z', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
        ['path', { d: 'M8.4 13.6c1.5 1.4 3.6 1.8 5.6.8M15.6 9.6h.01', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }],
      ]),
    }),
    kimi: Object.freeze({
      id: 'kimi',
      label: 'Kimi',
      shapes: Object.freeze([
        ['rect', { x: '3.5', y: '3.5', width: '17', height: '17', rx: '5', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7' }],
        ['path', { d: 'M8.2 7.4v9.2M15.8 7.4l-4.6 4.6 4.8 4.6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
      ]),
    }),
    qwen: Object.freeze({
      id: 'qwen',
      label: 'Qwen',
      shapes: Object.freeze([
        ['path', { d: 'M12 3.2l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2L12 3.2z', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linejoin': 'round' }],
        ['circle', { cx: '12', cy: '11', r: '2.1', fill: 'currentColor' }],
      ]),
    }),
    gpt: Object.freeze({
      id: 'gpt',
      label: 'OpenAI / GPT',
      shapes: Object.freeze([
        ['path', { d: 'M12 2.8a4.6 4.6 0 0 1 4.3 3 4.6 4.6 0 0 1 3.8 6.5 4.6 4.6 0 0 1-4.5 6.7 4.6 4.6 0 0 1-7.2 0 4.6 4.6 0 0 1-4.5-6.7 4.6 4.6 0 0 1 3.8-6.5A4.6 4.6 0 0 1 12 2.8z', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linejoin': 'round' }],
        ['path', { d: 'M12 8.1v7.8M8.6 10l6.8 4M15.4 10l-6.8 4', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round' }],
      ]),
    }),
    claude: Object.freeze({
      id: 'claude',
      label: 'Claude',
      shapes: Object.freeze([
        ['path', { d: 'M12 2.8v18.4M3.8 7.4l16.4 9.2M3.8 16.6l16.4-9.2M7.1 4.4l9.8 15.2M4.2 11.4l15.6 1.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linecap': 'round' }],
      ]),
    }),
    gemini: Object.freeze({
      id: 'gemini',
      label: 'Gemini',
      shapes: Object.freeze([
        ['path', { d: 'M12 2.4c.7 5.3 3.6 8.6 9.6 9.6-6 1-8.9 4.3-9.6 9.6-.7-5.3-3.6-8.6-9.6-9.6 6-1 8.9-4.3 9.6-9.6z', fill: 'currentColor' }],
      ]),
    }),
    'gemini-web': Object.freeze({
      id: 'gemini-web',
      label: 'Google Web',
      shapes: Object.freeze([
        ['path', { d: 'M10.5 2.4c.6 4.5 3 7.2 7.8 8-4.8.8-7.2 3.5-7.8 8-.6-4.5-3-7.2-7.8-8 4.8-.8 7.2-3.5 7.8-8z', fill: 'currentColor' }],
        ['circle', { cx: '18.2', cy: '18.2', r: '3.6', fill: 'var(--card, #141418)', stroke: 'currentColor', 'stroke-width': '1.25' }],
        ['path', { d: 'M15 18.2h6.4M18.2 14.6a4.4 4.4 0 0 0 0 7.2M18.2 14.6a4.4 4.4 0 0 1 0 7.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1' }],
      ]),
    }),
    grok: Object.freeze({
      id: 'grok',
      label: 'Grok',
      shapes: Object.freeze([
        ['path', { d: 'M5 4.5h4.4L19 19.5h-4.4L5 4.5zM4.5 19.5L11 13M13 9.5l6.5-5', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
      ]),
    }),
    glm: Object.freeze({
      id: 'glm',
      label: 'GLM / Zhipu',
      shapes: Object.freeze([
        ['path', { d: 'M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9L12 3z', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linejoin': 'round' }],
        ['path', { d: 'M15.5 9.2A4.2 4.2 0 1 0 16 14h-3.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' }],
      ]),
    }),
    default: Object.freeze({
      id: 'default',
      label: 'Generic model',
      shapes: Object.freeze([
        ['path', { d: 'M12 3.2l7.5 4.3v9L12 20.8l-7.5-4.3v-9L12 3.2z', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linejoin': 'round' }],
        ['path', { d: 'M4.8 7.7L12 12l7.2-4.3M12 12v8.5', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
      ]),
    }),
  });

  const ICON_IDS = Object.freeze(Object.keys(ICON_PRESETS));

  function isIconId(value) {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ICON_PRESETS, value);
  }

  function normalizeIconId(value) {
    return isIconId(value) ? value : 'auto';
  }

  function detectIcon(modelId, label, provider) {
    const s = `${modelId || ''} ${label || ''} ${provider || ''}`.toLowerCase();
    if (/deepseek/.test(s)) return 'deepseek';
    if (/kimi|moonshot/.test(s)) return 'kimi';
    if (/qwen|qwq|tongyi/.test(s)) return 'qwen';
    if (/claude|anthropic/.test(s)) return 'claude';
    if (/gemini.*web|google[\s_-]*web|gemini-web-/.test(s)) return 'gemini-web';
    if (/gemini|google/.test(s)) return 'gemini';
    if (/grok|x-ai|xai/.test(s)) return 'grok';
    if (/glm|chatglm|zhipu|z\.ai/.test(s)) return 'glm';
    if (/(?:^|[/\-_\s])gpt(?:[-_\s]|\b)|openai|chatgpt|(?:^|[/\-_\s])o[134](?:[-_\s]|\b)|o[134]-mini/.test(s)) return 'gpt';
    return 'default';
  }

  function resolveIconId(explicitIcon, modelId, label, provider) {
    const norm = normalizeIconId(explicitIcon);
    if (norm !== 'auto') return norm;
    return detectIcon(modelId, label, provider);
  }

  function getIconSpec(iconId) {
    return ICON_PRESETS[isIconId(iconId) ? iconId : 'default'];
  }

  function getAllIconSpecs() {
    const out = {};
    for (const key of ICON_IDS) {
      if (key === 'auto') continue;
      out[key] = { id: key, label: ICON_PRESETS[key].label, viewBox: '0 0 24 24', shapes: ICON_PRESETS[key].shapes };
    }
    return out;
  }

  function createSvg(iconId, { size = 16, className = '', documentRef } = {}) {
    const d = documentRef || (typeof document !== 'undefined' ? document : null);
    if (!d) return null;
    const spec = getIconSpec(iconId);
    const svg = d.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('data-agava-icon', spec.id);
    if (className) svg.setAttribute('class', className);
    for (const pair of spec.shapes) {
      const tag = Array.isArray(pair) ? pair[0] : 'path';
      const attrs = (Array.isArray(pair) && pair[1]) || {};
      const el = d.createElementNS(SVG_NS, tag);
      for (const k of Object.keys(attrs)) el.setAttribute(k, String(attrs[k]));
      svg.appendChild(el);
    }
    return svg;
  }

  return {
    ICON_IDS,
    ICON_PRESETS,
    isIconId,
    normalizeIconId,
    detectIcon,
    resolveIconId,
    getIconSpec,
    getAllIconSpecs,
    createSvg,
  };
});
