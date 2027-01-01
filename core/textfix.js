// 按事实回原文逐处修正:用户在某条事实旁点「查写错的原文」→ 圈出可能写错的楼 → 副模型读这些楼的原文,只交一份清单
// (哪一楼、哪一句、建议改成什么)→ 程序核对 → 用户一条一条看,点了才写进正文。
// 这是本插件唯一往聊天正文(chat[i].mes)里写字的地方,下面几条是死规矩,改这个文件时先对一遍:
//   ① 不点不写:对 mes 的写入只有 applyTextFix(用户点了那一条的「照改」)和 undoTextFix(点了「撤回」)两处,没有自动应用,没有「全部照改」;
//   ② 模型不交全文:它只回「楼号 + 逐字原句 + 建议句」,写入是程序做的一次字符串替换,那一句以外的字符一个不动;
//   ③ 原句必须在那一楼里原样找到、且只有一处才能换;点「照改」的那一刻重新核对一次(这期间用户可能手改过那一楼);
//   ④ 每次替换都留底(data.textEdits),可以逐条撤回;
//   ⑤ 只改当前显示的那个回复版本(mes,以及 swipes 里当前那一格),别的版本不碰;
//   ⑥ 范围只限与用户钉住的事实矛盾的句子,不做通用校对。
// 清单存在 data.textFix(只留最近一次查的),留底存在 data.textEdits(最新 100 条);两个字段都是「没有就当空」,不迁移旧数据。

import { assignFloorId, beginEvent, idIndex, isStory, liveMeta, peekData, resolveCapsule, scheduleSave } from './state.js';
import { ITEM_KIND, factsOf, keysOf, sectionsFromText } from './memory.js';
import { parsePeople } from './people.js';
import { fixesOf } from './facts.js';
import { stripReasoning } from './purify.js';
import { PROMPT_TEXT_FIX } from './prompts.js';
import { generateJson, llmOptsFrom } from './llm.js';
import { getSettings } from './settings.js';
import { emitChange, status } from './bus.js';
// 和 recorder.js 互相引用(它包互斥,这里借它的分批):两边都只在函数里用对方的导出
import { isGenerating, packRounds } from './recorder.js';

export const TEXT_EDIT_MAX = 100;   // data.textEdits 只留最新这么多条
const QUOTE_SHOWN_MAX = 300;        // 对不上的原句只用来给人看,太长的截掉(能替换的原句一个字都不截)

/** 读清单:没有这个字段、或结构不对,都当没有。 */
export const textFixOf = (data) => (data?.textFix && typeof data.textFix === 'object' && Array.isArray(data.textFix.items) ? data.textFix : null);
/** 读留底:没有这个字段、或不是数组,都当空。 */
export const textEditsOf = (data) => (Array.isArray(data?.textEdits) ? data.textEdits.filter(x => x && typeof x === 'object') : []);

const makeId = (pre) => pre + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);

/** needle 在 hay 里出现几处(重叠的也各算一处:宁可判成「不止一处」也不换错地方)。 */
export function countOf(hay, needle) {
    if (!needle) return 0;
    let n = 0;
    for (let p = hay.indexOf(needle); p >= 0; p = hay.indexOf(needle, p + 1)) n++;
    return n;
}

/**
 * 压成一行(原句本来不跨行,换进去的句子也不能带换行):换行两边都是半角字符时换成一个空格,否则直接接上;再去掉首尾空白。
 */
export function oneLine(text) {
    return String(text ?? '').replace(/[ \t]*[\r\n]+[ \t]*/g, (m, at, all) => (/[\x21-\x7e]$/.test(all.slice(0, at)) && /^[\x21-\x7e]/.test(all.slice(at + m.length)) ? ' ' : '')).trim();
}

// ── 入口与圈楼 ──

/** 按这条事实改正过的记录(v0.9.4 核对时留下的):一次核对多行时 fact 是几行用「;」拼起来的,所以按「包含这一行」判断。 */
export function fixesForFact(data, line) {
    const t = String(line || '');
    return t ? fixesOf(data).filter(f => typeof f.fact === 'string' && f.fact.includes(t)) : [];
}

/**
 * 这条事实要找的是谁、当初记错成什么。
 *   names = 这些改正记录的 who,并上人物块里同一个人的全部别名、同一件物品的全部 key;
 *   was   = 旧说法(`名字:说法`,去重),发请求时作为「记录里曾经记成」交给副模型。
 */
