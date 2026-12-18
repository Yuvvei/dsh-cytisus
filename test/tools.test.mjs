import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,randomUUID} from 'node:crypto';
import metadata from '../package.json' with {type:'json'};
import {createDshTools} from '../src/server/dsh-tools.mjs';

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
