import { applySelection, checkedSelection, drawSelection, livePlayed, normalizeEnabled, PICKER_KINDS, scanCharacters } from './core.js';
import { createHost } from './host.js';
import { createHistoryCache, watchHistoryChanges } from './history-cache.js';

const getContext = () => SillyTavern.getContext();
const host = createHost(getContext);
const KEY = 'randomPlay';
const historyCache = createHistoryCache();
let dialog, run;
let applyInProgress = false;
const $ = selector => dialog.querySelector(selector);
const active = session => run === session && dialog.open && !session.abort.signal.aborted;
const say = message => { $('.rp-status').textContent = message; };

function buildDialog() {
    dialog = document.createElement('dialog');
    dialog.id = 'random-play-dialog';
    dialog.setAttribute('aria-labelledby', 'rp-title');
    dialog.innerHTML = `
        <header class="rp-header"><div><span class="rp-eyebrow">RANDOM PLAY</span><h2 id="rp-title">🎲 랜덤플레이</h2></div><button class="rp-close" aria-label="닫기">×</button></header>
        <div class="rp-modes" role="group" aria-label="캐릭터 뽑기 범위">
            <button data-mode="new">대화 없음</button><button data-mode="played">대화 있음</button><button data-mode="all">전체</button>
        </div>
        <div class="rp-results">
            <section class="rp-card" data-kind="profile"><div class="rp-card-body"><span class="rp-label">01 · 연결 프로필</span><div class="rp-name">아직 뽑지 않았어요</div><div class="rp-detail"></div></div><button data-draw="profile" aria-label="연결 프로필 다시 뽑기">↻</button></section>
            <section class="rp-card" data-kind="preset"><div class="rp-card-body"><span class="rp-label">02 · 채팅 완성 프리셋</span><div class="rp-name">아직 뽑지 않았어요</div><div class="rp-detail"></div></div><button data-draw="preset" aria-label="프리셋 다시 뽑기">↻</button></section>
            <section class="rp-card rp-character" data-kind="character"><img class="rp-portrait" alt="" hidden><div class="rp-card-body"><span class="rp-label">03 · 캐릭터</span><div class="rp-name">아직 뽑지 않았어요</div><div class="rp-detail"></div></div><button data-draw="character" aria-label="캐릭터 다시 뽑기">↻</button></section>
        </div>
        <p class="rp-status" role="status" aria-live="polite"></p>
        <div class="rp-actions"><button class="rp-all">🎲 전체 뽑기</button><button class="rp-apply" disabled>이 조합 적용</button></div>
        <p class="rp-hint rp-bottom">뽑기는 미리보기예요. 적용하면 채팅과 설정이 바뀌어요.<br>저장하지 않은 설정은 적용 전에 저장해 주세요.</p>
        <button class="rp-refresh">목록 다시 확인</button>`;
    document.body.append(dialog);
    for (const kind of PICKER_KINDS) {
        const title = $(`[data-kind="${kind}"] .rp-label`);
        const label = document.createElement('label');
        label.className = 'rp-toggle';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.dataset.enable = kind;
        title.replaceWith(label);
        label.append(checkbox, title);
        checkbox.addEventListener('change', () => setEnabled(kind, checkbox.checked));
    }
    // This body-level dialog sits outside ST's drawers. Keep its interactions
    // from reaching the host's touchstart/mousedown outside-drawer handlers.
    for (const type of ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup', 'click']) {
        dialog.addEventListener(type, event => event.stopPropagation());
    }
    $('.rp-close').addEventListener('click', () => { if (!run?.applying) dialog.close(); });
    dialog.addEventListener('cancel', event => { if (run?.applying) event.preventDefault(); });
    dialog.addEventListener('close', () => {
        run?.abort.abort();
        const focus = run?.focus;
        run = null;
        if (focus?.isConnected) focus.focus({ preventScroll: true });
    });
    dialog.addEventListener('click', event => {
        if (event.target !== dialog || run?.applying) return;
        const rect = dialog.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
    });
    for (const button of dialog.querySelectorAll('[data-mode]')) button.addEventListener('click', () => setMode(button.dataset.mode));
    for (const button of dialog.querySelectorAll('[data-draw]')) button.addEventListener('click', () => draw(button.dataset.draw));
    $('.rp-all').addEventListener('click', () => draw('all'));
    $('.rp-apply').addEventListener('click', apply);
    $('.rp-refresh').addEventListener('click', () => refresh());
}

function candidates(kind) {
    if (kind === 'profile') return host.profiles();
    if (kind === 'preset') return host.presets();
    return host.characters().filter(c => run.mode === 'all' || (livePlayed(getContext(), c.avatar) ? 'played' : run.states.get(c.avatar)) === run.mode);
}

