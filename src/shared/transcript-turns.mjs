const LABEL = /^[\t \u3000]*([\p{L}\p{N}][\p{L}\p{M}\p{N} .·_\-（）()]{0,39}?)[\t \u3000]*[:：][\t \u3000]*/u;
const INDENT = /^[\t \u3000]+/u;

export function* turns(text) {
  let turn = null;
  let lineNumber = 0;
  for (const line of text.matchAll(/[^\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029]|$)/g)) {
    if (!line[0]) break;
    lineNumber++;
    const body = line[0].replace(/(?:\r\n|[\r\n\u2028\u2029])$/, '');
    if (!body.trim()) {
      if (turn) yield turn;
      turn = null;
      continue;
    }
    const marker = LABEL.exec(body);
    const indent = INDENT.exec(body)?.[0].length ?? 0;
    const end = line.index + body.length;
    if (!marker && turn?.label && indent > turn.indent) {
      if (turn.labelOnly) {
        turn.start = line.index + indent;
        turn.firstLine = lineNumber;
        turn.labelOnly = false;
      }
      turn.end = end;
      turn.lastLine = lineNumber;
      continue;
    }
    if (turn) yield turn;

    const labelOnly = marker?.[0].length === body.length;
    turn = {
      label: marker?.[1].trim() ?? null,
      labelOnly,
      indent,
      start: line.index + (labelOnly ? indent : marker?.[0].length ?? indent),
      end,
      firstLine: lineNumber,
      lastLine: lineNumber,
    };
  }
  if (turn) yield turn;
}