export function textFixTargets(data, line) {
    const fixes = fixesForFact(data, line);
    const names = [], was = [];
    const add = (n) => { const t = String(n ?? '').trim(); if (t && !names.includes(t)) names.push(t); };
    const mem = data?.memory;
    const blocks = mem ? parsePeople(String((mem.sections || sectionsFromText(mem.text)).people || '')) : []; // 旧存档可能只有全文
    for (const f of fixes) {
        add(f.who);
        if (f.kind === 'item') {
            for (const cap of data.capsules || []) for (const p of cap.points || []) {
                if (p?.k !== ITEM_KIND) continue;
                const keys = keysOf(p);
                if (keys.includes(f.who) || p.t === f.who) keys.forEach(add);
            }
        } else {
            for (const b of blocks) if (b.names.includes(f.who)) b.names.forEach(add);
        }
        const w = `${f.who}:${f.was}`;
        if (f.was && !was.includes(w)) was.push(w);
    }
    return { fixes, names, was };
}

/** 给副模型看的这一楼:原始 mes,只去掉思维链(不过预设正则、不剔标签、不去 HTML——替换要落在原始 mes 上,模型看到的得和它一致)。 */
const floorText = (ctx, msg) => stripReasoning(ctx, String(msg?.mes ?? ''));

/**
 * 圈楼。返回 { names, was, floors: [楼的下标,升序] }。
 * 默认范围 = 三部分并起来:
 *   a. 这些改正记录的 capId 那则札记覆盖的楼;
 *   b. 记过名字表里的人的外貌、或名字表里物品的外观的札记(已折叠的也算)覆盖的楼;
 *   c. 还没有被任何札记覆盖的楼(最近的保留区、还没记录的)。
 * wide = true(「扩大范围」):全部楼。
 * 两种范围最后都再筛一遍:只要角色回复楼(不要用户楼、不要酒馆原生的系统消息),并且给副模型看的那段文字里出现名字表里的任何一个名字。
 */
export function textFixScope(ctx, line, { wide = false } = {}) {
    const data = peekData(ctx);
    const { fixes, names, was } = textFixTargets(data, line);
    const chat = ctx.chat || [];
    const floors = [];
    if (!names.length) return { names, was, floors };
    beginEvent(ctx);
    let pick = null; // null = 不按札记圈,全部楼都看
    if (!wide) {
        pick = new Set();
        const covered = new Uint8Array(chat.length);
        const capIds = new Set(fixes.map(f => f.capId).filter(Boolean));
        for (const cap of data.capsules || []) {
            const { fi, ti } = resolveCapsule(ctx, cap);
            if (fi < 0 || ti < fi) continue;
            for (let i = fi; i <= ti; i++) covered[i] = 1;
            const hit = capIds.has(cap.id)
                || (Array.isArray(cap.looks) && cap.looks.some(l => names.includes(l?.who)))
                || (Array.isArray(cap.points) && cap.points.some(p => p?.k === ITEM_KIND && p.d && keysOf(p).some(k => names.includes(k))));
            if (hit) for (let i = fi; i <= ti; i++) pick.add(i);
        }
        for (let i = 0; i < chat.length; i++) if (!covered[i]) pick.add(i);
    }
    for (let i = 0; i < chat.length; i++) {
        if (pick && !pick.has(i)) continue;
        const m = chat[i];
        if (!m || m.is_user || !isStory(ctx, m)) continue;
        const text = floorText(ctx, m);
        if (names.some(n => text.includes(n))) floors.push(i);
    }
    return { names, was, floors };
}

/** 分批:沿用写札记的那套(packRounds:上下文 × batchBudgetRatio 的 token 预算,外加每批最多 batchMaxRounds 条),这里一楼当一轮。 */
function packFloors(ctx, floors) {
    return packRounds(ctx, floors.map(i => ({ fi: i, ti: i, idxs: [i] })), getSettings(ctx)).map(p => p.map(r => r.fi));
}

/** 发请求之前给用户报数:要读几楼、大约分几次请求。只算不发。 */
export function planTextFix(ctx, line, opts = {}) {
    const scope = textFixScope(ctx, line, opts);
    return { wide: !!opts.wide, names: scope.names, was: scope.was, floors: scope.floors.length, batches: scope.floors.length ? packFloors(ctx, scope.floors).length : 0 };
}

// ── 读原文、出清单 ──