function render() {
    if (!run) return;
    const scanning = run.enabled.character && run.mode !== 'all' && !run.complete;
    for (const button of dialog.querySelectorAll('[data-mode]')) {
        button.setAttribute('aria-pressed', String(button.dataset.mode === run.mode));
        button.disabled = run.applying || !run.enabled.character;
    }
    for (const kind of ['profile', 'preset', 'character']) {
        const card = $(`[data-kind="${kind}"]`);
        const selected = run.selection[kind];
        const enabled = run.enabled[kind];
        const checkbox = card.querySelector('[data-enable]');
        checkbox.checked = enabled;
        checkbox.disabled = run.applying;
        card.classList.toggle('rp-excluded', !enabled);
        const count = candidates(kind).length;
        card.querySelector('.rp-name').textContent = !enabled ? '뽑기 제외' : selected?.name || (count ? '아직 뽑지 않았어요' : kind === 'character' && scanning ? '대화 기록 확인 중…' : '뽑을 항목이 없어요');
        card.querySelector('.rp-detail').textContent = !enabled ? '' : kind === 'character' && scanning ? `${run.progress}명 확인 중` : `${count}${kind === 'character' ? '명' : '개'} 중 랜덤${kind === 'profile' && selected?.mode === 'tc' ? ' · 텍스트 완성' : ''}`;
        card.querySelector('button').disabled = run.applying || !enabled || !count || (kind === 'character' && scanning);
    }
    const portrait = $('.rp-portrait');
    const avatar = run.selection.character?.avatar;
    if (avatar && portrait.dataset.avatar !== avatar) {
        portrait.dataset.avatar = avatar;
        portrait.hidden = false;
        portrait.onerror = () => { portrait.hidden = true; };
        portrait.src = '/thumbnail?type=avatar&file=' + encodeURIComponent(avatar);
    } else if (!avatar) { portrait.hidden = true; delete portrait.dataset.avatar; portrait.removeAttribute('src'); }
    const hasResults = Object.keys(checkedSelection(run.selection, run.enabled)).length > 0;
    $('.rp-all').disabled = run.applying || scanning || !PICKER_KINDS.some(kind => run.enabled[kind] && candidates(kind).length);
    const scope = PICKER_KINDS.every(kind => run.enabled[kind]) ? '전체' : '선택';
    $('.rp-all').textContent = `🎲 ${scope}${hasResults ? ' 다시' : ''} 뽑기`;
    $('.rp-apply').disabled = run.applying || !hasResults || run.pending;
    $('.rp-apply').textContent = run.applying ? '적용 중…' : '이 조합 적용';
    $('.rp-refresh').disabled = run.applying;
    $('.rp-close').disabled = run.applying;
}

function describe() {
    if (!run || run.applying) return;
    const unknown = [...run.states.values()].filter(state => state === 'unknown').length;
    if (!PICKER_KINDS.some(kind => run.enabled[kind])) say('뽑을 항목을 체크해 주세요.');
    else if (run.enabled.character && run.mode !== 'all' && !run.complete) say('대화 기록을 확인하고 있어요…');
    else if (run.selection.profile?.mode !== 'cc' && run.selection.profile && run.selection.preset) say('텍스트 완성 프로필과 채팅 완성 프리셋은 함께 적용할 수 없어요. 연결 프로필을 다시 뽑아 주세요.');
    else if (run.enabled.character && run.mode !== 'all' && unknown) say(`기록을 확인하지 못한 ${unknown}명은 제외했어요. ‘목록 다시 확인’으로 재시도할 수 있어요.`);
    else say('');
}

async function scan(session) {
    const characters = host.characters().filter(character => !session.states.has(character.avatar));
    const known = session.states.size;
    const states = await scanCharacters(characters,
        character => historyCache.classify(character, getContext, (path, body) => host.request(path, body, session.abort.signal), session.abort.signal),
        session.abort.signal, done => { if (active(session)) { session.progress = known + done; render(); } });
    if (!active(session)) return;
    for (const [avatar, state] of states) session.states.set(avatar, state);
    session.complete = true;
    render(); describe();
}

function setMode(mode) {
    if (!run || run.applying || !run.enabled.character) return;
    run.mode = mode;
    run.selection.character = null;
    const ctx = getContext();
    ctx.extensionSettings[KEY] = { ...ctx.extensionSettings[KEY], mode };
    ctx.saveSettingsDebounced();
    render(); describe();
    if (mode !== 'all' && !run.complete && !run.scan) run.scan = scan(run);
}

function setEnabled(kind, enabled) {
    if (!run || run.applying || !PICKER_KINDS.includes(kind)) return;
    run.enabled[kind] = enabled;
    if (!enabled) delete run.selection[kind];
    const ctx = getContext();
    ctx.extensionSettings[KEY] = { ...ctx.extensionSettings[KEY], enabled: { ...run.enabled } };
    ctx.saveSettingsDebounced();
    // Cancelling a character scan retains already cached classifications.
    if (kind === 'character') refresh(false, true);
    else { render(); describe(); }
}

