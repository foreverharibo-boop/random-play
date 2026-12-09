export function createHost(getContext = () => SillyTavern.getContext(), {
    loadMain = () => import('/script.js'),
    loadOpenAI = () => import('/scripts/openai.js'),
} = {}) {
    const connectionCommands = ['api', 'api-url', 'model', 'proxy', 'secret-id'];
    const command = name => getContext().SlashCommandParser?.commands?.[name];
    // Call native callbacks with literal values: names containing pipes/macros are not scripts.
    const call = (name, value = '') => command(name).callback({ quiet: 'true', await: 'true', timeout: '0', connect: 'false' }, value);
    let pending = false;
    async function bounded(operation) {
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                pending = true;
                const error = Error('적용 응답이 지연되고 있어요. 완료 여부를 확인한 뒤 화면을 새로고침해 주세요.');
                error.pending = true;
                reject(error);
            }, 30000);
        });
        try { return await Promise.race([operation, timeout]); }
        finally { clearTimeout(timer); }
    }
    const host = {
        async settlePreset() {
            const module = await loadOpenAI();
            if (typeof module.getPresetApplicationPromise !== 'function') return;
            // A preset event is emitted before all of its subscribers finish.
            // Wait for the native operation, including any replacement it starts.
            await bounded((async () => {
                let current;
                do {
                    current = module.getPresetApplicationPromise();
                    await current;
                } while (current !== module.getPresetApplicationPromise());
            })());
        },
        characters() {
            const seen = new Set();
            return (getContext().characters || []).filter(c => c?.avatar && !seen.has(c.avatar) && seen.add(c.avatar))
                .map(c => ({ avatar: c.avatar, name: String(c.name || '이름 없는 캐릭터') }));
        },
        profiles() {
            const settings = getContext().extensionSettings;
            if (settings?.disabledExtensions?.includes('connection-manager')) return [];
            return (settings?.connectionManager?.profiles || []).filter(p => p?.id && p.name)
                .map(p => ({ id: p.id, name: String(p.name), mode: p.mode }));
        },
        presets() {
            const manager = getContext().getPresetManager?.('openai');
            return (manager?.getAllPresets?.() || []).filter(name => typeof name === 'string' && name.length)
                .map(name => ({ id: name, name }));
        },
        mainApi: () => getContext().mainApi,
        selectedPreset: () => getContext().getPresetManager('openai').getSelectedPresetName(),
        selectedProfile: () => getContext().extensionSettings.connectionManager?.selectedProfile,
        preflight({ profile, preset, character }) {
            if (pending) {
                const error = Error('이전 적용 상태를 확인한 뒤 화면을 새로고침해 주세요.');
                error.pending = true;
                throw error;
            }
            if (character && typeof getContext().selectCharacterById !== 'function') throw Error('현재 실리태번은 캐릭터 바로 열기를 지원하지 않아요.');
            if (profile && (!command('profile') || !document.querySelector('#connection_profiles'))) throw Error('연결 프로필 기능을 켜 주세요.');
            const ctx = getContext();
            const events = ctx.eventTypes || ctx.event_types;
            if ((profile || preset) && (!ctx.eventSource?.on || !ctx.eventSource?.removeListener)) throw Error('설정 적용 완료를 확인할 수 없는 실리태번 버전이에요.');
            if (profile && !events?.CONNECTION_PROFILE_LOADED) throw Error('연결 프로필 완료 확인을 지원하지 않는 버전이에요.');
            if (preset && !events?.OAI_PRESET_CHANGED_AFTER) throw Error('프리셋 완료 확인을 지원하지 않는 버전이에요.');
            if (preset && (!getContext().getPresetManager?.('openai')?.selectPreset || !command('api') || !command('model'))) {
                throw Error('현재 실리태번에서는 프리셋 적용을 지원하지 않아요.');
            }
        },
        async ensureSafe() {
            const main = await loadMain();
            if (typeof main.isGenerating !== 'function') throw Error('안전한 전환을 확인할 수 없어요. 실리태번을 업데이트해 주세요.');
            if (main.isGenerating() || main.isChatSaving) throw Error('답변 생성이나 저장이 끝난 뒤 적용해 주세요.');
            if (document.querySelector('#send_textarea')?.value?.trim() || document.querySelector('.edit_textarea, .reasoning_edit_textarea')) {
                throw Error('작성하거나 수정 중인 메시지를 먼저 마무리해 주세요.');
            }
        },
        async openCharacter(avatar) {
            const ctx = getContext();
            const id = ctx.characters.findIndex(c => c?.avatar === avatar);
            if (id < 0) throw Error('캐릭터가 목록에서 사라졌어요.');
            if (ctx.groupId || ctx.characters[ctx.characterId]?.avatar !== avatar) {
                // Native chat-open hooks may await a user's automatic translation.
                // Settings are already applied and the picker has handed off to chat.
                await ctx.selectCharacterById(id, { switchMenu: false });
            }
            if (getContext().mainApi === 'openai') await host.settlePreset();
            const after = getContext();
            if (after.groupId || after.characters[after.characterId]?.avatar !== avatar) throw Error('채팅 전환이 완료되지 않았어요.');
        },
        async applyProfile(profile) {
            // Select by stable ID, not fuzzy profile name matching or reserved names.
            const ctx = getContext();
            const select = document.querySelector('#connection_profiles');
            if (![...select.options].some(option => option.value === profile.id)) throw Error('연결 프로필 목록이 바뀌었어요.');
            const event = (ctx.eventTypes || ctx.event_types)?.CONNECTION_PROFILE_LOADED;
            if (!event || !ctx.eventSource?.on || !ctx.eventSource?.removeListener) throw Error('연결 프로필 완료 확인을 지원하지 않는 버전이에요.');
            let listener;
            const loaded = new Promise(resolve => {
                listener = name => { if (name === profile.name) resolve(); };
                ctx.eventSource.on(event, listener);
            });
            try {
                select.value = profile.id;
                select.dispatchEvent(new Event('change', { bubbles: true }));
                await bounded(loaded);
                if (getContext().mainApi === 'openai') await host.settlePreset();
                if (getContext().extensionSettings.connectionManager.selectedProfile !== profile.id) throw Error('연결 프로필 적용을 확인하지 못했어요.');
                const saved = getContext().extensionSettings.connectionManager.profiles.find(p => p.id === profile.id);
                for (const name of connectionCommands) {
                    if (saved?.[name] && (!command(name) || String(await call(name)) !== String(saved[name]))) {
                        throw Error('프로필의 연결 설정을 적용하지 못했어요. 연결 메뉴에서 확인해 주세요.');
                    }
                }
            } finally { ctx.eventSource.removeListener(event, listener); }
        },
        async captureConnection() {
            const result = [];
            for (const name of connectionCommands) {
                if (!command(name)) continue;
                const value = await call(name);
                if (typeof value === 'string' && value.length) result.push([name, value]);
            }
            if (!result.some(([name]) => name === 'api')) throw Error('현재 연결 정보를 확인하지 못했어요.');
            return result;
        },
        async restoreConnection(values) {
            for (const [name, value] of values) {
                // Rotating even the same secret resets main_api and disconnects ST.
                // Avoid redundant API/model/proxy changes and their extension hooks.
                if (String(await call(name)) === value) continue;
                await bounded(Promise.resolve(call(name, value)));
                if (String(await call(name)) !== value) throw Error('연결 설정을 유지하지 못했어요. 연결 메뉴에서 확인해 주세요.');
            }
        },
        async applyPreset(preset) {
            const ctx = getContext();
            const manager = ctx.getPresetManager('openai');
            const value = manager.findPreset(preset.name);
            if (value === undefined || value === null) throw Error('프리셋이 목록에서 사라졌어요.');
            const event = (ctx.eventTypes || ctx.event_types).OAI_PRESET_CHANGED_AFTER;
            let listener;
            const applied = new Promise(resolve => { listener = resolve; ctx.eventSource.on(event, listener); });
            try {
                await bounded(Promise.all([Promise.resolve(manager.selectPreset(value)), applied]));
                await host.settlePreset();
            } finally { ctx.eventSource.removeListener(event, listener); }
        },
        async connect() {
            const ctx = getContext();
            const event = (ctx.eventTypes || ctx.event_types)?.ONLINE_STATUS_CHANGED;
            const main = await loadMain();
            const api = await call('api');
            const selector = main.CONNECT_API_MAP?.[api]?.button;
            const button = selector && document.querySelector(selector);
            if (!button || !event) throw Error('자동 연결을 지원하지 않는 환경이에요. 연결 메뉴에서 연결해 주세요.');
            main.cancelStatusCheck?.('Random Play: connect using the final settings');
            let listener, timer;
            try {
                await new Promise((resolve, reject) => {
                    listener = status => { if (status && status !== 'no_connection') resolve(); };
                    ctx.eventSource.on(event, listener);
                    timer = setTimeout(() => reject(Error('설정은 변경됐지만 연결을 확인하지 못했어요. API 키와 서버 상태를 확인해 주세요.')), 15000);
                    // The normal Connect button checks status; it does not generate a reply.
                    button.click();
                });
            } finally {
                clearTimeout(timer);
                ctx.eventSource.removeListener(event, listener);
            }
            if (getContext().mainApi === 'openai') await host.settlePreset();
        },
        async request(path, body, signal) {
            const controller = new AbortController();
            const abort = () => controller.abort();
            signal.addEventListener('abort', abort, { once: true });
            const timeout = setTimeout(abort, 15000);
            try {
                if (signal.aborted) throw Error('closed');
                const response = await fetch(path, {
                    method: 'POST', credentials: 'same-origin', headers: getContext().getRequestHeaders(),
                    body: JSON.stringify(body), signal: controller.signal,
                });
                if (!response.ok) throw Error('history unavailable');
                return await response.json();
            } finally { clearTimeout(timeout); signal.removeEventListener('abort', abort); }
        },
    };
    return host;
}
