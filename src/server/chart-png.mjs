import { Resvg } from '@resvg/resvg-js';
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
export function chartPng(svg) {
  // All SVG comes from our deterministic renderers. Reject resource tags even
  // if a renderer later changes; no network or caller-supplied SVG is accepted.
  if (/<(?:image|foreignObject|script)\b|(?:href\s*=|url\s*\()/i.test(svg.replace(/url\(#arrow\)/g, ''))) fail('UNSAFE_TOOLKIT_CHART', '图表不得包含外部资源。');
  const local = svg.replace('font-family:system-ui,-apple-system,sans-serif', 'font-family:PingFang SC,Noto Sans CJK SC,Microsoft YaHei,sans-serif');
  return Buffer.from(new Resvg(local, { fitTo: { mode: 'width', value: 1800 }, font: { loadSystemFonts: true, defaultFontFamily: 'PingFang SC', sansSerifFamily: 'PingFang SC' } }).render().asPng());
}
