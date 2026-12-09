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
    const host={profiles:()=>[profile],presets:()=>[preset],characters:()=>[character],mainApi:()=> 'openai',selectedPreset:()=> 'Prompt',
        preflight:()=>calls.push('preflight'),ensureSafe:async()=>calls.push('safe'),
        openCharacter:async avatar=>calls.push('character:'+avatar),applyProfile:async()=>calls.push('profile'),
        captureConnection:async()=>{calls.push('capture');return 'connection';},
        applyPreset:async()=>calls.push('preset'),restoreConnection:async value=>calls.push('restore:'+value),
        settlePreset:async()=>calls.push('settle'),connect:async()=>calls.push('connect')};
    return {host,calls,selection:{profile,preset,character}};
}
test('apply opens character, waits for profile/preset and restores connection in order', async()=>{
    const {host,calls,selection}=fixture();await core.applySelection(selection,host);
    assert.deepEqual(calls,['preflight','safe','character:c.png','safe','profile','capture','preset','restore:connection','settle','connect']);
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
    assert.deepEqual(calls,['preflight','safe','character:c.png','safe']);
});
test('failed profile stops preset application and reports possible partial changes',async()=>{
    const {host,calls,selection}=fixture();host.applyProfile=async()=>{throw Error('profile failed');};
    await assert.rejects(core.applySelection(selection,host),/일부 항목/);
    assert.equal(calls.includes('preset'),false);
});

test('a preset overridden during final connection is not reported as success',async()=>{
    const {host,selection}=fixture();host.connect=async()=>{host.selectedPreset=()=> 'Profile preset';};
    await assert.rejects(core.applySelection(selection,host),/연결 중 프리셋이 다시 변경/);
});
test('connection failure is reported after settings without pretending the apply succeeded',async()=>{
    const {host,selection}=fixture();host.connect=async()=>{throw Error('connection failed');};
    await assert.rejects(core.applySelection(selection,host),/connection failed.*일부 항목/);
});
