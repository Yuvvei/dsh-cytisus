import { createHash } from 'node:crypto';
import { normalizeSnapshot } from './index.mjs';
import { STOP_CATEGORIES, STOP_CATEGORY_VERSION, STOP_WORDS_BY_CATEGORY, stopCategory } from '../shared/word-stop-categories.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort(cmp).map(key => [key, item[key]])) : item);
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : canonical(value), 'utf8').digest('hex');
const xml = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c])).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '�');
const integer = (value, fallback, low, high, field) => { const n = value ?? fallback; if (!Number.isInteger(n) || n < low || n > high) fail('INVALID_QUERY', `${field} 须为 ${low}–${high} 的整数。`); return n; };
const clip = (text, length) => [...text].slice(0, length).join('');
const boundary = (text, position) => !(position > 0 && position < text.length && /[\uD800-\uDBFF]/.test(text[position - 1]) && /[\uDC00-\uDFFF]/.test(text[position]));
const before = (text, end, n) => { let start = Math.max(0, end - n); if (!boundary(text, start)) start++; return text.slice(start, end); };
const after = (text, start, n) => { let end = Math.min(text.length, start + n); if (!boundary(text, end)) end--; return text.slice(start, end); };
const normalized = word => word.toLocaleLowerCase('und');

// Conservative text boxes avoid overlap across system CJK and Latin fonts, without
// depending on a browser's font metrics. Long tokens retain their full hover label.
const displayWord = word => clip(word, 12) + (Array.from(word).length > 12 ? '…' : '');
const estimatedWidth = (word, size) => [...word].reduce((sum, char) => sum + (/^[\x00-\x7f]$/.test(char) ? 0.76 : 1.12) * size, 0);
const wordSize = (count, min, max, peak) => Math.round(max === min ? peak : 15 + (peak - 15) * Math.sqrt((count - min) / (max - min)));
const wordColor = (count, min, max, rank) => {
  const strength = max === min ? 1 : Math.sqrt((count - min) / (max - min));
  const mix = (light, dark) => Math.round(light + (dark - light) * strength);
  // Highlight the three most frequent displayed entries in orange. All other
  // words use neutral gray; intensity within each group follows frequency.
  return rank < 3
    ? `rgb(${mix(206, 180)},${mix(94, 61)},${mix(12, 0)})`
    : `rgb(${mix(193, 145)},${mix(193, 145)},${mix(193, 145)})`;
};

// Deterministic spiral packing: each padded box is checked against every prior
// box. Grow the canvas if needed so all requested words remain represented.
export function layoutWordCloud(entries) {
  if (!entries.length) return { height: 190, words: [] };
  const width = 1000, top = 76, peak = Math.max(20, Math.min(64, 64 * Math.sqrt(20 / entries.length)));
  const max = entries[0].count, min = entries.at(-1).count;
  let height = entries.length > 60 ? 760 : 620;
  // A bounded search is important for unusually long words and large inputs.
  for (let attempt = 0; attempt < 2; attempt++, height += 160) {
    const words = []; let failed = false;
    for (const [rank, entry] of entries.entries()) {
      const label = displayWord(entry.word), size = wordSize(entry.count, min, max, peak);
      const w = estimatedWidth(label, size) + 10, h = size * 1.4 + 8;
      let box = null;
      for (let step = 0; step < 7000; step++) {
        const angle = step * 2.399963229728653, radius = 5 * Math.sqrt(step);
        const x = width / 2 + Math.cos(angle) * radius * 1.25 - w / 2;
        const y = (top + height - 22) / 2 + Math.sin(angle) * radius * 0.9 - h / 2;
        if (x < 18 || x + w > width - 18 || y < top || y + h > height - 20) continue;
        if (words.some(other => x < other.x + other.w && x + w > other.x && y < other.y + other.h && y + h > other.y)) continue;
        box = { ...entry, label, size, color: wordColor(entry.count, min, max, rank), x, y, w, h }; break;
      }
      if (!box) { failed = true; break; }
      words.push(box);
    }
    if (!failed) return { height, words };
  }
  // Extremely long or uniformly sized tokens can exceed a spiral's packing
  // density. Centered rows ensure no words disappear or collide in that case.
  const rows = []; let row = [], used = 0, rowHeight = 0;
  for (const [rank, entry] of entries.entries()) {
    const label = displayWord(entry.word), size = wordSize(entry.count, min, max, peak);
    const w = estimatedWidth(label, size) + 10, h = size * 1.4 + 8;
    if (row.length && used + w > width - 36) { rows.push({ row, used, rowHeight }); row = []; used = 0; rowHeight = 0; }
    row.push({ ...entry, label, size, color: wordColor(entry.count, min, max, rank), w, h }); used += w; rowHeight = Math.max(rowHeight, h);
  }
  if (row.length) rows.push({ row, used, rowHeight });
  const words = []; let y = top;
  for (const current of rows) {
    let x = (width - current.used) / 2;
    for (const item of current.row) { words.push({ ...item, x, y }); x += item.w; }
    y += current.rowHeight;
  }
  return { height: Math.max(190, Math.ceil(y + 24)), words };
}