/**
 * 本地核对副模型交回的清单。snap = 这一批发请求时的各楼 [{ i, msg }]。
 *   floor 不是这一批里的楼(或那一楼在等待期间被删、挪了位置)→ 丢;
 *   quote 在那一楼现在的 mes 原文里原样出现且恰好一处 → canReplace: true(对不上时去掉首尾空白再比一次);
 *   对不上、不止一处、或 quote 跨了行 → 留着给人看,但 canReplace: false;
 *   to 与 quote 相同 → 丢;to 为空 → 留着,由用户自己写。
 */
export function verifyTextFixItems(ctx, snap, out) {
    const byNo = new Map(snap.map(s => [s.i + 1, s]));
    const items = [];
    const seen = new Set();
    for (const it of Array.isArray(out?.items) ? out.items : []) {
        const s = byNo.get(Number(String(it?.floor ?? '').match(/\d+/)?.[0]));
        if (!s || ctx.chat[s.i] !== s.msg) continue;
        let quote = typeof it.quote === 'string' ? it.quote : '';
        if (!quote.trim()) continue;
        const mes = String(s.msg.mes ?? '');
        let n = countOf(mes, quote);
        if (n !== 1 && quote.trim() !== quote && countOf(mes, quote.trim()) === 1) { quote = quote.trim(); n = 1; }
        const canReplace = n === 1 && !/[\r\n]/.test(quote);
        if (!canReplace) quote = quote.trim().slice(0, QUOTE_SHOWN_MAX);
        const to = oneLine(typeof it.to === 'string' ? it.to : '');
        if (to === quote || to === quote.trim()) continue;
        const key = `${s.i}\u0001${quote}`;
        if (seen.has(key)) continue; // 同一楼同一句报了两遍
        seen.add(key);
        items.push({ id: makeId('tf'), floorId: assignFloorId(ctx, s.i), quote, to, canReplace, state: 'open' });
    }
    return items;
}

let stopWanted = false;
/** 「停」:正在路上的那一个请求回来后照收,后面的批不再发;已经拿到的清单留着。 */
export function stopTextFix() {
    if (!status.textfix) return;
    stopWanted = true;
    status.textfix.stop = true;
    emitChange();
}

/**
 * 读原文、出清单(不带互斥,外面由 recorder.js 的 scanTextFixExclusive 包一层,和记录、折叠、核对用同一把锁)。
 * 只有用户在视图里点了「开始」才会走到这里。一批一个请求,顺序发;每一批回来就把核对过的条目并进 data.textFix。
 * 上一次的清单在第一批成功回来时才被盖掉(第一批就失败的话,旧清单原样留着)。
 * 聊天换了、数据被换掉 → 这次扫描作废,什么都不写,返回 { skipped: 'stale' }。
 * 请求失败往外抛(err.partial = 之前几批已经存下的 { floors, found });成功返回 { floors, found, batches, stopped }。
 */
export async function scanTextFix(ctx, line, { wide = false } = {}) {
    const data = peekData(ctx);
    if (!data || !factsOf(data).includes(line)) return { skipped: 'stale' };
    const scope = textFixScope(ctx, line, { wide });
    if (!scope.floors.length) return { floors: 0, found: 0, batches: 0, none: true };
    const settings = getSettings(ctx);
    const meta = ctx.chatMetadata;
    const batches = packFloors(ctx, scope.floors);
    const head = `【事实(用户确认)】\n- ${line}\n\n【记录里曾经记成】\n${scope.was.map(x => `- ${x}`).join('\n') || '(无)'}\n\n【原文】\n`;
    stopWanted = false;
    status.textfix = { batch: 0, batches: batches.length, stop: false };
    let list = null, stopped = false;
    try {
        for (let b = 0; b < batches.length; b++) {
            if (stopWanted) { stopped = true; break; }
            status.textfix.batch = b + 1;
            emitChange();
            const snap = batches[b].map(i => ({ i, msg: ctx.chat[i] }));
            const user = head + snap.map(s => `【第 ${s.i + 1} 楼】\n${floorText(ctx, s.msg)}`).join('\n\n');
            let out;
            try {
                // lang / inputLang 清空:这条提示词不接记录语言的说明,建议句跟原文的语言走
                out = await generateJson(ctx, PROMPT_TEXT_FIX, user, { ...llmOptsFrom(ctx, settings), lang: '', inputLang: '', alias: 'textfix' });
            } catch (err) {
                if (list && err && typeof err === 'object') err.partial = { floors: list.floors, found: list.items.length };
                throw err;
            }
            if (liveMeta(ctx) !== meta || peekData(ctx) !== data) return { skipped: 'stale' };
            const items = verifyTextFixItems(ctx, snap, out);
            if (!list) { list = { fact: line, ts: Date.now(), floors: 0, items: [] }; data.textFix = list; }
            list.floors += snap.length;
            list.items.push(...items);
            scheduleSave(ctx);
            emitChange();
        }
    } finally {
        status.textfix = null;
        stopWanted = false;
    }
    return { floors: list ? list.floors : 0, found: list ? list.items.length : 0, batches: batches.length, stopped };
}

