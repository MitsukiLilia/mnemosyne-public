// 装配层:取 ctx、绑酒馆事件、建魔杖菜单入口与悬浮球、挂面板。
// 事件处理的原则(性能铁律):每个事件只处理受影响的楼层,不整本重算;所有写入走 scheduleSave 合并。
import {
    beginEvent, consumeDeletePoint, noteAppend, peekData, scheduleSave, stats as stateStats,
    syncRefs, verifyAfter, verifyAll, verifyFloor, ensureData, floorId,
} from './core/state.js';
import { getSettings, saveSettings } from './core/settings.js';
import { kick, perf, config as recorderConfig, setGenerating, resetRecorderRuntime, whenIdle, noteRollback, resumeAutoFold } from './core/recorder.js';
import * as recorder from './core/recorder.js';
import * as fold from './core/fold.js';
import * as hide from './core/hide.js';
import * as inject from './core/inject.js';
import { status, emitChange, pushNotice, subscribe } from './core/bus.js';
import { alertsOf } from './core/memory.js';
import { createPanel } from './ui/panel.js';
import { resetJump } from './core/jump.js';
import { ICON_MENU, ICON_CLOSE } from './ui/icons.js';
import { openThreads, setThreadLit } from './core/threads.js';
import { isOwnTextEdit } from './core/textfix.js';

// 自报家门:排查「更新了却在跑旧码」时,控制台比对版本号即知真伪。
export const MNEMO_VERSION = '0.10.0';
globalThis.__MNEMO_VERSION = MNEMO_VERSION;
console.info(`[Mnemosyne] v${MNEMO_VERSION} 已加载`);

const getCtx = () => globalThis.SillyTavern.getContext();

function waitForExtensionsMenu(cb) {
    const found = document.getElementById('extensionsMenu');
    if (found) { cb(found); return; }
    const timer = setInterval(() => {
        const el = document.getElementById('extensionsMenu');
        if (el) { clearInterval(timer); cb(el); }
    }, 400);
}

let panel = null;
let fab = null;

// ── 校验结果的统一收尾 ──
// 只做:取消失效札记的隐藏、提示、重算注入、排一次保存、催自动记录重新记。
// quietFolded:这次改动是「原文修正」自己刚写的(用户点了「照改」或「撤回」)。已折叠范围照旧更新指纹,但不弹
// 「在长期记忆覆盖范围内被改动」那句——长期记忆里那一处早已按事实改对了,没有什么要用户再去手动编辑的。其余一切照旧。
function handleVerify(ctx, res, label, quietFolded = false) {
    if (!res.changed) { inject.refreshInject(ctx); return; } // 没坏也要重算:锚点筛选依赖最近几楼
    const s = getSettings(ctx);
    beginEvent(ctx);
    hide.reconcile(ctx, s.reserve);
    if (res.invalidated.length) {
        pushNotice(`${label},对应记录已作废,将重新记录`);
    }
    if (res.foldedTouched.length && !res.rolledBack && !res.pointsDropped && !quietFolded) {
        const n = res.foldedTouched[0] + 1;
        pushNotice(`第 ${Math.max(1, n)} 楼在长期记忆覆盖范围内被改动,可手动编辑长期记忆`);
    }
    for (const msg of res.notices) pushNotice(msg);
    if (res.rolledBack) noteRollback(); // 长期记忆回退了:恢复成未折叠的札记可能又超阈值,让自动记录顺带重新折叠
    scheduleSave(ctx);
    inject.refreshInject(ctx);
    kick(ctx);
    emitChange();
}

