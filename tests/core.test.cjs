const test = require('node:test');
const assert = require('node:assert/strict');
let core;
test.before(async () => { core = await import('../core.js'); });

test('random selection handles zero/one candidates and avoids immediate repeats', () => {
    assert.equal(core.pick([], 'a'), null);
    assert.deepEqual(core.pick([{id:'a'}], 'a'), {id:'a'});
    for (let i=0;i<100;i++) assert.equal(core.pick([{id:'a'},{id:'b'}], 'a').id, 'b');
});
test('classification checks every saved session and excludes greeting-only chats', async () => {
    const classify = data => core.classifyCharacter({avatar:'A.png'}, () => ({}), async () => data);
    assert.equal(await classify([{chat_items:1},{chat_items:4}]), 'played');
    assert.equal(await classify([{chat_items:1},{chat_items:0}]), 'new');
    assert.equal(await classify([]), 'new');
    assert.equal(await classify({first:{chat_items:1},second:{chat_items:2}}), 'played');
    assert.equal(await classify([{file_name:'bad'}]), 'unknown');
    assert.equal(await classify(null), 'unknown');
});
test('missing directory requires fresh zero-size metadata; current unsaved 1:1 counts', async () => {
    const character = {avatar:'A.png'};
    let calls=0;
    const request=async path=>{calls++;return path.endsWith('/chats')?{error:true}:{avatar:'A.png',chat_size:0};};
    assert.equal(await core.classifyCharacter(character,()=>({}),request),'new');
    assert.equal(calls,2);
    const ctx={characters:[character],characterId:0,chat:[{},{}]};
    assert.equal(await core.classifyCharacter(character,()=>ctx,request),'played');
    assert.equal(calls,2);
    ctx.groupId='group';
    assert.equal(await core.classifyCharacter(character,()=>ctx,request),'new');
    assert.equal(await core.classifyCharacter(character,()=>({}),async p=>p.endsWith('/chats')?{error:true}:{avatar:'A.png',chat_size:99}),'unknown');
});
test('bounded scan uses three workers and treats failures as unknown', async () => {
    let pending=0,maximum=0;
    const result=await core.scanCharacters(Array.from({length:8},(_,i)=>({avatar:String(i)})),async c=>{
        maximum=Math.max(maximum,++pending);
        await new Promise(resolve=>setTimeout(resolve,5));pending--;
        if(c.avatar==='2')throw Error('failed');return 'new';
    },new AbortController().signal);
    assert.equal(maximum,3);assert.equal(result.size,8);assert.equal(result.get('2'),'unknown');
});
test('closing a scan stops queued requests and ignores unfinished results', async () => {
    const abort=new AbortController();let count=0;
    const result=await core.scanCharacters(Array.from({length:12},(_,i)=>({avatar:String(i)})),async()=>{
        count++;await new Promise(resolve=>setTimeout(resolve,5));abort.abort();return 'new';
    },abort.signal);
    assert.equal(count,3);assert.equal(result.size,0);
});

function fixture() {
    const calls=[];const profile={id:'p',name:'Profile',mode:'cc'},preset={id:'q',name:'Prompt'},character={avatar:'c.png',name:'Char'};
    const host={profiles:()=>[profile],presets:()=>[preset],characters:()=>[character],mainApi:()=> 'openai',selectedPreset:()=> 'Prompt',selectedProfile:()=> 'p',
        preflight:()=>calls.push('preflight'),ensureSafe:async()=>calls.push('safe'),
        openCharacter:async avatar=>calls.push('character:'+avatar),applyProfile:async()=>calls.push('profile'),
        captureConnection:async()=>{calls.push('capture');return 'connection';},
        applyPreset:async()=>calls.push('preset'),restoreConnection:async value=>calls.push('restore:'+value),
        settlePreset:async()=>calls.push('settle'),connect:async()=>calls.push('connect')};
    return {host,calls,selection:{profile,preset,character}};
}
test('apply prepares profile, preset and connection before opening the character', async()=>{
    const {host,calls,selection}=fixture();await core.applySelection(selection,host);
    assert.deepEqual(calls,['preflight','safe','profile','capture','preset','restore:connection','settle','connect','capture','safe','character:c.png','capture']);
});
test('deleted selections and incompatible profiles are rejected before mutation',async()=>{
    const {host,calls,selection}=fixture();host.presets=()=>[];
    await assert.rejects(core.applySelection(selection,host),/프리셋이 없어/);assert.deepEqual(calls,[]);
    host.presets=()=>[selection.preset];selection.profile.mode='tc';
    await assert.rejects(core.applySelection(selection,host),/채팅 완성용/);assert.deepEqual(calls,[]);
});
test('generation/draft guard rejects before any character/profile changes',async()=>{
    const {host,calls,selection}=fixture();host.ensureSafe=async()=>{throw Error('busy');};
    await assert.rejects(core.applySelection(selection,host),/busy/);assert.deepEqual(calls,['preflight']);
});
test('single field applies without requiring unused inventories',async()=>{
    const {host,calls,selection}=fixture();host.profiles=host.presets=()=>[];
    await core.applySelection({character:selection.character},host);
    assert.deepEqual(calls,['preflight','safe','safe','character:c.png']);
});
test('failed profile stops preset application and reports possible partial changes',async()=>{
    const {host,calls,selection}=fixture();host.applyProfile=async()=>{throw Error('profile failed');};
    await assert.rejects(core.applySelection(selection,host),/일부 항목/);
    assert.equal(calls.includes('preset'),false);assert.equal(calls.includes('character:c.png'),false);
});