// ── 写进正文 ──

// 「这一楼是我们自己刚改的」:消息对象 → 我们写进去的那份 mes。index.js 的 onFloorChanged 用 isOwnTextEdit 认它:
// 对象是同一个、mes 还是我们写的那一份才算;发完两个事件后撤掉。别的楼的改动、这一楼后来别人的改动都对不上,不会被当成自己的。
const own = new WeakMap();
export const isOwnTextEdit = (msg) => !!msg && typeof msg === 'object' && own.has(msg) && own.get(msg) === msg.mes;

/**
 * 把第 idx 楼 mes 里唯一的那一处 from 换成 to(下标切片拼接;不用 String.replace:to 里可能有 `$&`、`$1`)。from 不是恰好一处 → 不写,返回 null。
 * swipes:酒馆自己编辑消息时(script.js 的 updateMessage)是 `mes.mes = text`,有 swipe_id 就同时 `mes.swipes[mes.swipe_id] = text`,
 * 也就是 mes 是当前显示的那个版本、swipes[swipe_id] 是它在版本列表里的副本。这里只在那一格确实等于旧正文时同步;
 * 不等于(比如只有开场白的新聊天里,那一格留着没替换宏的原稿)就不动 swipes。别的格一律不碰。
 */
function swapOnce(ctx, idx, from, to) {
    const msg = ctx.chat[idx];
    const old = typeof msg?.mes === 'string' ? msg.mes : '';
    if (countOf(old, from) !== 1) return null;
    const at = old.indexOf(from);
    const next = old.slice(0, at) + to + old.slice(at + from.length);
    msg.mes = next;
    if (Array.isArray(msg.swipes) && Number.isInteger(msg.swipe_id) && msg.swipe_id >= 0 && msg.swipe_id < msg.swipes.length && msg.swipes[msg.swipe_id] === old) {
        msg.swipes[msg.swipe_id] = next;
    }
    own.set(msg, next);
    if (ctx.chatMetadata) ctx.chatMetadata.tainted = true; // 酒馆自己编辑消息时也会打这个记号(这份聊天已经被人动过)
    return { msg, mes: next };
}

/**
 * 写完之后告诉酒馆和别的扩展,顺序照酒馆自己编辑消息(messageEditDone):MESSAGE_EDITED → 重画这一楼 → MESSAGE_UPDATED → 保存聊天。
 * 这一楼没渲染在页面上时不调重画;哪一步出错都不影响后面几步(正文已经改好了)。
 */
async function announce(ctx, idx, w) {
    const ev = ctx.eventTypes || {};
    const emit = async (name) => { try { if (name) await ctx.eventSource?.emit?.(name, idx); } catch (err) { console.warn('[Mnemosyne] 发事件失败', err); } };
    try {
        await emit(ev.MESSAGE_EDITED);
        try {
            if (ctx.chat[idx] === w.msg && typeof ctx.updateMessageBlock === 'function' && document.querySelector(`#chat .mes[mesid="${idx}"]`)) ctx.updateMessageBlock(idx, w.msg);
        } catch (err) { console.warn('[Mnemosyne] 重画这一楼失败', err); }
        await emit(ev.MESSAGE_UPDATED);
        try { await ctx.saveChat?.(); } catch (err) { console.warn('[Mnemosyne] 保存聊天失败', err); }
    } finally {
        if (own.get(w.msg) === w.mes) own.delete(w.msg);
    }
}

const fail = (reason, msg) => ({ ok: false, reason, msg });

/**
 * 写之前的两道拦:这两种时候写进去的字会被冲掉,留底却会显示「已改」,所以干脆不写。
 *   editing:这一楼正开着酒馆自带的编辑框——用户之后一点保存,编辑框里的旧文字会整段盖回去;
 *   busy:酒馆正在生成(含「继续」、重新生成)——流式写入会改写最后一楼,别的楼也不在这时候动。
 */