// ── 聊天看起来没读出来 ──
// 酒馆重新加载聊天时如果读文件失败,会把它当成新聊天、只留一条开场白。这时拿记忆去和楼层核对,
// 札记会全部对不上:作废、长期记忆回退、隐藏登记清空——而保存一旦没被拦住,这些就真的写进了存档。
// 所以「已经有要和楼层对上的记录(札记、隐藏登记),聊天却只有 ≤1 楼」时,这一次什么都不动,等聊天真的读出来再核对。
// 只看这两条。在酒馆里删楼走 MESSAGE_DELETED,不经过这里。手动改聊天文件只剩开场白、或导入一份只有开场白却带着旧记忆的聊天,
// 也会被认成这样:后果只是记忆暂时没被整理(面板照旧显示旧记忆),等聊天里有了第二楼、下次换回这个聊天时照常核对。
function looksUnread(ctx, data) {
    if (!data) return false;
    const hasRecords = (data.capsules?.length ?? 0) > 0 || (data.hiddenIds?.length ?? 0) > 0;
    return hasRecords && (ctx.chat?.length ?? 0) <= 1;
}

// ── 事件 ──
function onReceived() {
    const ctx = getCtx();
    if (!getSettings(ctx).enabled) return;
    beginEvent(ctx);
    // 「继续」是在最后一楼后面接着写,酒馆只发 MESSAGE_RECEIVED:这一楼要是已经记录过,札记就对不上了,核对一次
    const last = (ctx.chat?.length ?? 0) - 1;
    if (last >= 0 && floorId(ctx.chat[last])) {
        const res = verifyFloor(ctx, last);
        if (res.changed) handleVerify(ctx, res, `第 ${last + 1} 楼变了`);
    }
    noteAppend(ctx);
    hide.syncReserve(ctx, getSettings(ctx).reserve);
    inject.refreshInject(ctx);
    kick(ctx);
}
function onSent() {
    const ctx = getCtx();
    if (!getSettings(ctx).enabled) return;
    beginEvent(ctx);
    noteAppend(ctx);
    hide.syncReserve(ctx, getSettings(ctx).reserve);
    inject.refreshInject(ctx);
}
function onFloorChanged(index) {
    const ctx = getCtx();
    if (!getSettings(ctx).enabled || !Number.isInteger(index)) return;
    // 没读出来的聊天里改开场白、换开场白:那一楼没有我们的楼层 id,核对会把所有札记当成被删。同上,不动
    if (looksUnread(ctx, peekData(ctx))) { console.info('[Mnemosyne] 聊天看起来没有读出来,这次改动不核对记忆'); inject.refreshInject(ctx); return; }
    beginEvent(ctx);
    // 「原文修正」自己刚改的那一楼(一次性标记,见 core/textfix.js 的 isOwnTextEdit):核对照常做,只是已折叠范围不弹提示
    const own = isOwnTextEdit(ctx.chat[index]);
    const res = verifyFloor(ctx, index);
    handleVerify(ctx, res, `第 ${index + 1} 楼变了`, own);
    // 连着改同一则(已作废的)札记范围里的几楼:第一次之后札记已经不在,这里什么都不用做;
    // 但要是自动记录正在重记这一段,它会因为楼变了放弃那一批——催一次,等它放开后重来
    if (own && !res.changed) kick(ctx);
}
function onDeleted() {
    const ctx = getCtx();
    if (!getSettings(ctx).enabled) return;
    beginEvent(ctx);
    const point = consumeDeletePoint(ctx);
    const res = verifyAfter(ctx, point);
    if (!res.changed) hide.reconcile(ctx, getSettings(ctx).reserve); // 札记都没坏也要整理:聊天变短,保留区退回到已隐藏的楼
    handleVerify(ctx, res, `第 ${point + 1} 楼附近有楼层被删除`);
}
function onChatChanged() {
    const ctx = getCtx();
    resetRecorderRuntime();
    // 搜索和跳转的状态都只属于刚才那个聊天:清掉搜索词、结果、净化缓存,退出搜索视图,撤掉「回到最新」和加载提示
    resetJump();
    panel?.resetChat();
    if (!ctx.chatMetadata) { inject.refreshInject(ctx); emitChange(); return; }
    beginEvent(ctx);
    syncRefs(ctx);
    const s = getSettings(ctx);
    const data = peekData(ctx);
    if (looksUnread(ctx, data)) { // 不核对、不整理隐藏、不催记录、不改数据、不排保存;注入的仍是已有的记忆
        console.info('[Mnemosyne] 聊天看起来没有读出来(只有开场白,记忆里却有札记),这次不核对记忆,等聊天重新读出来');
        inject.refreshInject(ctx);
        emitChange();
        return;
    }
    if (data?.backfill?.running) { data.backfill.running = false; scheduleSave(ctx); } // 上次中途关页留下的残标记
    if (s.enabled && data) {
        const res = verifyAll(ctx);                       // 整本核对,只此一次
        if (res.changed) handleVerify(ctx, res, '有楼层在别处被改动');
        hide.reconcile(ctx, s.reserve, { withHide: true });
    }
    inject.refreshInject(ctx);
    kick(ctx);
    emitChange();
}
function onGenStart(type, params, dryRun) {
    if (dryRun) return;
    setGenerating(true);
    inject.refreshInject(getCtx()); // 记录语言跟预设走:切完预设直接重新生成时,注入标签的语言也要是新的
}
function onGenEnd() { setGenerating(false); kick(getCtx()); }

