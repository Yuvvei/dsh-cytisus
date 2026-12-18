// The reader visits every coding boundary in ascending UTF-16 order.
// Keep the original coding order so the first colour and click target stay stable.
export function codingCursor(codings) {
  const events=new Map();
  function boundary(offset) {
    if(!events.has(offset))events.set(offset,{add:[],remove:[]});
    return events.get(offset);
  }
  codings.forEach(({start,end},index)=>{
    if(end<=start)return;
    boundary(start).add.push(index);
    boundary(end).remove.push(index);
  });
  const active=new Set();
  let current=[];
  return offset=>{
    const event=events.get(offset);
    if(event){
      for(const index of event.remove)active.delete(index);
      for(const index of event.add)active.add(index);
      current=[...active].sort((a,b)=>a-b).map(index=>codings[index]);
    }
    return current;
  };
}
