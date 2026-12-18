export const transcriptName = '合成样本：为什么不去食堂.txt';
export const participants = ['小林（甲）', '小林（乙）', '小张', '小周', '小陈', '小何'];
export const repeatedQuote = '排了二十分钟，后来我就去校外买了。';
export const counterQuote = '我也觉得排队久，但还是会在食堂吃。';

export const transcript = [
  `小林：${repeatedQuote}`,
  '小张：我会挑人少的窗口。',
  `小林：${repeatedQuote}`,
  '这一段没有明确的说话人标签。',
  `小周：${counterQuote}`,
  '小陈: 我不太在意价格。',
  '小何：同学约我一起吃，我就去食堂😀。',
].join('\r\n');

export function fixtureRange(quote, occurrence = 0) {
  let start = -1;
  for (let i = 0; i <= occurrence; i++) {
    start = transcript.indexOf(quote, start + 1);
    if (start < 0) throw new Error(`Fixture quote missing: ${quote}`);
  }
  return {start, end: start + quote.length, quote};
}
