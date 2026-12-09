const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
let createHost;
test.before(async()=>{({createHost}=await import('../host.js'));});
function fixture(){
    const emitter=new EventEmitter();
    const events={CONNECTION_PROFILE_LOADED:'profile',OAI_PRESET_CHANGED_AFTER:'preset',ONLINE_STATUS_CHANGED:'online'};
    const saved={id:'id',name:'<None> | /send {{user}}',mode:'cc',api:'openai',model:'chosen'};
    const select=new EventTarget();select.options=[{value:'id'}];select.value='';
    const connectButton={click:()=>{log.push('connect');emitter.emit('online','Connected');}};
    global.document={querySelector:selector=>selector==='#connection_profiles'?select:selector==='#api_button_openai'?connectButton:null};
    const values={api:'openai',model:'chosen','api-url':'https://example.invalid',proxy:'None','secret-id':'key-id'};
    const log=[];
    const commands=Object.fromEntries(Object.keys(values).map(key=>[key,{callback:async(args,value)=>{
        assert.equal(args.quiet,'true');
        if(value){values[key]=value;log.push(key);}
        return values[key];
    }}]));
    commands.profile={callback:()=>assert.fail('Names must never be evaluated as commands')};
    const presets=['A | /send {{char}}'];let selected='Old';
    const manager={getAllPresets:()=>presets,findPreset:name=>presets.includes(name)?'0':undefined,getSelectedPresetName:()=>selected,
        selectPreset:async()=>{await new Promise(r=>setTimeout(r,5));values.api='claude';values.model='preset';selected=presets[0];log.push('preset');emitter.emit('preset');}};
    const ctx={mainApi:'openai',characters:[{avatar:'a.png',name:'A'},{avatar:'a.png',name:'duplicate'}],
        extensionSettings:{connectionManager:{profiles:[saved],selectedProfile:null}},
        SlashCommandParser:{commands},eventTypes:events,eventSource:emitter,getPresetManager:()=>manager,selectCharacterById:async id=>{ctx.characterId=id;}};
    select.addEventListener('change',()=>{
        setTimeout(()=>{ctx.extensionSettings.connectionManager.selectedProfile=select.value;emitter.emit('profile',saved.name);},5);
    });
    const native={operation:Promise.resolve(),getPresetApplicationPromise(){return this.operation;}};
    const host=createHost(()=>ctx,{loadOpenAI:async()=>native,loadMain:async()=>({CONNECT_API_MAP:{openai:{button:'#api_button_openai'}}})});
    return {host,ctx,manager,values,log,emitter,saved,select,native,connectButton};
}
test('inventories deduplicate avatars and use only chat-completion presets',()=>{
    const {host,ctx}=fixture();assert.equal(host.characters().length,1);assert.equal(host.presets()[0].name,'A | /send {{char}}');
    assert.equal(host.profiles().length,1);ctx.extensionSettings.disabledExtensions=['connection-manager'];assert.equal(host.profiles().length,0);
});
test('native profile application uses stable ID, waits and cleans up its listener',async()=>{
    const {host,ctx,emitter,saved,select}=fixture();
    await host.applyProfile(saved);assert.equal(select.value,'id');assert.equal(ctx.extensionSettings.connectionManager.selectedProfile,'id');assert.equal(emitter.listenerCount('profile'),0);
});
test('a silently failed native profile command is detected',async()=>{
    const {host,values,saved,emitter}=fixture();values.model='wrong';
    await assert.rejects(host.applyProfile(saved),/연결 설정을 적용하지 못/);assert.equal(emitter.listenerCount('profile'),0);
});
test('preset callbacks finish before restoring the API/model and never modify saved profile data',async()=>{
    const {host,values,log,emitter,saved}=fixture();const before=JSON.stringify(saved);
    const snapshot=await host.captureConnection();await host.applyPreset(host.presets()[0]);await host.restoreConnection(snapshot);
    assert.equal(values.api,'openai');assert.equal(values.model,'chosen');assert.equal(log[0],'preset');assert.equal(JSON.stringify(saved),before);
    assert.equal(emitter.listenerCount('preset'),0);
});
test('legacy synchronous preset selection waits for its asynchronous final event',async()=>{
    const {host,manager,values}=fixture();const apply=manager.selectPreset;manager.selectPreset=()=>{apply();};
    const snapshot=await host.captureConnection();await host.applyPreset(host.presets()[0]);await host.restoreConnection(snapshot);assert.equal(values.model,'chosen');
});
test('deleted profile or preset is rejected before dispatch',async()=>{
    const {host,select,saved}=fixture();select.options=[];
    await assert.rejects(host.applyProfile(saved),/목록이 바뀌/);await assert.rejects(host.applyPreset({name:'deleted'}),/사라졌/);
});
test('profile loading timeout releases listeners and blocks later mutations until refresh',async()=>{
    const {host,emitter,saved,select}=fixture();select.dispatchEvent=()=>true;
    const real=global.setTimeout;global.setTimeout=(callback,delay,...args)=>real(callback,delay===30000?20:delay,...args);
    try{
        await assert.rejects(host.applyProfile(saved),error=>error.pending===true);
        assert.equal(emitter.listenerCount('profile'),0);assert.throws(()=>host.preflight({profile:saved}),/이전 적용 상태/);
    }finally{global.setTimeout=real;}
});
test('character indices are resolved from current avatar order and failed switch is detected',async()=>{
    const {host,ctx}=fixture();ctx.characters=[{avatar:'b.png'},{avatar:'a.png'}];
    await host.openCharacter('a.png');assert.equal(ctx.characterId,1);
    ctx.characterId=0;ctx.selectCharacterById=async()=>{};
    await assert.rejects(host.openCharacter('a.png'),/전환이 완료되지/);
});