function draw(kind) {
    if (!run || run.applying) return;
    if (run.enabled.character && (kind === 'character' || kind === 'all') && run.mode !== 'all' && !run.complete) return;
    run.selection = drawSelection(run.selection, run.enabled, kind, candidates);
    render(); describe();
}

function revealChat(session) {
    session.handedOff = true;
    session.focus = null;
    dialog.close();
    // Use the host's own drawer toggles so its icons and layout stay in sync.
    for (const drawer of document.querySelectorAll('.drawer-content.openDrawer')) {
        if (drawer.classList.contains('pinnedOpen') && !drawer.querySelector('#random-play-settings')) continue;
        drawer.closest('.drawer')?.querySelector('.drawer-toggle')?.click();
    }
}

async function apply() {
    const session = run;
    if (!session || applyInProgress || session.applying || session.pending) return;
    applyInProgress = true;
    session.applying = true;
    render(); say('뽑은 조합을 적용하고 있어요…');
    try {
        await applySelection(checkedSelection(session.selection, session.enabled), host, () => revealChat(session));
        if (active(session)) revealChat(session);
    } catch (error) {
        if (active(session)) { session.pending = Boolean(error.pending); say(error.message || '적용하지 못했어요. 현재 설정을 확인해 주세요.'); }
        else if (session.handedOff) {
            if (globalThis.toastr?.error) globalThis.toastr.error(error.message, '랜덤플레이');
            else console.error('[Random Play]', error);
        }
    } finally {
        applyInProgress = false;
        if (active(session)) { session.applying = false; render(); }
    }
}

function refresh(force = true, preserveSelection = false) {
    if (!run || run.applying) return;
    const mode = run.mode;
    const enabled = run.enabled;
    run.abort?.abort();
    if (force) historyCache.clear();
    const characters = host.characters();
    const states = historyCache.snapshot(characters, getContext());
    const selection = preserveSelection ? { ...run.selection, character: null } : {};
    run = { mode, enabled, states, complete: states.size === characters.length, scan: null, progress: states.size, abort: new AbortController(), selection, applying: false, pending: Boolean(run.pending), focus: run.focus };
    render(); describe();
    if (enabled.character && mode !== 'all' && !run.complete) run.scan = scan(run);
}

function open() {
    if (applyInProgress) {
        globalThis.toastr?.info('채팅 전환이 마무리되는 중이에요.', '랜덤플레이');
        return;
    }
    if (!dialog) buildDialog();
    if (dialog.open) return;
    const saved = getContext().extensionSettings[KEY];
    run = { mode: ['new', 'played', 'all'].includes(saved?.mode) ? saved.mode : 'all', enabled: normalizeEnabled(saved?.enabled), focus: document.activeElement };
    dialog.showModal();
    refresh(false);
}

function initialize() {
    if (document.getElementById('random-play-settings')) return;
    const panel = document.createElement('div');
    panel.id = 'random-play-settings';
    panel.className = 'random-play-settings';
    panel.innerHTML = '<div class="inline-drawer"><div class="inline-drawer-toggle inline-drawer-header"><b>🎲 랜덤플레이</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div><div class="inline-drawer-content"><p>연결 프로필 · 프리셋 · 캐릭터를 랜덤으로 조합해요.</p><button class="menu_button rp-open">🎲 랜덤플레이 열기</button></div></div>';
    panel.querySelector('button').addEventListener('click', open);
    const container = document.querySelector('#extensions_settings2, #extensions_settings');
    if (container) container.append(panel);
    const menu = document.getElementById('extensionsMenu');
    if (menu && !document.getElementById('random-play-menu')) {
        const button = document.createElement('button');
        button.id = 'random-play-menu';
        button.className = 'list-group-item flex-container flexGap5';
        button.innerHTML = '<span class="fa-solid fa-dice" aria-hidden="true"></span><span>랜덤플레이</span>';
        button.addEventListener('click', open);
        menu.append(button);
    }
}

const ctx = getContext();
let historyRefreshQueued = false;
watchHistoryChanges(historyCache, getContext, () => {
    if (!run || !dialog?.open || run.applying || historyRefreshQueued) return;
    historyRefreshQueued = true;
    queueMicrotask(() => {
        historyRefreshQueued = false;
        if (run && dialog?.open && !run.applying) refresh(false, true);
    });
});
const initialized = (ctx.eventTypes || ctx.event_types)?.APP_READY;
if (initialized && ctx.eventSource?.on) ctx.eventSource.on(initialized, initialize);
// Also cover versions whose APP_READY listeners are not replayed after initialization.
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
else initialize();
