const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright');
let browser;
test.before(async()=>{browser=await chromium.launch({executablePath:process.env.POPUP_CHROMIUM,args:['--no-sandbox']});});
test.after(async()=>{await browser?.close();});
const root=path.resolve(__dirname,'..');
async function fixture({histories={},characters=['A','B','C'],profiles=['P1','P2'],presets=['Prompt1','Prompt2'],slow=0}={}){
    const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    page.setDefaultTimeout(6000);
    const requests=[],errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('http://silly.test/**',async route=>{
        const url=new URL(route.request().url());
        if(url.pathname==='/script.js')return route.fulfill({contentType:'text/javascript',body:'export const isGenerating=()=>window.generating; export const isChatSaving=false; export const CONNECT_API_MAP={openai:{button:"#api_button_openai"}};'});
        if(url.pathname==='/scripts/openai.js')return route.fulfill({contentType:'text/javascript',body:'const idle=Promise.resolve(); export const getPresetApplicationPromise=()=>window.presetOperation||idle;'});
        if(url.pathname.startsWith('/extension/')){
            const file=path.join(root,path.basename(url.pathname));
            return route.fulfill({contentType:file.endsWith('.css')?'text/css':'text/javascript',body:fs.readFileSync(file,'utf8')});
        }
        if(url.pathname.startsWith('/api/')){
            const body=route.request().postDataJSON();requests.push({path:url.pathname,body});
            if(slow)await new Promise(resolve=>setTimeout(resolve,slow));
            if(url.pathname.endsWith('/get'))return route.fulfill({json:{avatar:body.avatar_url,chat_size:0}});
            const history=histories[body.avatar_url]??[];
            if(history==='fail')return route.fulfill({status:500,body:'error'});
            return route.fulfill({json:history});
        }
        if(url.pathname==='/thumbnail')return route.fulfill({status:404,body:''});
        return route.fulfill({contentType:'text/html',body:`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/extension/style.css"><style>body{--SmartThemeBlurTintColor:#f8f4e8;--SmartThemeBodyColor:#43394f;--SmartThemeBorderColor:#d8d0df;background:#eee}</style><div class="drawer"><button class="drawer-toggle" id="fixture-toggle">Extensions</button><div class="drawer-content openDrawer"><div id="extensions_settings2"></div></div></div><button id="api_button_openai">Connect</button><div id="extensionsMenu"></div><select id="connection_profiles"></select><textarea id="send_textarea"></textarea><div id="chat">Original chat</div>`});
    });
    await page.goto('http://silly.test/');
    await page.evaluate(({characters,profiles,presets})=>{
        const handlers=new Map();
        const events={APP_READY:'ready',CONNECTION_PROFILE_LOADED:'profile-loaded',OAI_PRESET_CHANGED_AFTER:'preset-loaded',ONLINE_STATUS_CHANGED:'online'};
        window.log=[];window.generating=false;window.presetDelay=10;
        window.connection={api:'openai',model:'original-model','api-url':'https://example.invalid',proxy:'None','secret-id':'key-reference'};
        const source={profiles:profiles.map((name,i)=>({id:'p'+i,name,mode:'cc',api:'openai',model:'model'+i})),selectedProfile:null};
        window.names=presets;
        window.selectedPreset='Original';
        const manager={
            getAllPresets:()=>window.names,
            findPreset:name=>window.names.includes(name)?String(window.names.indexOf(name)):undefined,
            getSelectedPresetName:()=>window.selectedPreset,
            selectPreset:async value=>{
                log.push('preset-start');await new Promise(r=>setTimeout(r,window.presetDelay));
                connection.api='claude';connection.model='preset-model';window.selectedPreset=names[Number(value)];
                log.push('preset-end');await ctx.eventSource.emit(events.OAI_PRESET_CHANGED_AFTER);
            },
        };
        const commands=Object.fromEntries(Object.keys(connection).map(key=>[key,{callback:async(_,value)=>{
            if(value){log.push('set:'+key+':'+value);connection[key]=value;}
            return connection[key];
        }}]));
        commands.profile={callback:()=>{throw Error('Never parse profile names');}};
        window.ctx={
            characters:characters.map(name=>({name,avatar:name+'.png'})),characterId:undefined,groupId:null,chat:[],mainApi:'openai',
            extensionSettings:{connectionManager:source},saveSettingsDebounced:()=>{},getRequestHeaders:()=>({'Content-Type':'application/json'}),
            getPresetManager:id=>id==='openai'?manager:undefined,SlashCommandParser:{commands},eventTypes:events,
            eventSource:{on(event,handler){if(!handlers.has(event))handlers.set(event,new Set());handlers.get(event).add(handler);},
                removeListener(event,handler){handlers.get(event)?.delete(handler);},
                async emit(event,...args){for(const handler of handlers.get(event)||[])await handler(...args);}},
            selectCharacterById:async id=>{log.push('character:'+ctx.characters[id].avatar);ctx.characterId=id;ctx.groupId=null;},
        };
        window.handlerCount=()=>[...handlers.values()].reduce((sum,set)=>sum+set.size,0);
        const select=document.getElementById('connection_profiles');
        for(const profile of source.profiles)select.add(new Option(profile.name,profile.id));
        select.addEventListener('change',async()=>{
            const profile=source.profiles.find(p=>p.id===select.value);
            log.push('profile-start');await new Promise(r=>setTimeout(r,20));
            source.selectedProfile=profile.id;connection.api=profile.api;connection.model=profile.model;
            ctx.mainApi=profile.mode==='cc'?'openai':'textgenerationwebui';
            log.push('profile-end');await ctx.eventSource.emit(events.CONNECTION_PROFILE_LOADED,profile.name);
        });
        document.getElementById('api_button_openai').addEventListener('click',()=>{log.push('connect');ctx.eventSource.emit(events.ONLINE_STATUS_CHANGED,'Connected');});
        document.getElementById('fixture-toggle').addEventListener('click',()=>{document.querySelector('.drawer-content').classList.toggle('openDrawer');});
        window.SillyTavern={getContext:()=>ctx};
    },{characters,profiles,presets});
    await page.evaluate(()=>import('/extension/index.js'));
    assert.equal(await page.locator('#extensionsMenu #random-play-menu').count(),0);
    await page.locator('#random-play-settings .rp-open').click();
    return {page,requests,errors};
}
const cardName=(page,kind)=>page.locator(`[data-kind=${kind}] .rp-name`).textContent();