// ── 悬浮球 ──
// 悬浮球登记处(与其他插件共用的页面级约定,各自内联):报到后,收纳方把 hub.active 置真时不画自己的球。
// 没有收纳方时 active 一直是假,下面这几行不改变任何表现。
const fabHub = (globalThis.__stFabDock ??= { v: 1, entries: new Map(), active: false });
const FAB_HUB_ID = 'mnemosyne';
const fabHubChanged = () => document.dispatchEvent(new CustomEvent('stfabdock:change'));
let fabAlertOn = false;
/** 角标现在的颜色:与 style.css 里 .mn-alert::after 的日 / 夜两个色一致 */
function fabDotColor(theme) {
    const night = theme === 'night' || (theme !== 'day' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
    return night ? '#F29AAE' : '#A24B5A';
}
function syncFabHub(show, theme) {
    const had = fabHub.entries.get(FAB_HUB_ID);
    if (!show) {
        if (had) { fabHub.entries.delete(FAB_HUB_ID); fabHubChanged(); }
        return;
    }
    const dotColor = fabDotColor(theme);
    if (had && had.alert === fabAlertOn && had.dotColor === dotColor) return;
    fabHub.entries.set(FAB_HUB_ID, {
        id: FAB_HUB_ID, name: 'Mnemosyne', label: '记忆', icon: ICON_MENU, dotColor,
        open: () => panel.toggle(), alert: fabAlertOn,
    });
    fabHubChanged();
}
const syncFabDocked = () => fab?.classList.toggle('mn-docked', fabHub.active === true);
document.addEventListener('stfabdock:active', syncFabDocked);

function ensureFab() {
    const ctx = getCtx();
    const s = getSettings(ctx);
    if (!s.showFab) { fab?.remove(); fab = null; syncFabHub(false); return; }
    if (fab) { fab.dataset.theme = s.theme; syncFabHub(true, s.theme); return; }
    fab = document.createElement('div');
    fab.id = 'mnemosyne-fab';
    fab.dataset.theme = s.theme; // 角标的颜色按日夜主题定(auto 时由 style.css 的媒体查询决定)
    fab.title = 'Mnemosyne';
    fab.innerHTML = ICON_MENU;
    syncFabAlert();
    if (Number.isFinite(s.fabTop)) fab.style.top = s.fabTop + 'px';
    syncFabDocked();
    document.body.appendChild(fab);
    syncFabHub(true, s.theme);
    syncFabDocked(); // 报到后收纳方可能当场把 active 置真
    let drag = null;
    fab.addEventListener('pointerdown', (e) => { drag = { y: e.clientY, top: fab.offsetTop, moved: false }; fab.setPointerCapture(e.pointerId); });
    fab.addEventListener('pointermove', (e) => {
        if (!drag) return;
        const dy = e.clientY - drag.y;
        if (Math.abs(dy) > 6) drag.moved = true;
        if (drag.moved) fab.style.top = Math.min(window.innerHeight - 56, Math.max(8, drag.top + dy)) + 'px';
    });
    fab.addEventListener('pointerup', () => {
        if (!drag) return;
        if (!drag.moved) panel.toggle();
        else { const c = getCtx(); getSettings(c).fabTop = fab.offsetTop; saveSettings(c); }
        drag = null;
    });
    fab.addEventListener('pointercancel', () => { drag = null; });
}

/** 悬浮球角标:有记录失败、折叠失败或未处理的不一致提醒时亮一个小圆点(面板关着也看得到)。订阅 bus,只切一个 class。 */
function syncFabAlert() {
    let pending = false;
    try { pending = alertsOf(peekData(getCtx())).length > 0; } catch { /* 取不到聊天时当没有 */ }
    fabAlertOn = !!(status.error || status.foldError || pending);
    fab?.classList.toggle('mn-alert', fabAlertOn);
    if (fab) { try { syncFabHub(true, getSettings(getCtx()).theme); } catch { /* 取不到设置时下次再同步 */ } }
}

// ── 点亮中的线:输入框上方的一条细栏 ──
// 点亮会一直保持到用户取消或这条线收好;写着写着容易忘了它还亮着(模型每一轮都会被告知「打算近期回收」),
// 所以在输入框上方常驻一行:看得见哪几条亮着,点 × 直接熄灭,点文字打开伏笔页。没有点亮的线时整条不存在,不占地方。
// 放进酒馆的 #form_sheld、排在输入框前面(普通文档流,不用 fixed:酒馆页面带 transform 时 fixed 的位置不可信)。
let litBar = null;
function syncLitBar() {
    let lit = [];
    try {
        const ctx = getCtx();
        if (getSettings(ctx).enabled) lit = openThreads(peekData(ctx)).filter(t => t.lit);
    } catch { /* 取不到聊天时当没有 */ }
    const host = document.getElementById('form_sheld');
    if (!lit.length || !host) { litBar?.remove(); litBar = null; return; }
    if (!litBar) {
        litBar = document.createElement('div');
        litBar.id = 'mnemosyne-lit';
        litBar.addEventListener('click', (e) => {
            const off = e.target.closest('[data-off]');
            if (off) { setThreadLit(getCtx(), off.dataset.off, false); return; }
            if (e.target.closest('[data-open]')) panel.open('threads');
        });
    }
    if (litBar.parentNode !== host) host.insertBefore(litBar, host.firstChild);
    const sig = lit.map(t => `${t.id}\u0001${t.t}`).join('\u0002');
    if (litBar.dataset.sig === sig) return;
    litBar.dataset.sig = sig;
    litBar.dataset.theme = getSettings(getCtx()).theme;
    litBar.replaceChildren(...lit.map((t) => {
        const chip = document.createElement('span');
        chip.className = 'mn-lit-chip';
        const text = document.createElement('button');
        text.type = 'button'; text.className = 'mn-lit-text'; text.dataset.open = '1';
        text.title = '点亮中的线,打开伏笔页';
        text.textContent = `点亮中:${t.t}`;
        const off = document.createElement('button');
        off.type = 'button'; off.className = 'mn-lit-off'; off.dataset.off = t.id;
        off.title = '熄灭'; off.setAttribute('aria-label', '熄灭');
        off.innerHTML = ICON_CLOSE;
        chip.append(text, off);
        return chip;
    }));
}

let wasEnabled = null;
function onSettingsChanged() {
    const ctx = getCtx();
    resumeAutoFold(); // 改了设置(换模型、调上限……):自动折叠要是暂停着,恢复
    const enabled = !!getSettings(ctx).enabled;
    ensureFab();
    syncLitBar();
    if (enabled && wasEnabled === false && peekData(ctx) && !looksUnread(ctx, peekData(ctx))) {
        // 关闭期间的编辑、删楼都没有核对过:重新启用时整本核对一次(聊天看起来没读出来时不核对,理由见 looksUnread)
        beginEvent(ctx);
        const res = verifyAll(ctx);
        if (res.changed) handleVerify(ctx, res, '关闭期间有楼层被改动');
    }
    wasEnabled = enabled;
    inject.refreshInject(ctx);
    if (getSettings(ctx).enabled) { hide.syncReserve(ctx, getSettings(ctx).reserve); kick(ctx); }
}

function main() {
    // 酒馆加载扩展的 style.css 时不带版本号,浏览器会一直用缓存里的旧版:更新后新加的东西(「最新」按钮、加载提示)没有样式。
    // 自己再挂一份带版本号的,规则相同,后挂的生效。
    try {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = `${new URL('./style.css', import.meta.url).href}?v=${MNEMO_VERSION}`;
        document.head.appendChild(link);
    } catch { /* 挂不上就用酒馆加载的那份 */ }
    panel = createPanel({ getCtx, onSettingsChanged });
    subscribe(syncFabAlert);
    subscribe(syncLitBar);
    const ctx = getCtx();
    wasEnabled = !!getSettings(ctx).enabled;
    const { eventSource, eventTypes: ev } = ctx;

    eventSource.on(ev.MESSAGE_RECEIVED, onReceived);
    eventSource.on(ev.MESSAGE_SENT, onSent);
    eventSource.on(ev.MESSAGE_EDITED, onFloorChanged);
    if (ev.MESSAGE_UPDATED) eventSource.on(ev.MESSAGE_UPDATED, onFloorChanged);
    eventSource.on(ev.MESSAGE_SWIPED, onFloorChanged);
    eventSource.on(ev.MESSAGE_DELETED, onDeleted);
    eventSource.on(ev.CHAT_CHANGED, onChatChanged);
    // 「生成开始」听 GENERATION_AFTER_COMMANDS:从输入框发斜杠指令时酒馆也会发 GENERATION_STARTED,
    // 随后直接返回、不发结束事件,听它会让「生成中」一直挂着。AFTER_COMMANDS 只在真要生成时才发。
    const genStartEv = ev.GENERATION_AFTER_COMMANDS || ev.GENERATION_STARTED;
    if (genStartEv) eventSource.on(genStartEv, onGenStart);
    if (ev.GENERATION_ENDED) eventSource.on(ev.GENERATION_ENDED, onGenEnd);
    if (ev.GENERATION_STOPPED) eventSource.on(ev.GENERATION_STOPPED, onGenEnd);

    waitForExtensionsMenu((menu) => {
        if (document.getElementById('mnemosyne-menu-item')) return;
        const item = document.createElement('a');
        item.id = 'mnemosyne-menu-item';
        item.className = 'list-group-item';
        item.href = '#';
        item.title = 'Mnemosyne';
        item.innerHTML = `${ICON_MENU}<span>Mnemosyne</span>`;
        item.addEventListener('click', (e) => { e.preventDefault(); panel.toggle(); });
        menu.appendChild(item);
    });
    inject.registerMacro(ctx, getCtx);
    ensureFab();
    // 扩展在聊天已打开之后才加载时,CHAT_CHANGED 早已过去:启动时补跑一次
    if (getCtx().chatMetadata) onChatChanged();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main);
else main();

/** 测试台入口:不属于对外 API。 */
export const api = {
    get panel() { return panel; },
    recorder, fold, hide, inject, status, perf, recorderConfig, whenIdle, stateStats,
    ensureData, onChatChanged,
    handlers: { onReceived, onSent, onFloorChanged, onDeleted, onChatChanged, onSettingsChanged },
};
