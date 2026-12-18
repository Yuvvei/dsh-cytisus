// Keep unchanged slices tied to their original positions, including repeated text.
import {isHistoryTransaction,redoDepth,undoDepth} from 'prosemirror-history';
import {plainOffset,plainRichText} from './rich-document.mjs';

export const editorText = text => text.replace(/\r\n?/g, '\n');
const high = /[\uD800-\uDBFF]/u;
const low = /[\uDC00-\uDFFF]/u;
const splitPair = (text, offset) => high.test(text.charAt(offset-1)) && low.test(text.charAt(offset));

export function inputChange(previous, next, selection) {
  if (previous === next) return null;
  if (selection) {
    let {start, end, type} = selection;
    const delta = next.length - previous.length;
    if (start === end && delta < 0 && type.endsWith('Backward')) start += delta;
    if (start === end && delta < 0 && type.endsWith('Forward')) end -= delta;
    const replacementEnd = end + delta;
    if (start >= 0 && end <= previous.length && replacementEnd >= start &&
        !splitPair(previous,start) && !splitPair(previous,end) &&
        next.startsWith(previous.slice(0,start)) && next.slice(replacementEnd) === previous.slice(end)) {
      return {start,end,text:next.slice(start,replacementEnd)};
    }
  }
  let start = 0, tail = 0;
  const limit = Math.min(previous.length,next.length);
  while (start < limit && previous[start] === next[start]) start++;
  while (tail < limit && previous.at(-1-tail) === next.at(-1-tail)) tail++;
  // If several placements fit, treat the entire ambiguous interval as edited.
  const first = Math.min(start,limit-tail);
  if (first < start) tail = limit-start;
  start = first;
  if (splitPair(previous,start) || splitPair(next,start)) start--;
  if (splitPair(previous,previous.length-tail) || splitPair(next,next.length-tail)) tail--;
  return {start,end:previous.length-tail,text:next.slice(start,next.length-tail)};
}

export function revisePieces(pieces, {start,end,text}) {
  const result = [];
  let offset = 0, inserted = false;
  const append = piece => {
    const last = result.at(-1);
    if ('text' in piece && last && 'text' in last) last.text += piece.text;
    else if (!('text' in piece) && last?.end === piece.start) last.end = piece.end;
    else result.push({...piece});
  };
  const insert = () => {
    if (!inserted && text) append({text});
    inserted = true;
  };
  for (const piece of pieces) {
    const length = 'text' in piece ? piece.text.length : piece.end-piece.start;
    const slice = (from,to) => 'text' in piece
      ? {text:piece.text.slice(from,to)}
      : {start:piece.start+from,end:piece.start+to};
    if (offset < start) append(slice(0,Math.min(length,start-offset)));
    if (offset+length >= start) insert();
    if (offset+length > end) append(slice(Math.max(0,end-offset),length));
    offset += length;
  }
  insert();
  return result;
}

export function originalEdits(original, pieces) {
  const crlf = [];
  for (const match of original.matchAll(/\r\n/g)) crlf.push(match.index-crlf.length);
  let skipped = 0;
  const rawOffset = offset => {
    while (skipped < crlf.length && crlf[skipped] < offset) skipped++;
    return offset+skipped;
  };
  const edits = [];
  let start = 0, text = '';
  const flush = end => {
    const rawStart = rawOffset(start), rawEnd = rawOffset(end);
    // Joining an existing lone CR to a new LF would silently merge two breaks.
    if (original[rawStart-1]==='\r' && (text[0]??original[rawEnd])==='\n') text='\r'+text;
    if (original.slice(rawStart,rawEnd) !== text) edits.push({start:rawStart,end:rawEnd,text});
    text = '';
  };
  for (const piece of pieces) {
    if ('text' in piece) text += piece.text;
    else {flush(piece.start); start = piece.end;}
  }
  flush(original.length-crlf.length);
  return edits;
}

export function createDocumentDraft(initialDoc) {
  const baseline=plainRichText(initialDoc);
  const original=[{start:0,end:baseline.length}];
  let text=baseline, pieces=original;
  const undo=[], redo=[];

  return {
    edits:raw=>originalEdits(raw,pieces),
    apply(transaction,before,next) {
      const depth=undoDepth(next);
      const previousDepth=undoDepth(before);
      if (isHistoryTransaction(transaction)) {
        // ProseMirror restores text, while these snapshots also restore which original spans it came from.
        const backwards=redoDepth(next)>redoDepth(before);
        const from=backwards?undo:redo;
        const to=backwards?redo:undo;
        const snapshot=from.pop();
        if (snapshot) {
          to.push(pieces);
          pieces=snapshot;
          text=plainRichText(next.doc);
          return;
        }
      } else if (depth!==previousDepth) {
        undo.push(pieces);
        if (undo.length>depth) undo.splice(0,undo.length-depth);
      }
      if (!redoDepth(next)) redo.length=0;
      transaction.mapping.maps.forEach((step,index)=>{
        const spans=[];
        step.forEach((start,end)=>spans.push({start,end}));
        if (!spans.length) return;
        const originalDoc=transaction.docs[index];
        const changedDoc=transaction.docs[index+1]??transaction.doc;
        const changed=plainRichText(changedDoc);
        const span=spans.length===1?spans[0]:null;
        const hint=span?{start:plainOffset(originalDoc,span.start),end:plainOffset(originalDoc,span.end),type:'replace'}:null;
        const edit=inputChange(text,changed,hint);
        if (edit) {
          pieces=changed===baseline?original:revisePieces(pieces,edit);
          text=changed;
        }
      });
    },
  };
}