test('refresh keeps the surrounding drawer and popup open for touch and mouse input',async()=>{
    const {page,errors}=await fixture();
    try{
        await page.evaluate(()=>{
            const drawer=document.getElementById('extensions_settings2');
            drawer.classList.add('openDrawer');
            // Mirror ST's bubbling html listener: an interaction outside any
            // open drawer closes unpinned drawers. The dialog lives in body.
            for(const type of ['touchstart','mousedown'])document.documentElement.addEventListener(type,event=>{
                if(!event.target.closest('.openDrawer'))drawer.classList.remove('openDrawer');
            });
        });
        for(const touch of [false,true]){
            await page.locator('.rp-all').click();
            assert.notEqual(await cardName(page,'character'),'아직 뽑지 않았어요');
            if(touch)await page.locator('.rp-refresh').tap();
            else await page.locator('.rp-refresh').click();
            assert.equal(await cardName(page,'character'),'아직 뽑지 않았어요');
            assert.equal(await page.locator('#extensions_settings2').evaluate(e=>e.classList.contains('openDrawer')),true);
            assert.equal(await page.locator('dialog').evaluate(e=>e.open),true);
        }
        await page.locator('.rp-close').click();
        assert.equal(await page.locator('dialog').evaluate(e=>e.open),false);
        assert.equal(await page.locator('#extensions_settings2').evaluate(e=>e.classList.contains('openDrawer')),true);
        assert.deepEqual(errors,[]);
    }finally{await page.close();}
});

