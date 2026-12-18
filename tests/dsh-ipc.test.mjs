import assert from 'node:assert/strict';
import {EventEmitter,getEventListeners} from 'node:events';
import {setImmediate} from 'node:timers/promises';
import test from 'node:test';
import {createDshAI} from '../src/server/dsh-ai.mjs';
import {attachAIHost,createIPCTransport,IPC_URL} from '../src/server/dsh-ipc.mjs';

function pair(complete) {
  const child=new EventEmitter(),host=new EventEmitter();
  for(const [channel,other] of [[host,child],[child,host]]){
    channel.connected=true;
    channel.send=(packet,cb)=>queueMicrotask(()=>{other.emit('message',structuredClone(packet));cb();});
  }
  attachAIHost(host,complete);
  const transport=createIPCTransport(child);
  const ai=createDshAI({url:IPC_URL,token:'s'.repeat(64),transport,getContext:()=>({sessionId:'abc'})});
  const close=()=>{
    for(const channel of [child,host]){
      channel.connected=false;
      channel.emit('disconnect');
      assert.equal(channel.listenerCount('message'),0);
    }
  };
  return {ai,child,host,transport,close};
}

test('private model calls match out-of-order replies and cancel only the requested stream',async()=>{
  const work=[];
  const {ai,close,child}=pair(async request=>{
    const {prompt}=await request.json();
    const deferred=Promise.withResolvers();
    work.push({request,prompt,reply:()=>deferred.resolve(Response.json({text:prompt}))});
    return deferred.promise;
  });
  const controller=new AbortController();
  const first=ai.complete({prompt:'先发后到'});
  const cancelled=ai.complete({prompt:'中止',signal:controller.signal});
  const last=ai.complete({prompt:'后发先到'});
  await setImmediate();
  assert.equal(child.listenerCount('message'),1);
  assert.equal(work.length,3);
  assert.equal(work[0].request.headers.get('x-cytisus-dsh-session'),'abc');
  assert.equal(work[0].request.headers.get('x-cytisus-ai-token'),'s'.repeat(64));
  controller.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  await setImmediate();
  assert.deepEqual(work.map(w=>w.request.signal.aborted),[false,true,false]);
  work[1].reply();
  work[2].reply();
  assert.equal((await last).text,'后发先到');
  work[0].reply();
  assert.equal((await first).text,'先发后到');
  close();
});

test('disconnect drains all waiters and aborts host work without retrying',async()=>{
  const requests=[];
  const {ai,close,transport}=pair(request=>new Promise(resolve=>{
    requests.push(request);
    request.signal.addEventListener('abort',()=>resolve(new Response('late')));
  }));
  const controller=new AbortController();
  const pending=[ai.complete({prompt:'one'}),ai.complete({prompt:'two'})];
  await setImmediate();
  close();
  for(const p of pending)await assert.rejects(p,{code:'AI_BRIDGE_DISCONNECTED'});
  assert.ok(requests.every(r=>r.signal.aborted));
  await assert.rejects(transport(null,{body:'{}',headers:{},signal:controller.signal}),{code:'ERR_IPC_CHANNEL_CLOSED'});
  assert.equal(getEventListeners(controller.signal,'abort').length,0);
  assert.equal(requests.length,2);
});

test('IPC failure before dispatch and unexpected handler exceptions never expose prompt content',async()=>{
  const {ai,child,close}=pair(async()=>{throw Error('internal-body');});
  await assert.rejects(ai.complete({prompt:'private'}),{code:'AI_BRIDGE_FAILED',bridgeStatus:502});
  child.send=(_packet,cb)=>cb(Error('internal-body'));
  await assert.rejects(ai.complete({prompt:'private'}),{code:'AI_BRIDGE_DISCONNECTED'});
  child.send=()=>{throw Error('internal-body');};
  await assert.rejects(ai.complete({prompt:'private'}),{code:'AI_BRIDGE_DISCONNECTED'});
  close();
});