test('a preset overridden during final connection is not reported as success',async()=>{
    const {host,selection}=fixture();host.connect=async()=>{host.selectedPreset=()=> 'Profile preset';};
    await assert.rejects(core.applySelection(selection,host),/연결 중 프리셋이 다시 변경/);
});
test('connection failure is reported after settings without pretending the apply succeeded',async()=>{
    const {host,selection}=fixture();host.connect=async()=>{throw Error('connection failed');};
    await assert.rejects(core.applySelection(selection,host),/connection failed.*일부 항목/);
});

test('handoff happens with settings ready, before a slow chat-open hook starts',async()=>{
    const {host,selection,calls}=fixture();
    let release, started;
    const opened=new Promise(resolve=>{started=resolve;});
    host.openCharacter=async()=>{
        assert.ok(calls.includes('connect'));assert.equal(calls.at(-1),'handoff');
        calls.push('translation-start');started();
        await new Promise(resolve=>{release=resolve;});
        calls.push('translation-finished');
    };
    const applying=core.applySelection(selection,host,()=>calls.push('handoff'));
    await opened;
    assert.equal(calls.at(-1),'translation-start');
    release();await applying;
    assert.deepEqual(calls.slice(calls.indexOf('translation-start')),['translation-start','translation-finished','capture']);
});
test('connection failure never opens a chat or hands off the picker',async()=>{
    const {host,selection,calls}=fixture();host.connect=async()=>{throw Error('offline');};
    await assert.rejects(core.applySelection(selection,host,()=>calls.push('handoff')),/offline/);
    assert.equal(calls.includes('handoff'),false);assert.equal(calls.includes('character:c.png'),false);
});
test('character-bound settings report conflicts without reapplying during translation',async()=>{
    const {host,selection,calls}=fixture();
    host.openCharacter=async()=>{calls.push('chat');host.selectedPreset=()=> 'Bound preset';};
    await assert.rejects(core.applySelection(selection,host),/채팅을 여는 중 연결이나 프리셋이 변경/);
    assert.deepEqual(calls.slice(calls.indexOf('chat')),['chat']);
    assert.equal(calls.filter(call=>call==='preset').length,1);
});

test('checkbox preferences default to all enabled and retain explicit exclusions',()=>{
    assert.deepEqual(core.normalizeEnabled(),{profile:true,preset:true,character:true});
    assert.deepEqual(core.normalizeEnabled({preset:false}),{profile:true,preset:false,character:true});
    assert.deepEqual(core.normalizeEnabled(null),{profile:true,preset:true,character:true});
});
test('all eight checkbox combinations reroll only checked fields',()=>{
    const kinds=core.PICKER_KINDS;
    for(let mask=0;mask<8;mask++){
        const enabled=Object.fromEntries(kinds.map((kind,i)=>[kind,Boolean(mask&(1<<i))]));
        const previous={profile:{id:'old-p'},preset:{id:'old-q'},character:{avatar:'old-c'}};
        const calls=[];
        const next=core.drawSelection(previous,enabled,'all',kind=>{
            calls.push(kind);return [previous[kind],kind==='character'?{avatar:'new-c'}:{id:'new-'+kind}];
        });
        assert.deepEqual(calls,kinds.filter(kind=>enabled[kind]));
        for(const kind of kinds){
            if(enabled[kind])assert.notDeepEqual(next[kind],previous[kind]);
            else assert.equal(next[kind],previous[kind]);
        }
        assert.equal(previous.profile.id,'old-p');
    }
});
test('individual rerolls cannot draw an unchecked item or change other results',()=>{
    const previous={profile:{id:'p'},preset:{id:'q'},character:{avatar:'c'}};
    const enabled={profile:true,preset:false,character:true};
    assert.deepEqual(core.drawSelection(previous,enabled,'preset',()=>assert.fail('unchecked request')),previous);
    const next=core.drawSelection(previous,enabled,'character',()=>[{avatar:'d'}]);
    assert.equal(next.profile,previous.profile);assert.equal(next.preset,previous.preset);assert.equal(next.character.avatar,'d');
});
test('unchecked stale results never reach application in any checkbox combination',async()=>{
    for(let mask=0;mask<8;mask++){
        const {host,calls,selection}=fixture();
        const enabled=Object.fromEntries(core.PICKER_KINDS.map((kind,i)=>[kind,Boolean(mask&(1<<i))]));
        const selected=core.checkedSelection(selection,enabled);
        if(!mask){await assert.rejects(core.applySelection(selected,host),/먼저 항목/);assert.deepEqual(calls,[]);continue;}
        await core.applySelection(selected,host);
        assert.equal(calls.includes('profile'),enabled.profile);
        assert.equal(calls.includes('preset'),enabled.preset);
        assert.equal(calls.includes('character:c.png'),enabled.character);
    }
});