test('all draws are previews; individual rerolls preserve the other two; names are escaped',async()=>{
    const {page,requests,errors}=await fixture({characters:['<img src=x onerror=alert(1)>','B']});
    try{
        await page.locator('.rp-all').click();
        const first=await Promise.all(['profile','preset','character'].map(kind=>cardName(page,kind)));
        for(const [i,kind] of ['profile','preset','character'].entries()){
            await page.locator(`[data-draw=${kind}]`).click();
            const after=await Promise.all(['profile','preset','character'].map(k=>cardName(page,k)));
            assert.notEqual(after[i],first[i]);first[i]=after[i];assert.deepEqual(after,first);
        }
        assert.equal(requests.length,0);assert.deepEqual(await page.evaluate(()=>log),[]);
        assert.equal(await page.locator('#chat').textContent(),'Original chat');
        assert.equal(await page.locator('.rp-name img').count(),0);assert.deepEqual(errors,[]);
    }finally{await page.close();}
});
test('played/new filters reuse a scan and only reset the character result',async()=>{
    const {page,requests}=await fixture({histories:{'A.png':[{chat_items:1},{chat_items:3}],'B.png':[{chat_items:1}],'C.png':{error:true}}});
    try{
        await page.locator('.rp-all').click();const profile=await cardName(page,'profile');
        await page.locator('[data-mode=played]').click();
        await page.waitForFunction(()=>!document.querySelector('[data-draw=character]').disabled);
        await page.locator('[data-draw=character]').click();assert.equal(await cardName(page,'character'),'A');
        assert.equal(await cardName(page,'profile'),profile);const count=requests.length;
        await page.locator('[data-mode=new]').click();await page.locator('[data-draw=character]').click();
        const first=await cardName(page,'character');assert.ok(['B','C'].includes(first));
        await page.locator('[data-draw=character]').click();assert.notEqual(await cardName(page,'character'),first);
        assert.equal(requests.length,count);assert.equal(count,4);
    }finally{await page.close();}
});
test('failed histories are excluded from new and shown as unverified',async()=>{
    const {page}=await fixture({histories:{'A.png':'fail','B.png':[{file_name:'bad'}],'C.png':[]}});
    try{
        await page.locator('[data-mode=new]').click();await page.getByText(/확인하지 못한 2명/).waitFor();
        await page.locator('[data-draw=character]').click();assert.equal(await cardName(page,'character'),'C');
    }finally{await page.close();}
});
test('live unsaved 1:1 counts as played, groups do not',async()=>{
    const {page,requests}=await fixture({characters:['A']});
    try{
        await page.evaluate(()=>{ctx.characterId=0;ctx.chat=[{},{}];});
        await page.locator('[data-mode=played]').click();await page.locator('[data-draw=character]').click();
        assert.equal(await cardName(page,'character'),'A');assert.equal(requests.length,0);
        await page.evaluate(()=>ctx.groupId='group');await page.locator('.rp-refresh').click();
        await page.waitForFunction(()=>document.querySelector('[data-kind=character] .rp-detail').textContent==='0명 중 랜덤');
        assert.equal(await page.locator('[data-draw=character]').isDisabled(),true);
    }finally{await page.close();}
});
test('applying respects draft/generation guards and restores the profile model after the preset',async()=>{
    const {page,errors}=await fixture();
    try{
        await page.locator('.rp-all').click();const character=await cardName(page,'character');const preset=await cardName(page,'preset');
        await page.evaluate(()=>generating=true);await page.locator('.rp-apply').click();await page.getByText(/생성이나 저장이 끝난/).waitFor();assert.deepEqual(await page.evaluate(()=>log),[]);
        await page.evaluate(()=>{generating=false;document.querySelector('#send_textarea').value='draft';});
        await page.locator('.rp-apply').click();await page.getByText(/작성하거나 수정 중인/).waitFor();assert.deepEqual(await page.evaluate(()=>log),[]);
        await page.evaluate(()=>{document.querySelector('#send_textarea').value='';ctx.characters.reverse();});
        await page.locator('.rp-apply').click();await page.waitForFunction(()=>!document.querySelector('dialog').open);
        const state=await page.evaluate(()=>({log,connection,selectedPreset,selected:ctx.extensionSettings.connectionManager.selectedProfile}));
        assert.ok(state.log.indexOf('connect')<state.log.indexOf('character:'+character+'.png'));
        assert.ok(state.log.indexOf('profile-end')<state.log.indexOf('preset-start'));
        assert.ok(state.log.indexOf('preset-end')<state.log.indexOf('set:api:openai'));
        assert.equal(state.connection.model,state.selected==='p0'?'model0':'model1');assert.equal(state.selectedPreset,preset);
        assert.equal(await page.locator('.drawer-content').evaluate(e=>e.classList.contains('openDrawer')),false);
        assert.equal(state.log.at(-1),'character:'+character+'.png');assert.deepEqual(errors,[]);
    }finally{await page.close();}
});
test('literal profile and preset names cannot run slash commands or macros',async()=>{
    const {page}=await fixture({profiles:['<None> | /send BAD {{user}}'],presets:['A | /send BAD {{char}}']});
    try{
        await page.locator('.rp-all').click();await page.locator('.rp-apply').click();await page.waitForFunction(()=>!document.querySelector('dialog').open);
        assert.equal(await page.evaluate(()=>selectedPreset),'A | /send BAD {{char}}');
        assert.equal(await page.evaluate(()=>ctx.extensionSettings.connectionManager.selectedProfile),'p0');
    }finally{await page.close();}
});
test('a legacy synchronous preset selector still waits for its asynchronous loaded event',async()=>{
    const {page}=await fixture();
    try{
        await page.evaluate(()=>{const manager=ctx.getPresetManager('openai'),original=manager.selectPreset;manager.selectPreset=value=>{original(value);};presetDelay=80;});
        await page.locator('.rp-all').click();await page.locator('.rp-apply').click();await page.waitForFunction(()=>!document.querySelector('dialog').open);
        assert.equal(await page.evaluate(()=>connection.api),'openai');
        const log=await page.evaluate(()=>window.log);assert.ok(log.indexOf('preset-end')<log.indexOf('set:api:openai'));
    }finally{await page.close();}
});
test('empty inventories allow available fields; deletion prevents all apply mutations',async()=>{
    const {page}=await fixture({profiles:[],presets:[],characters:['A']});
    try{
        assert.equal(await page.locator('[data-draw=profile]').isDisabled(),true);
        await page.locator('.rp-all').click();await page.evaluate(()=>ctx.characters=[]);
        await page.locator('.rp-apply').click();await page.getByText(/캐릭터가 없어졌어요/).waitFor();assert.deepEqual(await page.evaluate(()=>log),[]);
        await page.locator('.rp-refresh').click();assert.equal(await page.locator('.rp-all').isDisabled(),true);
    }finally{await page.close();}
});
test('incompatible text completion profile is previewable but cannot apply with CC preset',async()=>{
    const {page}=await fixture({profiles:['TC']});
    try{
        await page.evaluate(()=>ctx.extensionSettings.connectionManager.profiles[0].mode='tc');
        await page.locator('.rp-all').click();await page.locator('.rp-apply').click();await page.getByText(/이 프리셋은 채팅 완성용/).waitFor();
        assert.deepEqual(await page.evaluate(()=>log),[]);
    }finally{await page.close();}
});
test('closing cancels queued history reads; reopening does not accept old results',async()=>{
    const {page,requests}=await fixture({characters:Array.from({length:12},(_,i)=>'C'+i),slow:150});
    try{
        await page.locator('[data-mode=new]').click();await page.waitForTimeout(30);
        await page.locator('.rp-close').click();const count=requests.length;assert.ok(count<=3);
        await page.waitForTimeout(220);assert.equal(requests.length,count);
        await page.locator('#random-play-settings .rp-open').click();await page.locator('[data-mode=all]').click();
        await page.locator('[data-draw=character]').click();const name=await cardName(page,'character');
        await page.waitForTimeout(200);assert.equal(await cardName(page,'character'),name);
    }finally{await page.close();}
});
test('apply locks rerolls/close, releases listeners and fits narrow portrait and landscape screens',async()=>{
    const {page,errors}=await fixture({characters:['긴 이름의 캐릭터 · 별빛 아래에서']});
    try{
        await page.locator('.rp-all').click();const handlers=await page.evaluate(()=>handlerCount());
        await page.evaluate(()=>presetDelay=200);await page.locator('.rp-apply').click();
        assert.equal(await page.locator('.rp-all').isDisabled(),true);assert.equal(await page.locator('.rp-close').isDisabled(),true);
        await page.waitForFunction(()=>!document.querySelector('dialog').open);assert.equal(await page.evaluate(()=>handlerCount()),handlers);
        await page.locator('#random-play-settings .rp-open').click();
        const box=await page.locator('dialog').boundingBox();assert.ok(box.x>=0&&box.x+box.width<=390&&box.y>=0&&box.y+box.height<=844);
        if(process.env.PICKER_SCREENSHOT)await page.screenshot({path:process.env.PICKER_SCREENSHOT});
        await page.setViewportSize({width:320,height:568});
        assert.equal(await page.locator('dialog').evaluate(e=>e.scrollWidth<=e.clientWidth),true);
        await page.setViewportSize({width:640,height:360});await page.locator('.rp-apply').scrollIntoViewIfNeeded();
        const button=await page.locator('.rp-apply').boundingBox();assert.ok(button.y>=0&&button.y+button.height<=360);assert.deepEqual(errors,[]);
    }finally{await page.close();}
});

