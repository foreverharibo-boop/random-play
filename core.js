// Character classification matches SillyTavern Android 0.1.43.
export const PICKER_KINDS = ['profile', 'preset', 'character'];

export function normalizeEnabled(saved = {}) {
    return Object.fromEntries(PICKER_KINDS.map(kind => [kind, saved?.[kind] !== false]));
}

export function checkedSelection(selection, enabled) {
    return Object.fromEntries(PICKER_KINDS.filter(kind => enabled[kind] && selection[kind])
        .map(kind => [kind, selection[kind]]));
}

export function drawSelection(selection, enabled, kind, candidates) {
    const next = { ...selection };
    for (const key of PICKER_KINDS.filter(key => enabled[key] && (kind === 'all' || key === kind))) {
        const id = item => key === 'character' ? item.avatar : item.id;
        next[key] = pick(candidates(key), selection[key] && id(selection[key]), id);
    }
    return next;
}

export function pick(items, previousId, id = item => item.id) {
    const pool = items.length > 1 ? items.filter(item => id(item) !== previousId) : items;
    if (!pool.length) return null;
    const value = new Uint32Array(1);
    const limit = Math.floor(0x100000000 / pool.length) * pool.length;
    do { crypto.getRandomValues(value); } while (value[0] >= limit);
    return pool[value[0] % pool.length];
}

export function livePlayed(ctx, avatar) {
    return !ctx.groupId && ctx.characters?.[ctx.characterId]?.avatar === avatar
        && Array.isArray(ctx.chat) && ctx.chat.length > 1;
}

export async function classifyCharacter(character, getContext, request) {
    if (livePlayed(getContext(), character.avatar)) return 'played';
    const data = await request('/api/characters/chats', { avatar_url: character.avatar });
    if (data?.error) {
        const fresh = await request('/api/characters/get', { avatar_url: character.avatar });
        return fresh?.avatar === character.avatar && fresh.chat_size === 0 ? 'new' : 'unknown';
    }
    const rows = Array.isArray(data) ? data : data && typeof data === 'object' ? Object.values(data) : null;
    if (!rows) return 'unknown';
    const valid = row => row && Number.isInteger(row.chat_items) && row.chat_items >= 0;
    if (rows.some(row => valid(row) && row.chat_items > 1)) return 'played';
    return rows.every(valid) ? 'new' : 'unknown';
}

export async function scanCharacters(characters, classify, signal, progress = () => {}) {
    const states = new Map();
    let index = 0;
    async function worker() {
        while (!signal.aborted && index < characters.length) {
            const character = characters[index++];
            let state = 'unknown';
            try { state = await classify(character); } catch { /* Never guess failed reads are new. */ }
            if (signal.aborted) return;
            states.set(character.avatar, state);
            progress(states.size, characters.length);
        }
    }
    await Promise.all(Array.from({ length: Math.min(3, characters.length) }, worker));
    return states;
}

// Preview stays separate from all host mutations. Resolve IDs afresh before applying.
export async function applySelection(selection, host, onChatOpening = () => {}) {
    const profile = selection.profile && host.profiles().find(p => p.id === selection.profile.id);
    const preset = selection.preset && host.presets().find(p => p.id === selection.preset.id);
    const character = selection.character && host.characters().find(c => c.avatar === selection.character.avatar);
    if (selection.profile && !profile) throw Error('뽑힌 연결 프로필이 없어졌어요. 다시 뽑아 주세요.');
    if (selection.preset && !preset) throw Error('뽑힌 프리셋이 없어졌어요. 다시 뽑아 주세요.');
    if (selection.character && !character) throw Error('뽑힌 캐릭터가 없어졌어요. 다시 뽑아 주세요.');
    if (!profile && !preset && !character) throw Error('먼저 항목을 뽑아 주세요.');
    if (preset && (profile ? profile.mode !== 'cc' : host.mainApi() !== 'openai')) {
        throw Error('이 프리셋은 채팅 완성용이에요. 채팅 완성 연결 프로필을 다시 뽑아 주세요.');
    }
    host.preflight({ profile, preset, character });
    await host.ensureSafe();
    let changed = false;
    try {
        // Chat-open hooks (including auto-translation) must see the final settings.
        if (profile) { changed = true; await host.applyProfile(profile); }
        if (preset) {
            if (host.mainApi() !== 'openai') throw Error('채팅 완성 연결이 적용되지 않았어요.');
            const connection = await host.captureConnection();
            changed = true;
            await host.applyPreset(preset);
            // A CC preset also stores API/model values. Preserve the chosen connection.
            await host.restoreConnection(connection);
            await host.settlePreset();
            if (host.selectedPreset() !== preset.name) throw Error('프리셋 적용을 확인하지 못했어요.');
        }
        if (profile || preset) {
            await host.connect();
            if (preset && host.selectedPreset() !== preset.name) throw Error('연결 중 프리셋이 다시 변경됐어요. 자동 프리셋·프로필 전환 확장을 확인해 주세요.');
        }
        if (character) {
            const connection = (profile || preset) ? await host.captureConnection() : null;
            await host.ensureSafe();
            await onChatOpening();
            changed = true;
            await host.openCharacter(character.avatar);
            // Detect character bindings without rewriting settings while a chat
            // extension may already be translating or generating in the new chat.
            if ((preset && host.selectedPreset() !== preset.name)
                || (profile && host.selectedProfile() !== profile.id)
                || (connection && JSON.stringify(await host.captureConnection()) !== JSON.stringify(connection))) {
                throw Error('채팅을 여는 중 연결이나 프리셋이 변경됐어요. 캐릭터에 연결된 자동 설정을 확인해 주세요.');
            }
        }
        return { profile, preset, character };
    } catch (error) {
        const failure = Error(`${error.message}${changed ? ' 일부 항목은 이미 변경됐을 수 있어요. 현재 설정을 확인해 주세요.' : ''}`);
        failure.pending = error.pending;
        throw failure;
    }
}