/** Deterministic Cytisus visualization from validated source text. */
export function buildWordVisualization(raw, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) fail('INVALID_QUERY', '图示选项须为对象。');
  const allowed = new Set(['kind', 'sourceIds', 'term', 'stopWords', 'maxWords', 'contextLength', 'minWordLength', 'maxWordLength', 'layout', 'stopCategories', 'keepWords']);
  if (Object.keys(options).some(key => !allowed.has(key))) fail('INVALID_QUERY', '图示包含不支持的选项。');
  const { kind } = options;
  if (!['wordcloud', 'wordtree'].includes(kind)) fail('INVALID_QUERY', 'kind 必须为 wordcloud 或 wordtree。');
  if (typeof Intl.Segmenter !== 'function') fail('UNSUPPORTED_RUNTIME', '需要支持 Intl.Segmenter 的运行环境。');
  const snapshot = normalizeSnapshot(raw);
  const known = new Map(snapshot.sources.map(s => [s.id, s]));
  if (options.sourceIds !== undefined && (!Array.isArray(options.sourceIds) || options.sourceIds.some(id => typeof id !== 'string' || !known.has(id)))) fail('INVALID_QUERY', 'sourceIds 须为已存在的资料 ID 数组。');
  const sourceIds = options.sourceIds === undefined ? [...known.keys()].sort(cmp) : [...new Set(options.sourceIds)].sort(cmp);
  const sources = sourceIds.map(id => known.get(id));
  if (sources.reduce((sum, s) => sum + s.text.length, 0) > 2_000_000) fail('ANALYSIS_LIMIT', '文字图示单次最多分析 200 万个 UTF-16 单元，请缩小资料范围。');
  const maxWords = integer(options.maxWords, 40, 1, 100, 'maxWords');
  const contextLength = integer(options.contextLength, 24, 1, 80, 'contextLength');
  const minWordLength = integer(options.minWordLength, 2, 1, 100, 'minWordLength');
  const maxWordLength = options.maxWordLength == null ? null : integer(options.maxWordLength, null, 1, 100, 'maxWordLength');
  if (maxWordLength !== null && minWordLength > maxWordLength) fail('INVALID_QUERY', 'minWordLength 不得大于 maxWordLength。');
  const layout = options.layout ?? 'frequency';
  if (!['frequency', 'cloud'].includes(layout)) fail('INVALID_QUERY', 'layout 必须为 frequency 或 cloud。');
  if (options.stopWords !== undefined && (!Array.isArray(options.stopWords) || options.stopWords.length > 1000 || options.stopWords.some(w => typeof w !== 'string' || !w.trim() || w.length > 100))) fail('INVALID_QUERY', 'stopWords 须为不超过 1000 个非空字符串，每项最多 100 单元。');
  if (options.keepWords !== undefined && (!Array.isArray(options.keepWords) || options.keepWords.length > 1000 || options.keepWords.some(w => typeof w !== 'string' || !w.trim() || w.length > 100))) fail('INVALID_QUERY', 'keepWords 须为不超过 1000 个非空字符串，每项最多 100 单元。');
  const keepWords = [...new Set((options.keepWords ?? []).map(w => normalized(w.trim())))].sort(cmp);
  const keep = new Set(keepWords);
  const stopWords = [...new Set((options.stopWords ?? []).map(w => normalized(w.trim())))].sort(cmp);
  const stop = new Set(stopWords);
  if (options.stopCategories !== undefined && (!Array.isArray(options.stopCategories) || options.stopCategories.some(c => !STOP_CATEGORIES.includes(c)))) fail('INVALID_QUERY', 'stopCategories 须为支持的停用分类数组。');
  const stopCategories = STOP_CATEGORIES.filter(c => (options.stopCategories ?? STOP_CATEGORIES).includes(c));
  const enabledCategories = new Set(stopCategories);
  const term = options.term ?? '';
  if (typeof term !== 'string' || term.length > 100 || (kind === 'wordtree' && !term.trim()) || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(term)) fail('INVALID_QUERY', '词树需非空、有效 Unicode 的精确检索词（最多 100 单元）。');
  const query = { kind, sourceIds, term: kind === 'wordtree' ? term : '', stopWords, maxWords, contextLength, ...(kind === 'wordcloud' ? {minWordLength, maxWordLength, layout, stopCategories, keepWords, stopCategoryVersion: STOP_CATEGORY_VERSION} : {}) };
  const snapshotHash = hash(snapshot);
  const manifest = { version: '1.0.0', snapshotHash, queryHash: hash(query), query, project: snapshot.project, sources: sources.map(({id,name,version,sha256,length}) => ({id,name,version,sha256,length})), coordinateSystem: snapshot.coordinateSystem, origin: snapshot.origin, rules: { tokenizer: 'Intl.Segmenter(zh, word), isWordLike', icuVersion: process.versions.icu ?? 'unknown', unicodeVersion: process.versions.unicode ?? 'unknown', nodeVersion: process.versions.node, caseFolding: 'toLocaleLowerCase(und)', wordFrequencyUnit: 'occurrences', tokenCount: 'totalTokens 是停用词与长度过滤前的分词总次数，entries 和 distinctWords 均为过滤后', wordLength: '按原始分词的 Unicode 字素簇数计算；证据位置仍为 UTF-16 单元', stopCategoryVersion: STOP_CATEGORY_VERSION, stopCategoryWords: STOP_WORDS_BY_CATEGORY, stopCategoryRules: 'number 为含“一”的分词、数字字符或纯中文数字词；foreign 为不含汉字的字母文字词；自定义停用词优先；keepWords 可免除分类规则但不能绕过词长；按分类顺序归因。', phraseMatching: 'case-sensitive, literal, non-overlapping', contextUnits: 'UTF-16 code units, adjusted to Unicode boundaries', note: '分词与统计规则以本清单为准，不进行词形归并。' } };
  const header = (title, desc, height) => `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="${height}" viewBox="0 0 1000 ${height}" role="img" aria-labelledby="title desc"><title id="title">${xml(title)}</title><desc id="desc">${xml(desc)}</desc><metadata>${xml(canonical(manifest))}</metadata><rect width="100%" height="100%" fill="#fff"/><style>text{font-family:system-ui,-apple-system,sans-serif;fill:#243047}.title{font-size:22px;font-weight:600}.small{font-size:12px}.word{font-size:15px}.count{font-size:13px;fill:#486187}</style><text x="24" y="32" class="title">${xml(title)}</text><text x="24" y="54" class="small">${xml(desc)}</text>`;
  if (kind === 'wordcloud') {
    const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
    const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });
    const map = new Map(); let tokenCount = 0;
    const filtered = {stopWords: 0, categories: Object.fromEntries(STOP_CATEGORIES.map(c => [c, 0])), length: 0};
    for (const source of sources) for (const segment of segmenter.segment(source.text)) {
      if (!segment.isWordLike) continue;
      if (++tokenCount > 100_000) fail('ANALYSIS_LIMIT', '分词结果超过 10 万词次，请缩小资料范围。');
      const word = normalized(segment.segment);
      const length = [...graphemes.segment(segment.segment)].length;
      if (stop.has(word)) { filtered.stopWords++; continue; }
      const category = keep.has(word) ? null : stopCategory(word, enabledCategories);
      if (category) { filtered.categories[category]++; continue; }
      if (length < minWordLength || (maxWordLength !== null && length > maxWordLength)) { filtered.length++; continue; }
      const current = map.get(word) ?? { word, count: 0, positions: [] };
      current.count++; current.positions.push({ sourceId: source.id, start: segment.index, end: segment.index + segment.segment.length, text: segment.segment, sourceSha256: source.sha256 }); map.set(word, current);
    }
    const entries = [...map.values()].sort((a,b) => b.count - a.count || cmp(a.word,b.word)).slice(0, maxWords);
    const layout = query.layout ?? 'frequency';
    const largest = entries[0]?.count ?? 1, smallest = entries.at(-1)?.count ?? 1;
    let svg;
    if (layout === 'cloud') {
      const cloud = layoutWordCloud(entries);
      svg = header('词云图', `按词次显示 ${entries.length}/${map.size} 个词；字号越大、颜色越深，词次越高。`, cloud.height);
      for (const item of cloud.words) svg += `<text x="${(item.x + 5).toFixed(1)}" y="${(item.y + item.size * 1.12).toFixed(1)}" font-size="${item.size}" style="fill:${item.color}"><title>${xml(item.word)}；${item.count} 次</title>${xml(item.label)}</text>`;
    } else {
      const height = Math.max(130, 88 + Math.ceil(entries.length / 2) * 49);
      svg = header('词频图', `按词次排序；显示 ${entries.length}/${map.size} 个词；字号和颜色反映词次。`, height);
      entries.forEach((item, i) => {
        const x = 24 + (i % 2) * 490, y = 100 + Math.floor(i / 2) * 49;
        const size = wordSize(item.count, smallest, largest, 30), label = clip(item.word, 9) + (Array.from(item.word).length > 9 ? '…' : '');
        svg += `<text x="${x}" y="${y}" font-size="${size}" style="fill:${wordColor(item.count, smallest, largest, i)}"><title>${xml(item.word)}；${item.count} 次</title>${xml(label)}</text><text class="count" x="${x+365}" y="${y}">${item.count} 次</text>`;
      });
    }
    if (!entries.length) svg += '<text class="small" x="24" y="96">没有符合条件的词。</text>';
    return { svg: svg + '</svg>', data: { kind, totalTokens: tokenCount, filtered, distinctWords: map.size, entries, truncated: map.size > entries.length }, manifest };
  }
  const matches = [];
  for (const source of sources) for (let offset = 0; offset <= source.text.length - term.length;) {
    const start = source.text.indexOf(term, offset); if (start < 0) break;
    const end = start + term.length; offset = end;
    if (!boundary(source.text,start) || !boundary(source.text,end)) continue;
    if (matches.length >= 10_000) fail('ANALYSIS_LIMIT', '精确匹配超过 10000 处，请缩小范围。');
    matches.push({ sourceId: source.id, start, end, text: source.text.slice(start,end), left: before(source.text,start,contextLength), right: after(source.text,end,contextLength), sourceSha256: source.sha256 });
  }
  // Group the next at most three word-like tokens into paths. Punctuation and
  // spacing are not branch labels; exact surrounding text stays in matches.
  const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
  const groups = new Map();
  matches.forEach((item, index) => {
    const words = [];
    for (const segment of segmenter.segment(item.right)) {
      if (segment.isWordLike) words.push(segment.segment);
      if (words.length === 3) break;
    }
    const key = JSON.stringify(words), branch = groups.get(key) ?? { words, count: 0, matchIndexes: [] };
    branch.count++; branch.matchIndexes.push(index); groups.set(key, branch);
  });
  const branches = [...groups.values()].sort((a,b) => b.count - a.count || cmp(JSON.stringify(a.words),JSON.stringify(b.words)));
  const displayed = branches.slice(0,maxWords), height = Math.max(130, 90 + displayed.length * 32);
  manifest.rules.wordTreeBranches = '精确匹配之后的固定长度上下文内最多三个 Intl.Segmenter 词语，忽略标点和空格，可能跨句且窗口边界处可能截断词；枝条计数仅针对所显示路径，完整匹配另存 data.matches';
  let svg = header('词语上下文树', `逐字匹配“${clip(term,30)}” ${matches.length} 处；右侧词语分支 ${displayed.length}/${branches.length}；括号为匹配次数。`, height);
  if (displayed.length) {
    const nodes = new Map();
    displayed.forEach((branch,i) => {
      for (let depth=0; depth<=branch.words.length; depth++) {
        const prefix=branch.words.slice(0,depth), key=JSON.stringify(prefix), node=nodes.get(key) ?? { prefix, rows:[], count:0 };
        node.rows.push(i); node.count+=branch.count; nodes.set(key,node);
      }
    });
    const coordinates = node => ({ x: 24 + node.prefix.length * 235, y: 95 + (node.rows[0] + node.rows.at(-1)) * 16 });
    for (const node of nodes.values()) if (node.prefix.length) {
      const parent=nodes.get(JSON.stringify(node.prefix.slice(0,-1))), a=coordinates(parent), b=coordinates(node);
      svg += `<path d="M ${a.x+150} ${a.y-5} C ${a.x+190} ${a.y-5}, ${b.x-40} ${b.y-5}, ${b.x-8} ${b.y-5}" fill="none" stroke="#9babc0"/>`;
    }
    for (const node of nodes.values()) {
      const pos=coordinates(node), full=node.prefix.at(-1) ?? term, label=clip(full,8)+(Array.from(full).length>8?'…':'');
      svg += `<text x="${pos.x}" y="${pos.y}" class="word"><title>${xml(full)}；${node.count} 次</title>${xml(label)} (${node.count})</text>`;
    }
  } else svg += '<text class="small" x="24" y="96">没有精确匹配。</text>';
  return { svg: svg + '</svg>', data: { kind, term, count: matches.length, matches, branches, displayedCount: displayed.length, truncated: branches.length > displayed.length }, manifest };
}
