// Leave the original UTF-16 coordinates intact by taking a prefix of the extracted text.
const numberPrefix=/^(?:(?:第[一二三四五六七八九十百\d]+[章节]|\d+(?:[.．]\d+)*[.．、)）]?|[一二三四五六七八九十]+[、.．])\s*)/u;
const backHeading=/^(?:[参參]\s*考\s*文\s*[献獻]|引\s*用\s*文\s*[献獻]|references|bibliography|works cited|literature cited)(?:\s*[（(]?(?:references|bibliography|[参參]考文[献獻])[）)]?)?\s*[:：]?$/iu;
const appendixHeading=/^附\s*[录錄](?:\s*(?:[a-z\d一二三四五六七八九十]+(?=$|[：:、.．\s（(])|[（(][a-z\d一二三四五六七八九十]+[）)]))?(?:\s*[：:、.．\s]\s*[^。！？]{0,80})?$/iu;
const englishAppendix=/^appendi(?:x|ces)(?:\s+[a-z\d]+(?:\s+[^.!?]{1,80})?)?(?:\s*[.:：–—-]\s*[^.!?]{0,80})?$/iu;
const inlineReference=/^(?:[参參]\s*考\s*文\s*[献獻]|references)\s*[:：]?\s*[［[]\d+[］\]]/iu;
const contentsHeading=/^(?:目\s*[录錄次]|(?:table of )?contents)$/iu;
const bodyHeading=/^(?:摘\s*要|abstract|引言|绪论|緒論|正文|introduction)(?:\s*[:：].+)?$/iu;

export function literatureBodyEnd(text) {
  let inContents=false;
  let contentsEntry=false;
  const contentsBodyHeadings=new Set();
  for (const {0:line,index} of text.matchAll(/[^\r\n]+/gu)) {
    const heading=line.trim().replace(/^#{1,6}\s*/u,'').replace(/^[*_【]{1,3}|[*_#】]{1,6}$/gu,'').trim()
      .replace(numberPrefix,'');
    if(contentsHeading.test(heading)){inContents=true;contentsEntry=false;contentsBodyHeadings.clear();continue;}
    if(inContents){
      if (/\.{2,}|…|·{2,}|\s\d+$/.test(heading)){contentsEntry=true;continue;}
      if (bodyHeading.test(heading)) {
        if (contentsEntry||contentsBodyHeadings.has(heading.toLowerCase())) inContents=false;
        contentsBodyHeadings.add(heading.toLowerCase());
      }
      if (/[。！？.!?]$/u.test(heading)&&heading.length>=35) inContents=false;
      if(inContents)continue;
    }
    if(backHeading.test(heading)||inlineReference.test(heading)||appendixHeading.test(heading)||englishAppendix.test(heading))return index;
  }
  return text.length;
}
