/**
 * dsh-cytisus client half: a global workbench panel plus its sidebar entry.
 *
 * The panel asks the host half for the private Cytisus runtime URL and mounts
 * the unmodified Cytisus web workbench in an iframe. The iframe keeps the
 * workbench's same-origin API and its own styling isolated from the harness.
 */
window.__ModuleLoader__.load({
  id: 'dsh-cytisus',
  factory: (require) => {
    const React = require('react');
    const {createPortal} = require('react-dom');
    const h = React.createElement;
    const NS = 'dsh-cytisus';
    const PANEL_ID = 'dsh-cytisus';
    const RUNTIME_PATH = '/plugins/cytisus/runtime';
    const experts = {
      qualitative: {label:'定性访谈与田野调查助手', color:'#7a46ee'},
      literature: {label:'文献综述助手', color:'#008a8a'},
    };

    const CSS = `
div:has(> [data-shell-overlay]):has(.cytisus-shell){grid-template-columns:0 minmax(0,1fr) 0!important}
div:has(> [data-shell-overlay]):has(.cytisus-shell)>div:has(+ div [data-global-panel]){visibility:hidden;pointer-events:none}
div:has(> [data-shell-overlay]):has(.cytisus-shell)>[data-side]{pointer-events:none}
.cytisus-shell{display:grid;grid-template-columns:clamp(220px,var(--cytisus-chat-width,32%),calc(100% - 730px)) 7px minmax(0,1fr);min-height:0;flex:1;overflow:hidden}
.cytisus-chat,.cytisus-workbench,.cytisus-chat-content{display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden}
.cytisus-chat-divider{cursor:col-resize;touch-action:none;background:linear-gradient(90deg,transparent 3px,var(--dsw-alias-border-l2,#ddd) 3px 4px,transparent 4px)}
.cytisus-chat-divider:hover,.cytisus-chat-divider:focus-visible,.cytisus-shell[data-resizing] .cytisus-chat-divider{background:var(--dsw-alias-brand-primary,#315ce8)}
.cytisus-shell[data-resizing]{user-select:none}
.cytisus-shell[data-resizing] iframe{pointer-events:none}
.cytisus-chat>.cytisus-retry{align-self:flex-start;margin:10px}
.cytisus-chat-content{flex:1}
.cytisus-chat-locked{margin:auto;padding:24px;display:grid;gap:10px;text-align:center;font-size:14px;line-height:1.7}
.cytisus-chat-locked span{opacity:.75;font-size:13px}
.cytisus-workbench{position:relative}
.cytisus-shell[data-research-assistants] [data-composer-card] [class$="_tools"] > *{display:none}
.cytisus-shell[data-research-assistants] [data-slot="conversation.input.left"] > *{display:none!important}
[data-cytisus-composer-pause] svg{display:none}
[data-cytisus-composer-pause]::after{content:'';display:block;width:11px;height:11px;border-radius:2px;background:currentColor}
[data-cytisus-composer-pause]:not(:disabled){cursor:pointer}
.cytisus-shell[data-research-assistants] [data-composer-overlay]{display:none}
.cytisus-expert-response button{border:0;background:transparent;cursor:pointer;font:inherit}
.cytisus-expert-response button{color:var(--dsw-alias-brand-primary,#315ce8);text-decoration:underline}
.cytisus-task-context{font-size:12px;color:var(--dsw-alias-label-secondary,#526179);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cytisus-expert-response small{display:block;margin-top:6px;color:var(--dsw-alias-label-secondary,#526179)}
.cytisus-expert-response button{text-align:left;overflow-wrap:anywhere;max-width:100%;padding:3px 0}
.cytisus-expert-response .cytisus-prompts{display:flex;flex-wrap:wrap;gap:5px;margin-top:9px}
.cytisus-prompts button{border:1px solid var(--dsw-alias-border-l2,#dbe2ec);border-radius:9px;padding:4px 8px;font-size:12px;text-decoration:none}
.cytisus-chat-heading{display:grid;gap:9px;padding:4px 13px 11px;border-bottom:1px solid var(--dsw-alias-border-l2,#e1e6ef)}
.cytisus-chat-expert{display:flex;align-items:center;gap:9px;padding:8px 10px;border-radius:12px;background:color-mix(in srgb,currentColor 8%,transparent);font-size:13px}
.cytisus-chat-actions{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.cytisus-chat-actions button,.cytisus-thread button{border:0;border-radius:7px;padding:5px 8px;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:12px}
.cytisus-chat-actions button:hover,.cytisus-thread button:hover{background:var(--dsw-alias-bg-layer-3,#edf1fa)}
.cytisus-chat-actions button:first-child{color:var(--dsw-alias-brand-primary,#315ce8);background:var(--dsw-alias-bg-layer-2,#f0f4fe)}
.cytisus-chat-actions button:disabled,.cytisus-thread button:disabled{opacity:.55;cursor:default}
.cytisus-chat-history,.cytisus-chat-transcript{flex:1;min-height:0;overflow:auto;padding:12px 14px;font-size:13px}
.cytisus-chat-history{border-bottom:1px solid var(--dsw-alias-border-l2,#e1e6ef)}
.cytisus-history-tabs{display:flex;gap:3px;padding:3px;margin-bottom:12px;border-radius:9px;background:var(--dsw-alias-bg-layer-2,#edf1fa)}
.cytisus-history-tabs button{flex:1;min-width:0;border:0;border-radius:7px;padding:6px;background:none;color:inherit;font:inherit;cursor:pointer}
.cytisus-history-tabs button[aria-pressed=true]{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-brand-primary,#315ce8);font-weight:650}
.cytisus-history-list{display:grid;gap:8px}
.cytisus-history-empty{margin:20px 0;text-align:center;color:var(--dsw-alias-label-secondary,#526179)}
.cytisus-thread{position:relative;min-width:0;padding:9px 10px 6px;border:1px solid var(--dsw-alias-border-l2,#e1e6ef);border-radius:10px}
.cytisus-thread[data-current]{border-color:var(--dsw-alias-brand-primary,#315ce8);background:var(--dsw-alias-bg-layer-2,#f3f6fd)}
.cytisus-thread .cytisus-thread-title,.cytisus-thread summary{display:block;width:100%;padding:0;text-align:left;font-size:13px;font-weight:650;cursor:pointer}
.cytisus-thread summary{display:list-item}
.cytisus-thread-meta{margin:5px 0 3px;font-size:11px;color:var(--dsw-alias-label-secondary,#526179)}
.cytisus-thread-preview{margin:0;color:var(--dsw-alias-label-secondary,#526179)}
.cytisus-thread-title,.cytisus-thread-preview{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cytisus-thread summary{overflow-wrap:anywhere}
.cytisus-thread-title::after{content:'';position:absolute;inset:0}
.cytisus-thread-actions{position:relative;display:flex;justify-content:flex-end;flex-wrap:wrap;gap:4px;margin-top:4px}
.cytisus-thread-actions button:last-child:hover{color:var(--dsw-alias-label-danger,#a03333)}
.cytisus-archived-turns{margin-top:10px}
.cytisus-turn{max-width:100%;margin:0 0 16px;overflow-wrap:anywhere;line-height:1.65;color:var(--dsw-alias-label-primary,#344155)}
.cytisus-turn:last-child{margin-bottom:0}
.cytisus-turn.user{width:fit-content;max-width:88%;margin-left:auto}
.cytisus-turn-label{display:flex;align-items:center;gap:7px;margin-bottom:5px;font-size:11px;font-weight:650;color:var(--dsw-alias-label-secondary,#526179)}
.cytisus-turn.user .cytisus-turn-label{justify-content:flex-end;padding-right:3px}
.cytisus-turn-body{margin:0;white-space:pre-wrap;border:0 solid var(--dsw-alias-border-l2,#d6dce6)}
.cytisus-turn.user .cytisus-turn-body{padding:9px 12px;border-right-width:2px;border-radius:12px 0 0 12px;background:var(--dsw-alias-bg-layer-3,#edf1fa)}
.cytisus-turn.assistant .cytisus-turn-body{padding-left:10px;border-left-width:2px}
.cytisus-turn-body ul{padding-left:18px;margin:5px 0}
.cytisus-research-composer [data-conversation-scroll] > :not([data-composer-seat]):not(.cytisus-chat-transcript){display:none!important}
.cytisus-research-composer .cytisus-chat-transcript{order:-1;flex:0 0 auto;overflow:visible}
.cytisus-research-composer.cytisus-history-open{flex:0 0 auto}
@media(max-width:960px){.cytisus-chat-divider{display:none}.cytisus-shell{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(230px,42%) minmax(0,1fr)}.cytisus-chat{border-right:0;border-bottom:1px solid var(--dsw-alias-border-l2,#ddd)}}
.cytisus-chat-divider{position:relative}
.cytisus-chat-collapse{position:absolute;z-index:2;top:76px;left:50%;transform:translateX(-50%);width:22px;height:32px;border:1px solid #cfd8e6;border-radius:6px;background:#fff;color:#29405f;cursor:pointer;font-size:18px;line-height:1}
.cytisus-chat-collapse:hover,.cytisus-chat-collapse:focus-visible{background:#eaf0fb}
.cytisus-shell[data-chat-collapsed]{grid-template-columns:0 28px minmax(0,1fr)}
.cytisus-shell[data-chat-collapsed] .cytisus-chat{visibility:hidden}
@media(max-width:960px){
  .cytisus-shell{grid-template-rows:minmax(230px,42%) 29px minmax(0,1fr)}
  .cytisus-shell[data-chat-collapsed]{grid-template-columns:minmax(0,1fr);grid-template-rows:0 29px minmax(0,1fr)}
  .cytisus-chat-divider{display:block;cursor:default;background:#eef2f8;touch-action:auto}
  .cytisus-chat-collapse{top:3px;height:23px;width:32px;transform:translateX(-50%) rotate(90deg)}
}
.cytisus-panel{display:flex;flex-direction:column;flex:1 1 auto;height:100%;min-height:0;width:100%;position:relative;overflow:hidden;background:var(--dsw-alias-bg-layer-1,#fff)}
.cytisus-frame{position:absolute;inset:0;display:block;width:100%;height:100%;min-height:0;border:0;background:#fff}
.cytisus-state{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:32px;text-align:center;color:var(--dsw-alias-label-secondary,#555);font-size:13px;line-height:1.6}
.cytisus-state strong{color:var(--dsw-alias-label-primary,#222);font-size:15px;font-weight:600}
.cytisus-state code{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;color:var(--dsw-alias-label-tertiary,#777);word-break:break-all}
.cytisus-spinner{width:22px;height:22px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2,#ddd);border-top-color:var(--dsw-alias-brand-primary,#4a7c59);animation:cytisus-spin .8s linear infinite}
 .cytisus-coding-track{display:block;position:relative;overflow:hidden;height:5px;margin-top:8px;border-radius:6px;background:var(--dsw-alias-border-l2,#e4e9f2)}
.cytisus-coding-track>span{display:block;height:100%;background:var(--dsw-alias-brand-primary,#3768df)}
.cytisus-coding-detail{font-size:13px;line-height:1.6;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#53617b)}
@media(prefers-reduced-motion:no-preference){
.cytisus-coding-track.is-working::after{content:'';position:absolute;inset:0;background:linear-gradient(100deg,transparent 28%,rgba(76,138,247,.36),transparent 72%);animation:cytisus-sweep 2.4s linear infinite}
@keyframes cytisus-sweep{from{transform:translateX(-80%)}to{transform:translateX(80%)}}
}
@keyframes cytisus-spin{to{transform:rotate(360deg)}}
.cytisus-retry{appearance:none;border:1px solid var(--dsw-alias-border-l2,#d0d0d0);background:var(--dsw-alias-bg-layer-2,#f6f6f6);color:var(--dsw-alias-label-primary,#222);border-radius:6px;padding:6px 14px;font-size:13px;cursor:pointer}
.cytisus-retry:hover{background:var(--dsw-alias-bg-layer-3,#eee)}
`;

    function injectCss() {
      if (typeof document === 'undefined') return;
      if (document.querySelector('style[data-plugin-css="dsh-cytisus"]')) return;
      const style = document.createElement('style');
      style.dataset.plugin = 'dsh-cytisus';
      style.dataset.pluginCss = 'dsh-cytisus';
      style.textContent = CSS;
      document.head.append(style);
    }

    async function loadRuntime(signal) {
      if (location.protocol === 'file:') {
        throw new Error('当前窗口使用 file:// 加载，无法访问本机插件路由。请通过 DeepSeek Harness 的 Web 界面打开。');
      }
      const response = await fetch(RUNTIME_PATH, { signal, headers: { Accept: 'application/json' } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.url) throw new Error(data.error || `插件服务返回 HTTP ${response.status}`);
      return data;
    }

    function workbenchUrl(data) {
      const url = new URL(data.url);
      url.searchParams.set('dsh', '1');
      if (data.researchAssistants===true) url.searchParams.set('researchExperts','1');
      const link = new URLSearchParams(location.search);
      if (link.get('panel') === 'approvals') {
        url.searchParams.set('panel', 'approvals');
        const id = link.get('chatId');
        if (/^[a-f0-9]{64}$/.test(id ?? '')) url.searchParams.set('chatId', id);
      }
      url.hash = new URLSearchParams({token: data.token}).toString();
      return url.href;
    }

    function Workbench({sessionId,onAssistantMode}) {
      const frame = React.useRef(null);
      const publishSession = React.useCallback(() => {
        const node = frame.current;
        if (node) node.contentWindow?.postMessage({type:'cytisus:dsh-session',sessionId},new URL(node.src).origin);
      },[sessionId]);
      React.useEffect(publishSession,[publishSession]);
      const [phase, setPhase] = React.useState({ status: 'loading' });
      const [attempt, setAttempt] = React.useState(0);
      React.useEffect(()=>{
        if (phase.status==='ready') onAssistantMode(phase.info.researchAssistants===true);
      },[phase,onAssistantMode]);

      React.useEffect(() => {
        const controller = new AbortController();
        let alive = true;
        setPhase({ status: 'loading' });
        loadRuntime(controller.signal).then(
          (data) => {
            if (!alive) return;
            try { console.info('[dsh-cytisus] 工作台地址', data.url); } catch { /* logging only */ }
            setPhase({ status: 'ready', src: workbenchUrl(data), info: data });
          },
          (error) => {
            if (!alive || controller.signal.aborted) return;
            setPhase({ status: 'error', message: error?.message || String(error) });
          },
        );
        return () => { alive = false; controller.abort(); };
      }, [attempt]);

      React.useEffect(() => {
        if (phase.status !== 'ready') return;
        let alive = true;
        // The host may restart the local service on a new port; follow it without a full page reload.
        const timer = setInterval(() => {
          loadRuntime().then((data) => {
            if (!alive) return;
            const src = workbenchUrl(data);
            setPhase((current) => current.status === 'ready' && current.src !== src ? { status: 'ready', src, info: data } : current);
          }, () => {});
        }, 15000);
        return () => { alive = false; clearInterval(timer); };
      }, [phase.status]);

      if (phase.status === 'loading') {
        return h('div', { className: 'cytisus-panel' },
          h('div', { className: 'cytisus-state' },
            h('div', { className: 'cytisus-spinner' }),
            h('strong', null, '正在启动 Cytisus 工作台'),
            h('span', null, '首次打开会在本机启动独立的数据目录与工作台服务。'),
          ),
        );
      }

      if (phase.status === 'error') {
        return h('div', { className: 'cytisus-panel' },
          h('div', { className: 'cytisus-state' },
            h('strong', null, 'Cytisus 工作台未能启动'),
            h('span', null, phase.message),
            h('button', { className: 'cytisus-retry', onClick: () => setAttempt((n) => n + 1) }, '重试'),
          ),
        );
      }

      return h('div', { className: 'cytisus-panel' },
        h('iframe', {
          className: 'cytisus-frame',
          ref: frame,
          onLoad: publishSession,
          src: phase.src,
          title: 'Cytisus 研究工作台',
          allow: 'clipboard-read; clipboard-write',
        }),
      );
    }

    // A failing child must stay a readable message inside our own cell instead
    // of letting the harness replace the whole panel with an empty box.
    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error) {
        return { error };
      }

      componentDidCatch(error) {
        try { console.error('[dsh-cytisus] 面板渲染失败', error); } catch { /* logging only */ }
      }

      render() {
        if (this.state.error) {
          return h('div', { className: 'cytisus-panel' },
            h('div', { className: 'cytisus-state' },
              h('strong', null, 'Cytisus 面板渲染失败'),
              h('span', null, this.state.error?.message || String(this.state.error)),
              h('button', { className: 'cytisus-retry', onClick: () => this.setState({ error: null }) }, '重试'),
            ),
          );
        }
        return h(Workbench, this.props);
      }
    }

    function CytisusIcon(props) {
      const size = props?.size ?? 16;
      return h('svg', {
        width: size,
        height: size,
        viewBox:'6 4 120 116',fill:'none',stroke:'currentColor',strokeWidth:3.4,
        strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true,
      },
        h('path',{d:'M13 43C21 46 25 39 31 40C43 38 46 55 59 63 M13 43C23 49 24 57 25 65C27 81 36 88 51 92C65 96 74 95 82 101 M34 63C45 57 62 74 73 91C82 105 99 115 111 111 M66 69C53 48 84 27 72 12C89 24 102 42 78 73 M77 81C86 57 104 67 119 64C106 73 105 89 84 91'}),
        h('circle',{cx:31,cy:48,r:1.85,fill:'currentColor',stroke:'none'}),
      );
    }

    function ChatTurn({type, role, children}) {
      const expert=Object.hasOwn(experts,role)?experts[role]:null;
      const assistant=type==='assistant';
      return h('div',{className:'cytisus-turn '+type},
        h('div',{className:'cytisus-turn-label'},
          assistant?h('span',{style:{color:expert?.color},'aria-hidden':true},h(CytisusIcon,{size:16})):null,
          assistant?(expert?.label??'研究助手'):'你'),
        h('div',{className:'cytisus-turn-body'},children));
    }

    function EvidenceList({items,locate,label}){
      const [limit,setLimit]=React.useState(6);
      if(!items?.length)return null;
      return h('div',null,
        h('small',null,label+' · '+items.length+' 处'),
        h('ul',null,items.slice(0,limit).map((item,index)=>
          h('li',{key:index},h('button',{type:'button',onClick:()=>locate(item)},
            (index+1)+'. '+item.name+' · '+(item.preview??item.quote.slice(0,200)),
            item.translation?h('small',null,'参考译文 · '+item.translation):null)))),
        items.length>limit?h('button',{type:'button',onClick:()=>setLimit(limit+12)},
          '查看更多（剩余 '+(items.length-limit)+' 处）'):null);
    }

    function ExpertResponse({research}) {
      const result=research?.result;
      if(!research?.busy&&!result)return null;
      const progress=research.progress;
      return h(ChatTurn,{type:'assistant',role:research.role},h('div',{className:'cytisus-expert-response'},
        h('div',{role:'status'},research.busy?(progress?.label??'研究助手正在处理…')+
          (progress?.total?`，已读 ${progress.completed} / ${progress.total} 份，还剩 ${progress.total-progress.completed} 份，请不要离开页面`:''):result.message),
        !research.busy&&result.resume?h('button',{type:'button',onClick:result.resume},'继续本次任务'):null,
        research.busy&&progress?.total?h('progress',{value:progress.completed,max:progress.total,'aria-label':'资料阅读进度'}):null,
        !research.busy&&result.coverage?h('small',null,'资料范围 · '+result.coverage):null,
        !research.busy?h(EvidenceList,{items:result.citations,locate:research.locate,
          label:result.citations?.[0]?.preview?'原词位置':'核对引文'}):null,
        !research.busy?h(EvidenceList,{items:result.hits,locate:research.locate,label:'全部原词位置'}):null,
        !research.busy&&research.suggest&&!result.resume?h('div',{className:'cytisus-prompts'},
          (result.citations?.length?['找反例','换种解释','说简单些']:['换种解释','说简单些']).map(label=>h('button',{key:label,type:'button',
            onClick:()=>research.suggest(label)},label))):null));
    }

    const composerButton='[data-composer-card] button[class$="_primary"][aria-busy]';

    function ResearchPanel({renderFactorySlot, returnToHarness, sessionSource,getInput}) {
      const session = React.useSyncExternalStore(sessionSource.subscribe,sessionSource.getSnapshot);
      const hero = !session?.key;
      const host = React.useRef(null);
      const [assistantMode,setAssistantMode]=React.useState(null);
      const [chats,setChats]=React.useState({projectId:null,active:null,items:[]});
      const [history,setHistory]=React.useState(null);
      const [storageError,setStorageError]=React.useState('');
      const nativeContent=React.useRef(null);
      const [scrollport,setScrollport]=React.useState(null);
      const [taskInfo,setTaskInfo]=React.useState('');
      // Keep navigation data out of persisted chats and model history.
      const evidenceByMessage=React.useRef(new WeakMap());
      const [binding,setBinding]=React.useState(null);
      const current=binding?.runId&&binding.projectId===chats.projectId
        ?chats.items.find(item=>item.id===chats.active&&!item.archived&&item.runId===binding.runId&&item.role===binding.role)
        :null;
      const canChat=assistantMode===true&&Boolean(current);
      const role=binding?.role??'qualitative';
      const [result,setResult]=React.useState(null);
      const [waiting,setWaiting]=React.useState(false);
      const [progress,setProgress]=React.useState(null);
      const [pausing,setPausing]=React.useState(false);
      const [codingProgress,setCodingProgress]=React.useState(null);
      const [codebookProgress,setCodebookProgress]=React.useState(null);
      const pending=React.useRef(null);
      const pauseTarget=waiting;
      const pausePending=pausing;
      const pauseLabel=pausePending?'正在暂停…':'暂停助手';
      React.useLayoutEffect(()=>{
        const content=nativeContent.current;
        if(!content||assistantMode!==true||!pauseTarget)return;
        const attributes=['aria-label','title','disabled','aria-disabled'];
        let button,original;
        const restore=()=>{
          if(!button)return;
          for(const [name,value] of Object.entries(original)){
            if(value===null)button.removeAttribute(name);
            else button.setAttribute(name,value);
          }
          button.removeAttribute('data-cytisus-composer-pause');
        };
        const sync=records=>{
          const next=content.querySelector(composerButton);
          if(next!==button){
            restore();
            button=next;
            original=button?Object.fromEntries(attributes.map(name=>[name,button.getAttribute(name)])):null;
          }else for(const record of records){
            if(record.target===button&&record.attributeName)original[record.attributeName]=button.getAttribute(record.attributeName);
          }
          if(button){
            button.setAttribute('data-cytisus-composer-pause','');
            button.setAttribute('aria-label',pauseLabel);
            button.setAttribute('title',pauseLabel);
            button.toggleAttribute('disabled',Boolean(pausePending));
            button.setAttribute('aria-disabled',String(Boolean(pausePending)));
          }
          observer.takeRecords();
        };
        const observer=new MutationObserver(sync);
        observer.observe(content,{subtree:true,childList:true,attributes:true,attributeFilter:attributes});
        sync([]);
        return()=>{observer.disconnect();restore();};
      },[assistantMode,pauseTarget,pausePending,pauseLabel]);
      
      const [chatCollapsed,setChatCollapsed]=React.useState(()=>sessionStorage.getItem('cytisus:chat-collapsed')==='1');
      const post=React.useCallback((data,transfer=[])=>{
        const frame=host.current?.querySelector('iframe');
        if(!frame?.contentWindow)return false;
        frame.contentWindow.postMessage(data,new URL(frame.src).origin,transfer);
        return true;
      },[]);
      const store=React.useRef(null);
      const drafts=React.useRef(new Map());
      // DSH shares the composer with its own chat. Restore its draft on exit.
      React.useLayoutEffect(()=>{
        if(!canChat)return;
        let composer;
        try{composer=getInput(session?.key);}catch{return;}
        if(!composer)return;
        const key=JSON.stringify([session?.key,binding.projectId,binding.runId,binding.role,current.id]);
        const previous=composer.state.getSnapshot()?.draft??'';
        composer.setDraft(drafts.current.get(key)??'');
        return()=>{
          const text=composer.state.getSnapshot()?.draft;
          if(text)drafts.current.set(key,text);
          else drafts.current.delete(key);
          composer.setDraft(previous);
        };
      },[canChat,binding,current?.id,session?.key,getInput]);
      const newThread=()=>({id:crypto.randomUUID(),role:binding.role,runId:binding.runId,messages:[],title:'新会话'});
      const exchange=React.useCallback(data=>new Promise((resolve,reject)=>{
        const channel=new MessageChannel();
        const timer=setTimeout(()=>{channel.port1.close();reject(Error('本机会话存储超时。'));},15000);
        channel.port1.onmessage=({data})=>{
          clearTimeout(timer);channel.port1.close();
          if(data.error)reject(Error(data.error));else resolve(data);
        };
        if(!post({type:'cytisus:chats',...data},[channel.port2])){
          clearTimeout(timer);channel.port1.close();reject(Error('会话存储暂时不可用。'));
        }
      }),[post]);
      React.useEffect(()=>{
        if(!binding?.runId)return;
        const {projectId,runId,role}=binding;
        let live=true;
        const key='cytisus:expert-chats:'+projectId;
        const selectTask=value=>{
          const matches=item=>!item.archived&&item.role===role&&(item.runId??null)===runId;
          const existing=value?.items.find(item=>item.id===binding.threadId&&matches(item))
            ??value?.items.find(item=>item.id===value.active&&matches(item))??value?.items.find(matches);
          if(existing)return {...value,active:existing.id};
          const next=newThread();
          return {projectId,active:next.id,items:[next,...(value?.items??[]).filter(item=>item.messages.length)]};
        };
        if(store.current?.projectId===projectId&&chats.projectId===projectId){
          setChats(value=>selectTask(value));
        }else{
          store.current=null;
          setChats({projectId:null,items:[],active:null});
          exchange({projectId}).then(({chats:saved,version})=>{
            if(!live)return;
            let legacy;
            if(!saved){
              try{legacy=JSON.parse(localStorage.getItem(key));}catch{}
              if(legacy?.projectId!==projectId||!Array.isArray(legacy.items))legacy=null;
            }
            store.current={projectId,version,legacy:legacy?key:null,tail:Promise.resolve()};
            setChats(selectTask(saved??legacy));
          }).catch(()=>{if(live)setStorageError('会话历史读取失败，请重新打开插件。');});
        }
        return()=>{live=false;};
      },[binding,exchange]);
      React.useEffect(()=>{
        const file=store.current;
        if(!file||file.projectId!==chats.projectId)return;
        file.tail=file.tail.then(async()=>{
          const saved=await exchange({projectId:file.projectId,chats,version:file.version});
          file.version=saved.version;
          if(file.legacy){localStorage.removeItem(file.legacy);file.legacy=null;}
          if(store.current===file)setStorageError('');
        }).catch(error=>{if(store.current===file)setStorageError(error.message);});
      },[chats,exchange]);
      React.useLayoutEffect(()=>{
        const content=nativeContent.current;
        if(!content||!canChat){setScrollport(null);return;}
        const locate=()=>setScrollport(content.querySelector('[data-conversation-scroll]'));
        locate();
        const observer=new MutationObserver(locate);
        observer.observe(content,{childList:true,subtree:true});
        return()=>observer.disconnect();
      },[canChat]);
      React.useLayoutEffect(()=>{
        if(scrollport&&history===null)scrollport.scrollTop=scrollport.scrollHeight;
      },[scrollport,current?.messages,history,waiting,result,progress,codingProgress?.stage,codebookProgress]);
      const updateThread=(id,projectId,update)=>setChats(value=>value.projectId!==projectId?value:{
        ...value,items:value.items.map(item=>item.id===id?update(item):item),
      });
      const resetView=()=>{
        evidenceByMessage.current=new WeakMap();
        setHistory(null);setResult(null);
        setProgress(null);
      };
      const startNew=()=>{
        if(!canChat||pending.current)return;
        const next=newThread();
        setChats(value=>({...value,active:next.id,items:[next,...value.items.filter(item=>item.id!==value.active||item.messages.length)]}));
        resetView();
      };
      const manage=(item,action)=>{
        if(pending.current)return;
        if(action==='open'&&(item.runId!==binding.runId||item.role!==binding.role)){
          post({type:'cytisus:open-thread',projectId:chats.projectId,threadId:item.id,runId:item.runId,role:item.role});
          return;
        }
        if(action==='delete'&&!window.confirm('永久删除这条会话？'))return;
        if(action==='clear'&&!window.confirm('清空当前会话的消息？'))return;
        setChats(value=>{
          if(action==='clear')return {...value,items:value.items.map(chat=>chat.id===item.id?{...chat,messages:[],title:'新会话'}:chat)};
          if(action==='open')return {...value,active:item.id};
          const items=action==='delete'?value.items.filter(chat=>chat.id!==item.id):
            value.items.map(chat=>chat.id===item.id?{...chat,archived:action==='archive'}:chat);
          if(value.active!==item.id||action==='restore')return {...value,items};
          const next=newThread();
          return {...value,active:next.id,items:[next,...items]};
        });
        if(action==='open'||action==='clear'||item.id===current?.id)resetView();
      };
      const send=(message,binding=current,retrying=false)=>{
        if(!canChat||pending.current||!message.trim()||!binding||binding.id!==current?.id)return false;
        setCodebookProgress(current=>current?.active?current:null);
        const {id,runId}=binding;
        const {projectId}=chats;
        const append=(type,text,answer)=>{
          const turn={type,text,...(type==='assistant'?{role:binding.role}:{})};
          if(answer?.citations?.length)evidenceByMessage.current.set(turn,answer);
          updateThread(id,projectId,item=>({
            ...item,title:item.messages.length||type!=='user'?item.title:[...text].slice(0,32).join(''),
            messages:[...item.messages,turn],
          }));
        };
        const channel=new MessageChannel();
        const recent=binding.messages.slice(-10).map(item=>({role:item.type,text:item.text.slice(0,240).toWellFormed()}));
        const followUp=evidenceByMessage.current.get(binding.messages.at(-1))?.followUp;
        if(!post({type:'cytisus:expert-request',role:binding.role,message,projectId,runId,history:recent,threadId:id,followUp},[channel.port2])){
          channel.port1.close();channel.port2.close();return false;
        }
        const timeout=()=>setTimeout(()=>{
          if(pending.current?.port!==channel.port1)return;
          channel.port1.postMessage({type:'pause'});channel.port1.close();
          pending.current=null;setPausing(false);setWaiting(false);setResult({message:'研究助手未收到回执，请在工作台确认状态。'});
          append('assistant','研究助手未收到回执，请在工作台确认状态。');
        },625_000);
        channel.port1.onmessage=({data})=>{
          if(pending.current?.port!==channel.port1)return;
          clearTimeout(pending.current.timer);
          if(data.progress){
            setProgress(data.progress);pending.current.timer=timeout();return;
          }
          channel.port1.close();pending.current=null;
          setPausing(false);setWaiting(false);
          if(data.paused){
            const note='已暂停。继续后，会重新读取本次问题所需的资料。';
            setResult({message:note,resume:()=>send(message,binding,true)});
            append('assistant',note);
            return;
          }
          if(!data.error&&data.result?.runId!==runId){
            setResult({message:'任务已切换，请重新提问。'});return;
          }
          setResult(data.error?{message:data.error}:data.result);
          append('assistant',data.error??data.result.message,data.result);
        };
        if(!retrying)append('user',message);
        pending.current={timer:timeout(),port:channel.port1};
        setHistory(null);setWaiting(true);setResult(null);setProgress(null);
        return true;
      };
      const toggleChat=React.useCallback(value=>{
        setChatCollapsed(value);
        sessionStorage.setItem('cytisus:chat-collapsed',value?'1':'0');
      },[]);
      React.useEffect(()=>{
        const input=()=>{try{return getInput(session?.key);}catch{return null;}};
        function focusComposer(event) {
          const frame=host.current?.querySelector('iframe');
          if(!frame||event.source!==frame.contentWindow||event.origin!==new URL(frame.src).origin) return;
          const data=event.data;
          if(data?.type==='cytisus:expert-workspace'&&typeof data.projectId==='string'){
            const valid=typeof data.runId==='string'&&data.runId&&Object.hasOwn(experts,data.role);
            setTaskInfo(valid?data.taskInfo??'':'');
            const next={projectId:data.projectId,runId:valid?data.runId:null,role:valid?data.role:null,threadId:data.threadId,version:data.taskVersion};
            if(binding&&binding.projectId===next.projectId&&binding.runId===next.runId&&binding.role===next.role&&binding.version===next.version)return;
            clearTimeout(pending.current?.timer);pending.current?.port.postMessage({type:'pause'});
            pending.current?.port.close();pending.current=null;setPausing(false);setWaiting(false);
            setBinding(next);
            resetView();setCodingProgress(null);setCodebookProgress(null);
            return;
          }
          if(!canChat)return;
          if(data?.type==='cytisus:expert-fill-draft'){
            if(data.projectId!==chats.projectId||data.runId!==current.runId||
              typeof data.text!=='string'||!data.text.trim()||data.text.trim().length>4000)return;
            const composer=input();
            if(!composer)return;
            composer.setDraft(data.text);
            setHistory(null);
          }else if(data?.type==='cytisus:codebook-progress'&&data.projectId===chats.projectId&&current.runId===data.runId&&typeof data.progress?.label==='string'){
            setCodebookProgress(data);
            return;
          }else if(data?.type==='cytisus:expert-coding-progress'&&data.projectId===chats.projectId&&current?.runId===data.runId){
            setCodingProgress(['running','paused','offline'].includes(data.stage)&&Number.isFinite(data.percent)?data:null);
            return;
          }else if(data?.type==='cytisus:expert-report-ready'&&data.projectId===chats.projectId&&
            current?.runId===data.runId&&!pending.current){
            const message='编码建议已复核。请在「研究」中点击「编码完成，进入报告」。';
            updateThread(current.id,chats.projectId,item=>({...item,messages:[...item.messages,{type:'assistant',text:message,role:current.role}]}));
            setResult({message});
            return;
          }else if(data?.type!=='cytisus:focus-chat')return;
          toggleChat(false);
          requestAnimationFrame(()=>input()?.focus());
        }
        window.addEventListener('message',focusComposer);
        return ()=>window.removeEventListener('message',focusComposer);
      },[getInput,session?.key,toggleChat,chats.projectId,current,send,assistantMode,binding]);
      React.useEffect(()=>()=>{clearTimeout(pending.current?.timer);pending.current?.port.close();},[]);
      const submitNative=event=>{
        event.preventDefault();event.stopPropagation();
        if(!canChat||pending.current)return;
        let composer;
        try{composer=getInput(session?.key);}catch{return;}
        const draft=composer?.state.getSnapshot();
        if(!draft)return;
        if(draft.draft.trim().length>4000){
          setHistory(null);setResult({message:'请把消息控制在 4,000 字以内，草稿已保留。'});
          return;
        }
        if(draft.attachmentIds.length||draft.occurrences?.length){
          setResult({message:'请先在 Cytisus 导入资料，并在研究工具包中选入本次研究。'});
          return;
        }
        const message=draft.draft.trim();
        if(send(message))composer.setDraft('');
      };
      const pauseFromComposer=event=>{
        event.preventDefault();event.stopPropagation();
        if(pausePending)return;
        setPausing(true);
        pending.current?.port.postMessage({type:'pause'});
      };
      const suggest=label=>{
        let composer;
        try{composer=getInput(session?.key);}catch{return;}
        if(!composer||pending.current)return;
        const previous=composer.state.getSnapshot()?.draft??'';
        const text=previous?previous+'\n'+label:label;
        if(text.length>4000){composer.focus?.();return;}
        composer.setDraft(text);
        composer.focus?.();
      };
      const scope={role,result,progress,busy:waiting,suggest:result?.runId?suggest:null,
        locate:citation=>post({type:'cytisus:expert-locate',projectId:chats.projectId,runId:current.runId,role,citation})};
      const heading=h('header',{className:'cytisus-chat-heading'},
        h('div',{className:'cytisus-chat-expert',style:{color:experts[role].color}},
          h(CytisusIcon,{size:25}),h('strong',null,binding?.runId?experts[role].label:'研究助手')),
        taskInfo?h('div',{className:'cytisus-task-context',title:taskInfo},taskInfo):null,
        h('div',{className:'cytisus-chat-actions'},
          h('button',{type:'button',disabled:waiting||!chats.projectId,onClick:startNew},'+ 新建会话'),
          h('button',{type:'button','aria-expanded':history!==null,onClick:()=>setHistory(history===null?'active':null)},'会话历史'),
          h('button',{type:'button',disabled:waiting||!current?.messages.length,onClick:()=>manage(current,'clear')},'清空当前会话')),
        storageError?h('small',{role:'alert'},storageError):null);
      const visibleThreads=chats.items.filter(item=>Boolean(item.archived)===(history==='archived')&&item.messages.length);
      const historyView=history!==null?h('section',{className:'cytisus-chat-history','aria-label':'会话历史'},
        h('div',{className:'cytisus-history-tabs','aria-label':'会话筛选'},
          h('button',{type:'button','aria-pressed':history==='active',onClick:()=>setHistory('active')},'最近会话'),
          h('button',{type:'button','aria-pressed':history==='archived',onClick:()=>setHistory('archived')},'已归档')),
        visibleThreads.length?h('div',{className:'cytisus-history-list'},visibleThreads.map(item=>{
          const selected=item.id===current?.id;
          return h('article',{key:item.id,className:'cytisus-thread','data-current':selected||undefined},
            item.archived||!item.runId?h('details',null,h('summary',null,item.title),
              h('div',{className:'cytisus-archived-turns'},item.messages.map((message,index)=>
                h(ChatTurn,{key:index,type:message.type,role:message.role},message.text)))):
              h('button',{type:'button',className:'cytisus-thread-title',disabled:waiting,'aria-current':selected,
                onClick:()=>manage(item,'open'),title:item.title},item.title),
            h('p',{className:'cytisus-thread-meta'},experts[item.role]?.label??'研究助手'),
            h('p',{className:'cytisus-thread-preview'},item.messages.at(-1)?.text),
            h('div',{className:'cytisus-thread-actions'},
              h('button',{type:'button',disabled:waiting,onClick:()=>manage(item,item.archived?'restore':'archive')},item.archived?'恢复':'归档'),
              h('button',{type:'button',disabled:waiting,onClick:()=>manage(item,'delete')},'删除')));
        })):h('p',{className:'cytisus-history-empty'},history==='archived'?'暂无归档会话':'暂无会话记录')
      ):null;
      const transcript=h('div',{className:'cytisus-chat-transcript',role:'log','aria-label':'研究会话消息'},
        current?.messages.map((item,index)=>{
          if(item.type==='assistant'&&index===current.messages.length-1&&item.text===result?.message)return null;
          const saved=evidenceByMessage.current.get(item);
          return saved?h(ExpertResponse,{key:index,research:{role,result:saved,locate:scope.locate}}):
            h(ChatTurn,{key:index,type:item.type,role:item.role},item.text);
        }),
        h(ExpertResponse,{key:'latest-'+current?.messages.length,research:scope}),
        codebookProgress?.projectId===chats.projectId?h(ChatTurn,{type:'assistant',role:codebookProgress.role},
          h('div',{role:'status'},codebookProgress.progress.label+
            (codebookProgress.progress.total>0?` · 已读 ${codebookProgress.progress.completed} / ${codebookProgress.progress.total} 份`:''),
          codebookProgress.active?h('progress',{max:codebookProgress.progress.total||undefined,
            value:codebookProgress.progress.total?codebookProgress.progress.completed:undefined,'aria-label':'码本生成进度'}):null)):null,
        !waiting&&codingProgress&&codingProgress.projectId===chats.projectId&&codingProgress.runId===current?.runId?
          h(ChatTurn,{type:'assistant',role},h('div',{role:'status'},
            (codingProgress.stage==='offline'?'进度暂时不可用':codingProgress.stage==='paused'?'编码已暂停':codingProgress.pausing?'正在暂停':'正在编码')+` · 已处理 ${codingProgress.percent}%`+
              (codingProgress.failed?' · '+codingProgress.failed+' 份待补跑':''),
            codingProgress.stage!=='paused'&&!codingProgress.pausing&&typeof codingProgress.activity==='string'?
              h('div',{className:'cytisus-coding-detail','aria-live':'off'},codingProgress.activity):null,
            h('div',{className:'cytisus-coding-track'+(codingProgress.stage==='running'&&!codingProgress.pausing?' is-working':''),
              role:'progressbar','aria-valuenow':codingProgress.percent,'aria-label':'当前研究任务编码进度'},
              h('span',{style:{width:codingProgress.percent+'%'}})))):null);
      const resize = width => {
        const shell=host.current;
        const bounded=Math.max(220,Math.min(width,shell.clientWidth-737));
        shell.style.setProperty('--cytisus-chat-width',(100*bounded/shell.clientWidth)+'%');
      };
      const divider = {
        className:'cytisus-chat-divider', role:'separator', tabIndex:0, 'aria-orientation':'vertical',
        'aria-label':'调整 DSH 对话和正文宽度',
        onPointerDown:event=>{
          if(chatCollapsed||window.matchMedia('(max-width:960px)').matches||event.button!==0||event.target.closest('button'))return;
          event.preventDefault();
          event.currentTarget.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
          host.current.dataset.resizing='';
        },
        onPointerMove:event=>{
          if(event.currentTarget.hasPointerCapture(event.pointerId))resize(event.clientX-host.current.getBoundingClientRect().left);
        },
        onLostPointerCapture:()=>{if(host.current)delete host.current.dataset.resizing;},
        onKeyDown:event=>{
          if(chatCollapsed||window.matchMedia('(max-width:960px)').matches||event.target!==event.currentTarget||!['ArrowLeft','ArrowRight'].includes(event.key))return;
          event.preventDefault();
          resize(host.current.firstElementChild.getBoundingClientRect().width+(event.key==='ArrowLeft'?-20:20));
        },
      };
      return h('div', {className:'cytisus-shell',ref:host,
        'data-research-assistants':assistantMode!==false||undefined,'data-chat-collapsed':chatCollapsed||undefined},
        h('div', {className:'cytisus-chat',id:'cytisus-chat',inert:chatCollapsed},
          h('button', {type:'button', className:'cytisus-retry', onClick:returnToHarness}, '返回'),
          canChat?heading:h('div',{className:'cytisus-chat-locked',role:'status'},
            h('strong',null,'研究助手'),
            h('span',null,assistantMode===false?'当前工作台未启用研究助手。':
              !binding?'正在读取研究项目…':binding.runId?storageError||'正在加载项目会话…':
              '请先在「研究」中创建或选择研究项目。项目选定后，对应的助手会在这里与你对话。')),
          canChat?(historyView??(scrollport?createPortal(transcript,scrollport):transcript)):null,
          canChat?h('div', {ref:nativeContent,className:'cytisus-chat-content cytisus-research-composer'+
            (history!==null?' cytisus-history-open':''),
            onKeyDownCapture:event=>{
              if(event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing&&
                event.target.closest('[data-composer-card] [contenteditable=true]'))submitNative(event);
            },
            onClickCapture:event=>{
              if(!event.target.closest(composerButton))return;
              if(pauseTarget)pauseFromComposer(event);
              else submitNative(event);
            },
            onPasteCapture:event=>{if(event.clipboardData.files.length)event.preventDefault();},
            onDropCapture:event=>{if(event.dataTransfer.files.length)event.preventDefault();},
          },renderFactorySlot('conversation.content',{variant:'embedded',phase:'active',hero})):null),
        h('div', divider,h('button',{type:'button',className:'cytisus-chat-collapse',
          'aria-controls':'cytisus-chat','aria-expanded':!chatCollapsed,
          'aria-label':chatCollapsed?'展开 DSH 对话':'收起 DSH 对话',
          onClick:()=>toggleChat(!chatCollapsed)},chatCollapsed?'›':'‹')),
        h('div', {className:'cytisus-workbench'}, h(PanelBoundary, {sessionId:session?.key ?? null,onAssistantMode:setAssistantMode})));
    }

    function apply(ctx) {
      injectCss();
      // The documented contribution path waits for the owning slot to exist; a
      // bare register can land before the layout declares `main` and be lost.
      const contribute = (slot, callback) => {
        if (typeof ctx.slots.inject === 'function') {
          try {
            ctx.slots.inject(slot, callback);
            return;
          } catch (error) {
            try { console.warn('[dsh-cytisus] slot inject 失败，改为直接注册', slot, error); } catch { /* logging only */ }
          }
        }
        callback();
      };
      contribute('main', () => ctx.slots.register({
        name:'main', key:PANEL_ID,
        inject:()=>({returnToHarness:()=>ctx.layout.selectPanel(null),sessionSource:ctx.uiSession.adapter.current,
          getInput:id=>id?ctx.get('conversation')?.input.for(ctx.sessions.scope(id)):null}),
      }, ResearchPanel));
      contribute('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: PANEL_ID, order: 60, label: 'Cytisus' },
        CytisusIcon,
      ));
    }

    return { name: NS, inject: ['slots','layout','uiSession','sessions'], apply };
  },
});
