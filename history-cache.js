import { classifyCharacter, livePlayed } from './core.js';

// Page-local classifications only: no chat contents or cross-account storage.
export function createHistoryCache() {
    const entries = new Map();
    return {
        clear() { entries.clear(); },
        invalidate(avatar) { if (avatar) entries.delete(avatar); },
        snapshot(characters, context) {
            const avatars = new Set(characters.map(character => character.avatar));
            for (const avatar of entries.keys()) if (!avatars.has(avatar)) entries.delete(avatar);
            return new Map(characters.flatMap(({ avatar }) => {
                const state = livePlayed(context, avatar) ? 'played' : entries.get(avatar)?.state;
                return state ? [[avatar, state]] : [];
            }));
        },
        async classify(character, getContext, request, signal) {
            const avatar = character.avatar;
            // Unsaved messages affect this preview, not the saved-history cache.
            if (livePlayed(getContext(), avatar)) return 'played';
            const cached = entries.get(avatar);
            if (cached?.state) return cached.state;
            const entry = {};
            entries.set(avatar, entry);
            try {
                const state = await classifyCharacter(character, getContext, request);
                // A refresh, chat change, or aborted old scan must not refill the cache.
                if (signal.aborted || entries.get(avatar) !== entry) return 'unknown';
                if (state === 'new' || state === 'played') entry.state = state;
                return state;
            } finally {
                if (!entry.state && entries.get(avatar) === entry) entries.delete(avatar);
            }
        },
    };
}

export function watchHistoryChanges(cache, getContext, changed = () => {}) {
    const context = getContext();
    const events = context.eventTypes || context.event_types || {};
    const source = context.eventSource;
    if (!source?.on) return () => {};
    const currentAvatar = () => {
        const ctx = getContext();
        return ctx.groupId ? undefined : ctx.characters?.[ctx.characterId]?.avatar;
    };
    let previousAvatar = currentAvatar();
    const subscriptions = [];
    const on = (name, callback) => {
        if (!events[name]) return;
        source.on(events[name], callback);
        subscriptions.push([events[name], callback]);
    };
    const invalidate = (...avatars) => {
        const affected = avatars.filter(Boolean);
        if (!affected.length) return;
        affected.forEach(avatar => cache.invalidate(avatar));
        changed();
    };
    for (const name of ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_DELETED', 'CHAT_CREATED']) {
        on(name, () => invalidate(currentAvatar()));
    }
    on('CHAT_CHANGED', () => {
        const avatar = currentAvatar();
        invalidate(previousAvatar, avatar);
        previousAvatar = avatar;
    });
    // ST's delete event contains a filename, not its owner. It can delete a
    // non-current character's chat, so invalidating only the current one is unsafe.
    on('CHAT_DELETED', () => { cache.clear(); changed(); });
    on('CHARACTER_DELETED', data => invalidate(data?.character?.avatar));
    on('CHARACTER_RENAMED', (oldAvatar, newAvatar) => invalidate(oldAvatar, newAvatar));
    on('CHARACTER_DUPLICATED', data => invalidate(data?.newAvatar));
    return () => subscriptions.forEach(([event, callback]) => source.removeListener?.(event, callback));
}
