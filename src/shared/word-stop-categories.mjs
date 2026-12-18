// Explicit, versioned defaults; callers can disable categories or add exact
// stopWords for their own corpus. Classification never modifies source text.
export const STOP_CATEGORY_VERSION = '1.1.0';
export const STOP_WORDS_BY_CATEGORY = Object.freeze({
  particle: ['啊','呀','吧','呢','吗','嘛','啦','喔','哦','嗯','呃','哎','唉','哈','哇','噢','哟','诶','哼','的','了','着','过'],
  connector: ['和','与','及','或','或者','以及','并且','而且','但是','不过','然而','因为','所以','因此','由于','如果','假如','虽然','尽管','而','就','然后','那么','还有','就是','这个','那个','这些','那些'],
  pronoun: ['我','你','他','她','它','我们','你们','他们','她们','它们','自己','本人','大家','人家','咱们','您','我的','你的','他的','她的','它的','我们的','你们的','他们的','她们的','它们的','自己的','大家的','谁','什么','怎么','哪里','哪儿'],
  subjective: ['觉得','感觉','认为','认为是','感觉到','我觉得','我认为','我感觉','好像','似乎'],
});
export const STOP_CATEGORIES = Object.freeze(['particle','number','connector','foreign','pronoun','subjective']);
const sets = Object.fromEntries(Object.entries(STOP_WORDS_BY_CATEGORY).map(([key, words]) => [key, new Set(words)]));
export function stopCategory(word, enabled) {
  for (const category of STOP_CATEGORIES) {
    if (!enabled.has(category)) continue;
    if (sets[category]?.has(word)) return category;
    if (category === 'number' && (word.includes('一') || /^[\p{Number}.,，．%％+-]+$/u.test(word) || /^[零〇一二两三四五六七八九十百千万亿兆壹贰叁肆伍陆柒捌玖拾佰仟]+$/u.test(word))) return category;
    if (category === 'foreign' && /\p{Letter}/u.test(word) && !/\p{Script=Han}/u.test(word) && /^[\p{Letter}\p{Mark}\p{Number}'’._-]+$/u.test(word)) return category;
  }
  return null;
}