test('unchanged connection values do not rotate the key or reset the API',async()=>{
    const {host,log}=fixture();
    const snapshot=await host.captureConnection();await host.restoreConnection(snapshot);
    assert.deepEqual(log,[]);
});
test('waits for native preset work after the loaded event before restoring connection',async()=>{
    const {host,manager,native,values,log,emitter}=fixture();
    const select=manager.selectPreset;
    manager.selectPreset=value=>{
        native.operation=(async()=>{await select(value);await new Promise(r=>setTimeout(r,15));values.model='late-preset-model';log.push('native-finished');})();
    };
    const snapshot=await host.captureConnection();await host.applyPreset(host.presets()[0]);await host.restoreConnection(snapshot);
    assert.equal(values.model,'chosen');assert.ok(log.indexOf('native-finished')<log.indexOf('model'));
    assert.equal(emitter.listenerCount('preset'),0);
});
test('profile completion waits for a pending saved preset before starting the random preset',async()=>{
    const {host,saved,native,log}=fixture();
    native.operation=new Promise(resolve=>setTimeout(()=>{log.push('profile-preset-finished');resolve();},20));
    await host.applyProfile(saved);log.push('profile-done');
    assert.deepEqual(log,['profile-preset-finished','profile-done']);
});
test('connect uses the native button and removes its status listener',async()=>{
    const {host,log,emitter}=fixture();await host.connect();
    assert.deepEqual(log,['connect']);assert.equal(emitter.listenerCount('online'),0);
});
test('failed connection stays an error and cleans up the status listener',async()=>{
    const {host,connectButton,emitter}=fixture();connectButton.click=()=>emitter.emit('online','no_connection');
    const real=global.setTimeout;global.setTimeout=(callback,delay,...args)=>real(callback,delay===15000?20:delay,...args);
    try{await assert.rejects(host.connect(),/연결을 확인하지 못/);assert.equal(emitter.listenerCount('online'),0);}
    finally{global.setTimeout=real;}
});

test('slow native chat hooks are not treated as a 30-second settings timeout',async()=>{
    const {host,ctx}=fixture();
    ctx.selectCharacterById=async id=>{ctx.characterId=id;await new Promise(resolve=>setTimeout(resolve,45));};
    const real=global.setTimeout;global.setTimeout=(callback,delay,...args)=>real(callback,delay===30000?10:delay,...args);
    try{await host.openCharacter('a.png');assert.equal(ctx.characterId,0);}
    finally{global.setTimeout=real;}
});