function blocked(ctx, idx) {
    if (globalThis.document?.querySelector?.(`#chat .mes[mesid="${idx}"] .edit_textarea`)) return fail('editing', '这一楼正开着编辑框,先保存或取消编辑再来');
    if (isGenerating()) return fail('busy', '正在生成回复,等它结束再改');
    return null;
}

/**
 * 「照改」:把清单里这一条的原句换成 text(用户确认过的句子,可能是改过的建议句)。只由用户点这一条的按钮触发。
 * 返回 { ok: true, floor } 或 { ok: false, reason, msg }:
 *   missing(清单里没有这一条、或它不是待处理的)/ gone(楼不在了)/ changed(原句已经不是恰好一处:这条改成不可替换,不写)/ empty / same。
 * 正文、留底、清单状态在同一个 tick 里改完,之后才发事件、存聊天。
 */
export async function applyTextFix(ctx, itemId, text) {
    const data = peekData(ctx);
    const list = textFixOf(data);
    const item = list?.items.find(x => x?.id === itemId);
    if (!item || item.state !== 'open' || !item.canReplace) return fail('missing', '这一条已经不在清单里了');
    beginEvent(ctx);
    const idx = item.floorId ? idIndex(ctx, item.floorId) : -1;
    if (idx < 0) return fail('gone', '这一楼已经不在了');
    const to = oneLine(text);
    if (!to) return fail('empty', '改后的句子是空的');
    if (to === item.quote) return fail('same', '改后的句子和原句一样');
    const stop = blocked(ctx, idx);
    if (stop) return stop;
    const w = swapOnce(ctx, idx, item.quote, to);
    if (!w) { // 这期间这一楼变了:原句没了或变成不止一处
        item.canReplace = false;
        scheduleSave(ctx);
        emitChange();
        return fail('changed', '这一楼在这期间变了,没有改;可以跳过去手改');
    }
    const edit = { id: makeId('te'), ts: Date.now(), floorId: item.floorId, before: item.quote, after: to, fact: list.fact, item: item.id };
    const all = textEditsOf(data).concat(edit);
    data.textEdits = all.length > TEXT_EDIT_MAX ? all.slice(all.length - TEXT_EDIT_MAX) : all;
    item.state = 'done';
    item.applied = to;
    scheduleSave(ctx);
    await announce(ctx, idx, w);
    emitChange();
    return { ok: true, floor: idx + 1 };
}

/**
 * 「撤回」:改后的那句在那一楼里还原样只有一处才撤(换回改前的那句),否则不动。
 * 撤了之后这笔留底删掉,清单里对应的那条回到待处理(清单已经被别的事实盖掉就只撤正文)。
 */
export async function undoTextFix(ctx, editId) {
    const data = peekData(ctx);
    const edit = textEditsOf(data).find(x => x.id === editId);
    if (!edit) return fail('missing', '找不到这一笔改动');
    beginEvent(ctx);
    const idx = edit.floorId ? idIndex(ctx, edit.floorId) : -1;
    if (idx < 0) return fail('gone', '这一楼已经不在了,撤不回去');
    const stop = blocked(ctx, idx);
    if (stop) return stop;
    const w = swapOnce(ctx, idx, String(edit.after ?? ''), String(edit.before ?? ''));
    if (!w) return fail('changed', '这一楼后来又变了,撤不回去,可以跳过去手改');
    data.textEdits = data.textEdits.filter(x => x !== edit);
    const item = textFixOf(data)?.items.find(x => x?.id === edit.item && x.state === 'done');
    if (item) { item.state = 'open'; item.canReplace = true; delete item.applied; }
    scheduleSave(ctx);
    await announce(ctx, idx, w);
    emitChange();
    return { ok: true, floor: idx + 1 };
}

/** 「不改」:这一条标成不改(收到列表底部),正文不动。 */
export function skipTextFix(ctx, itemId) {
    const item = textFixOf(peekData(ctx))?.items.find(x => x?.id === itemId);
    if (!item || item.state !== 'open') return false;
    item.state = 'skipped';
    scheduleSave(ctx);
    emitChange();
    return true;
}

/** 「不改」点错了:放回待处理。 */
export function unskipTextFix(ctx, itemId) {
    const item = textFixOf(peekData(ctx))?.items.find(x => x?.id === itemId);
    if (!item || item.state !== 'skipped') return false;
    item.state = 'open';
    scheduleSave(ctx);
    emitChange();
    return true;
}

/** 清单里这一条现在在第几楼(下标);楼被删了返回 -1。 */
export function textFixFloor(ctx, rec) {
    return rec?.floorId ? idIndex(ctx, rec.floorId) : -1;
}