test('reopening a filtered picker reuses history; manual refresh reads it again',async()=>{
    const {page,requests}=await fixture();
    try{
        await page.locator('[data-mode=new]').click();
        await page.waitForFunction(()=>!document.querySelector('[data-draw=character]').disabled);
        const count=requests.length;assert.equal(count,3);
        await page.locator('.rp-close').click();await page.locator('#random-play-settings .rp-open').click();
        assert.equal(await page.locator('[data-draw=character]').isDisabled(),false);
        await page.locator('[data-draw=character]').click();assert.equal(requests.length,count);
        await page.locator('.rp-refresh').click();
        await page.waitForFunction(()=>!document.querySelector('[data-draw=character]').disabled);
        assert.equal(requests.length,count*2);
    }finally{await page.close();}
});
test('a newly added character is the only history request on reopening',async()=>{
    const {page,requests}=await fixture();
    try{
        await page.locator('[data-mode=new]').click();
        await page.waitForFunction(()=>!document.querySelector('[data-draw=character]').disabled);
        const count=requests.length;
        await page.locator('.rp-close').click();
        await page.evaluate(()=>ctx.characters.push({name:'D',avatar:'D.png'}));
        await page.locator('#random-play-settings .rp-open').click();
        await page.waitForFunction(()=>!document.querySelector('[data-draw=character]').disabled);
        assert.equal(requests.length,count+1);assert.equal(requests.at(-1).body.avatar_url,'D.png');
    }finally{await page.close();}
});

