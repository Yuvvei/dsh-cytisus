import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,randomUUID} from 'node:crypto';
import metadata from '../package.json' with {type:'json'};
import {createDshTools} from '../src/server/dsh-tools.mjs';
import {readingSchema} from '../src/server/research-schema.mjs';

test('DSH tool schemas use single items schemas, including two-offset reading ranges',()=>{
  const tools=createDshTools(tmpdir());
  function checkItems(node,path){
    if(!node||typeof node!=='object')return;
    for(const [key,value] of Object.entries(node)){
      if(key==='items')assert.ok(typeof value==='boolean'||(value!==null&&typeof value==='object'&&!Array.isArray(value)),path+'/items');
      checkItems(value,path+'/'+key);
    }
  }
  for(const tool of tools)checkItems(tool.parameters,tool.name);
  const update=tools.find(tool=>tool.name==='cytisus_update_research_run');
  const pair=update.parameters.properties.reading.items.properties.ranges.items;
  assert.equal(pair.minItems,2);
  assert.equal(pair.maxItems,2);
  assert.equal(pair.items.type,'integer');
  assert.equal(pair.items.minimum,0);
  const parse=range=>readingSchema.safeParse({documentId:'doc',sha256:'a'.repeat(64),ranges:[range]});
  assert.deepEqual(parse([0,12]).data.ranges,[[0,12]]);
  for(const range of [[0],[0,1,2],[-1,2],[0,1.5],[0,'2']])assert.equal(parse(range).success,false);
});

test('direct tools validate input, forward the host session and protect UTF-16 boundaries',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cytisus-tools-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const agentToken=randomBytes(32).toString('hex');
  await writeFile(join(dir,'runtime.json'),JSON.stringify({
    product:'Cytisus',version:metadata.workbenchVersion,pid:process.pid,port:12345,agentToken
  }),{mode:0o600});
  const tools=createDshTools(dir);
  assert.equal(new Set(tools.map(item=>item.name)).size,62);
  for(const tool of tools) assert.equal(tool.parameters.type,'object',tool.name);
  const call=(name,args)=>tools.find(item=>item.name==='cytisus_'+name).execute(args,'session');
  const requests=[];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    requests.push({url,options});
    return Response.json({ok:true,result:{text:'甲😀乙'},revision:4});
  });
  const researchRunId=randomUUID();
  await assert.rejects(call('prepare_research_coding',{researchRunId,expectedRevision:3,sessionId:'other'}),{code:'INVALID_ARGUMENT'});
  assert.equal(requests.length,0);
  await call('prepare_research_coding',{researchRunId,expectedRevision:3});
  assert.equal(requests[0].options.headers['x-cytisus-dsh-session'],'session');
  assert.equal(requests[0].options.headers.Authorization,'Bearer '+agentToken);
  const args={documentId:'doc',start:1,length:2};
  assert.equal((await call('read_document',args)).data.text,'😀');
  await assert.rejects(call('read_document',{...args,start:2}),{code:'INVALID_RANGE'});
});
