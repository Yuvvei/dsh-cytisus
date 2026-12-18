const question='请结合当前研究问题、任务码本和相关场景，建议这段原文适用的编码，并说明理由。证据不足或码本没有合适条目时，请直接指出。';

export function codingQuestion(document,{start,end}) {
  const line=offset=>document.text.slice(0,offset).split(/\r\n|\r|\n/u).length;
  return [
    question,
    '资料：'+JSON.stringify(document.name),
    `位置：第 ${line(start)}–${line(end-1)} 行，UTF-16 [${start}, ${end})`,
    '资料 ID：'+document.id,
    '原文选段：',
    document.text.slice(start,end),
  ].join('\n');
}

export function parseCodingQuestion(text) {
  const match=/^(?<question>[^\n]+)\n资料：[^\n]+\n位置：第 \d+–\d+ 行，UTF-16 \[(?<start>\d+), (?<end>\d+)\)\n资料 ID：(?<documentId>[a-f0-9-]{36})\n原文选段：\n(?<quote>[\s\S]+)$/u.exec(text);
  if(!match)return null;
  const {start,end,...passage}=match.groups;
  return {...passage,start:Number(start),end:Number(end)};
}