test('picker hands off before a slow chat-open extension and never changes settings during it',async()=>{
    const {page,errors}=await fixture();
    try{
        await page.evaluate(()=>{
            ctx.selectCharacterById=async id=>{
                window.hookState={preset:selectedPreset,model:connection.model,connected:log.includes('connect'),popupOpen:document.querySelector('dialog').open};
                ctx.characterId=id;ctx.groupId=null;
                await new Promise(resolve=>{window.finishChatHook=resolve;});
                window.hookFinished=true;
            };
        });
        await page.locator('.rp-all').click();const chosen=await cardName(page,'preset');
        await page.locator('.rp-apply').click();await page.waitForFunction(()=>window.hookState);
        const during=await page.evaluate(()=>hookState);
        assert.equal(during.preset,chosen);assert.equal(during.connected,true);assert.equal(during.popupOpen,false);
        assert.equal(await page.locator('.drawer-content').evaluate(e=>e.classList.contains('openDrawer')),false);
        const before=await page.evaluate(()=>log.slice());
        await page.evaluate(()=>finishChatHook());await page.waitForFunction(()=>window.hookFinished);
        assert.deepEqual(await page.evaluate(()=>log),before);assert.deepEqual(errors,[]);
    }finally{await page.close();}
});

test('unchecked preview results are excluded from rerolls and application',async()=>{
    const {page,errors}=await fixture();
    try{
        await page.locator('.rp-all').click();
        const preset=await cardName(page,'preset');
        await page.locator('[data-enable=profile]').uncheck();
        await page.locator('[data-enable=character]').uncheck();
        assert.equal(await cardName(page,'profile'),'뽑기 제외');
        assert.equal(await cardName(page,'character'),'뽑기 제외');
        assert.equal(await page.locator('[data-draw=profile]').isDisabled(),true);
        await page.locator('.rp-all').click();
        assert.notEqual(await cardName(page,'preset'),preset);
        const chosen=await cardName(page,'preset');
        await page.locator('.rp-apply').click();await page.waitForFunction(()=>!document.querySelector('dialog').open);
        const state=await page.evaluate(()=>({log,preset:selectedPreset,character:ctx.characterId,profile:ctx.extensionSettings.connectionManager.selectedProfile}));
        assert.equal(state.preset,chosen);assert.equal(state.character,undefined);assert.equal(state.profile,null);
        assert.equal(state.log.some(item=>item.startsWith('character:')||item.startsWith('profile-')),false);
        assert.deepEqual(errors,[]);
    }finally{await page.close();}
});
test('disabling characters stops history work and allows the other fields to draw immediately',async()=>{
    const {page,requests}=await fixture({characters:Array.from({length:12},(_,i)=>'C'+i),slow:150});
    try{
        await page.locator('[data-mode=new]').click();
        await page.locator('[data-enable=character]').uncheck();
        assert.equal(await page.locator('.rp-all').isDisabled(),false);
        assert.equal(await page.locator('[data-mode=new]').isDisabled(),true);
        await page.locator('.rp-all').click();
        assert.notEqual(await cardName(page,'profile'),'아직 뽑지 않았어요');
        await page.waitForTimeout(220);const count=requests.length;assert.ok(count<=3);
        await page.locator('.rp-close').click();await page.locator('#random-play-settings .rp-open').click();
        assert.equal(await page.locator('[data-enable=character]').isChecked(),false);
        await page.locator('.rp-all').click();assert.equal(requests.length,count);
        await page.locator('[data-enable=character]').check();
        await page.waitForFunction(()=>!document.querySelector('[data-draw=character]').disabled);
        assert.equal(await page.locator('[data-mode=new]').isDisabled(),false);
    }finally{await page.close();}
});
test('empty checkbox selection disables draw and apply and survives reopening and refresh',async()=>{
    const {page}=await fixture();
    try{
        for(const kind of ['profile','preset','character'])await page.locator(`[data-enable=${kind}]`).uncheck();
        assert.equal(await page.locator('.rp-all').isDisabled(),true);
        assert.equal(await page.locator('.rp-apply').isDisabled(),true);
        await page.locator('.rp-refresh').click();
        await page.locator('.rp-close').click();await page.locator('#random-play-settings .rp-open').click();
        for(const kind of ['profile','preset','character'])assert.equal(await page.locator(`[data-enable=${kind}]`).isChecked(),false);
        await page.locator('[data-enable=character]').check();await page.locator('.rp-all').click();
        assert.equal(await page.locator('.rp-apply').isDisabled(),false);
        assert.equal(await cardName(page,'preset'),'뽑기 제외');
    }finally{await page.close();}
});
