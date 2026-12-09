const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
let createHistoryCache, watchHistoryChanges;
test.before(async () => ({ createHistoryCache, watchHistoryChanges } = await import('../history-cache.js')));
const characters = ['A', 'B', 'C'].map(name => ({ name, avatar: `${name}.png` }));
function fixture() {
    const cache = createHistoryCache(), requests = [];
    const ctx = { characters, characterId: 0, groupId: null, chat: [{}] };
    const request = async (_, body) => { requests.push(body.avatar_url); return [{ chat_items: body.avatar_url === 'B.png' ? 3 : 1 }]; };
    const classify = (character, signal = new AbortController().signal) => cache.classify(character, () => ctx, request, signal);
    return { cache, ctx, requests, classify };
}
test('reopening reuses classifications and only new characters require a request', async () => {
    const { cache, ctx, requests, classify } = fixture();
    for (const character of characters) await classify(character);
    assert.deepEqual([...cache.snapshot(characters, ctx).values()], ['new', 'played', 'new']);
    for (const character of characters) await classify(character);
    assert.equal(requests.length, 3);
    await classify({ avatar: 'D.png' });
    assert.deepEqual(requests, ['A.png', 'B.png', 'C.png', 'D.png']);
});
test('closing during a scan retains completed results but discards aborted results', async () => {
    const { cache, ctx, classify } = fixture();
    await classify(characters[0]);
    const abort = new AbortController();
    let finish;
    const pending = cache.classify(characters[1], () => ctx, () => new Promise(resolve => { finish = resolve; }), abort.signal);
    abort.abort(); finish([{ chat_items: 3 }]);
    assert.equal(await pending, 'unknown');
    assert.deepEqual([...cache.snapshot(characters, ctx).keys()], ['A.png']);
});
test('invalidation cannot be undone by a stale in-flight response', async () => {
    const { cache, ctx } = fixture();
    let finish;
    const pending = cache.classify(characters[0], () => ctx, () => new Promise(resolve => { finish = resolve; }), new AbortController().signal);
    cache.invalidate('A.png');
    await cache.classify(characters[0], () => ctx, async () => [{ chat_items: 3 }], new AbortController().signal);
    finish([{ chat_items: 1 }]);
    assert.equal(await pending, 'unknown');
    assert.equal(cache.snapshot(characters, ctx).get('A.png'), 'played');
});
test('unknown and failed reads are retried rather than cached as no conversation', async () => {
    const { cache, ctx, classify, requests } = fixture();
    const signal = new AbortController().signal;
    assert.equal(await cache.classify(characters[0], () => ctx, async () => [{ bad: true }], signal), 'unknown');
    await assert.rejects(cache.classify(characters[1], () => ctx, async () => { throw Error('offline'); }, signal));
    assert.equal(cache.snapshot(characters, ctx).size, 0);
    await classify(characters[0]); await classify(characters[1]);
    assert.equal(requests.length, 2);
});
test('live unsaved dialogue is not persisted and group dialogue never counts', async () => {
    const { cache, ctx, classify, requests } = fixture();
    ctx.chat = [{}, {}];
    assert.equal(await classify(characters[0]), 'played'); assert.equal(requests.length, 0);
    ctx.groupId = 'group';
    assert.equal(cache.snapshot(characters, ctx).has('A.png'), false);
    assert.equal(await classify(characters[0]), 'new'); assert.equal(requests.length, 1);
});
test('manual refresh clears the cache; removed avatars are pruned', async () => {
    const { cache, ctx, classify, requests } = fixture();
    for (const character of characters) await classify(character);
    cache.snapshot([characters[1]], ctx);
    assert.equal(cache.snapshot(characters, ctx).size, 1);
    cache.clear();
    for (const character of characters) await classify(character);
    assert.equal(requests.length, 6);
});
test('chat events invalidate affected avatars; ownerless deletion invalidates all', async () => {
    const { cache, ctx, classify } = fixture();
    ctx.eventSource = new EventEmitter();
    ctx.eventTypes = Object.fromEntries(['MESSAGE_SENT', 'MESSAGE_DELETED', 'CHAT_CHANGED', 'CHAT_DELETED'].map(name => [name, name]));
    const stop = watchHistoryChanges(cache, () => ctx);
    for (const character of characters) await classify(character);
    ctx.eventSource.emit('MESSAGE_SENT');
    assert.deepEqual([...cache.snapshot(characters, ctx).keys()], ['B.png', 'C.png']);
    await classify(characters[0]); ctx.characterId = 1;
    ctx.eventSource.emit('CHAT_CHANGED');
    assert.deepEqual([...cache.snapshot(characters, ctx).keys()], ['C.png']);
    await classify(characters[0]); await classify(characters[1]);
    ctx.groupId = 'group'; ctx.eventSource.emit('MESSAGE_DELETED');
    assert.equal(cache.snapshot(characters, ctx).size, 3);
    ctx.eventSource.emit('CHAT_DELETED', 'non-current-chat');
    assert.equal(cache.snapshot(characters, ctx).size, 0);
    stop(); assert.equal(ctx.eventSource.listenerCount('CHAT_CHANGED'), 0);
});
test('character rename and delete invalidate identity without dropping unrelated entries', async () => {
    const { cache, ctx, classify } = fixture();
    ctx.eventSource = new EventEmitter();
    ctx.eventTypes = { CHARACTER_RENAMED: 'rename', CHARACTER_DELETED: 'delete' };
    watchHistoryChanges(cache, () => ctx);
    for (const character of characters) await classify(character);
    ctx.eventSource.emit('rename', 'A.png', 'D.png');
    ctx.eventSource.emit('delete', { character: characters[1] });
    assert.deepEqual([...cache.snapshot(characters, ctx).keys()], ['C.png']);
});
