// 用户手写的「不会变的事实」、写札记时给副模型的参照材料、不一致提醒、按事实核对已有的记录。
// 事实存在聊天数据顶层(data.facts),不属于 data.memory:折叠、撤销、整理锚点、删楼回退、版本链都不碰它;
// 提醒存在 data.alerts,按事实改过的记录存在 data.fixes。三个字段都是「没有就当空」,不迁移旧数据。
// 回聊天原文逐处修正(v0.10.0)在 textfix.js;这个文件不碰聊天正文。

import { assignFloorId, ensureData, idIndex, liveMeta, peekData, resolveCapsule, scheduleSave } from './state.js';
import { FACTS_PROMPT_LABEL, PROMPT_FACT_CHECK } from './prompts.js';
import {
    ALERT_MAX, ITEM_KIND, POINT_ORIGIN_MAX, activeAnchors, alertsOf, factsOf, keysOf, normalizeFacts, pruneAlerts, rebuildText, sectionsFromText,
} from './memory.js';
import { parsePeople } from './people.js';
import { emitChange, pushNotice } from './bus.js';
import { refreshInject } from './inject.js';
import { getSettings } from './settings.js';
import { generateJson, llmOptsFrom } from './llm.js';
// 和 recorder.js 互相引用:两边都只在函数里用对方的导出,模块加载时不碰,所以先加载谁都行
import { checkFactsExclusive, errText } from './recorder.js';

export { alertsOf, factsOf, pruneAlerts };

/**
 * 写入事实(面板「保存」走这里):规整 → 存 → 重算注入。聊天还没有记忆数据时也能写。返回规整后的数组(同步返回)。
 * 存完之后,这次新增的行(规整后、保存前没有的;改了字的行算新增,删掉的不管)拿去核对已有的记录,见 autoCheckFacts;核对在后面异步跑,不挡保存。
 */
export function setFacts(ctx, lines) {
    const data = ensureData(ctx);
    const before = factsOf(data);
    const list = normalizeFacts(lines);
    if (list.length) data.facts = list; else delete data.facts;
    scheduleSave(ctx);
    refreshInject(ctx);
    emitChange();
    const added = list.filter(x => !before.includes(x));
    if (added.length) autoCheckFacts(ctx, added);
    return list;
}

// ── 逐条改(面板的事实块一条一条操作;存法不变,最后都落到 setFacts) ──

/**
 * 同一条事实换了说法:把按它改过的记录(data.fixes)、原文修正的留底(data.textEdits)和清单(data.textFix)里 fact 含旧文字的,
 * 换成新文字(只换那一段)。这样「查写错的原文」的入口和改过的记录跟着这条事实走,不会因为改了几个字就断开。
 */
function renameFactRefs(data, old, neu) {
    const swap = (rec) => {
        if (!rec || typeof rec.fact !== 'string') return;
        const at = rec.fact.indexOf(old);
        if (at >= 0) rec.fact = rec.fact.slice(0, at) + neu + rec.fact.slice(at + old.length);
    };
    for (const f of Array.isArray(data.fixes) ? data.fixes : []) swap(f);
    for (const e of Array.isArray(data.textEdits) ? data.textEdits : []) swap(e);
    swap(data.textFix);
}

/** 加:text 里每行算一条(空行丢掉、和已有的重复的丢掉,照 normalizeFacts),接在现有事实后面。一次加几条只触发一次核对。返回实际加了几条。 */
export function addFacts(ctx, text) {
    const cur = factsOf(peekData(ctx));
    const fresh = normalizeFacts(text).filter(x => !cur.includes(x));
    if (fresh.length) setFacts(ctx, cur.concat(fresh));
    return fresh.length;
}

/**
 * 改一条:只有这一条变。text 的第一行是它的新说法(记录里的旧文字跟着换,见 renameFactRefs);
 * 输入里要是还有别的行,接在它后面各算一条新的。改成空的、或这一条已经不在了 → 不动,返回 false。
 */
export function editFact(ctx, old, text) {
    const data = peekData(ctx);
    const cur = factsOf(data);
    const k = cur.indexOf(old);
    const lines = normalizeFacts(text);
    if (k < 0 || !lines.length) return false;
    if (lines[0] !== old) renameFactRefs(data, old, lines[0]);
    const next = cur.slice();
    next.splice(k, 1, ...lines);
    setFacts(ctx, next);
    return true;
}

/** 删一条(界面上先确认过)。按它改过的记录、原文修正的留底都原样留着。删行不触发核对。 */
export function removeFact(ctx, line) {
    const cur = factsOf(peekData(ctx));
    if (!cur.includes(line)) return false;
    setFacts(ctx, cur.filter(x => x !== line));
    return true;
}

// ── 给副模型的材料(写札记、折叠合并共用或各用) ──

/** 「不会变的事实」块;没有事实返回空串。 */
export function factsPromptBlock(data) {
    const f = factsOf(data);
    return f.length ? `${FACTS_PROMPT_LABEL}\n${f.map(x => `- ${x}`).join('\n')}` : '';
}

/**
 * 「这一批之前、离它最近的一则札记」的日期与现场(按聊天里的先后,不是数组最后一个)。
 * firstIdx = 这一批第一楼的下标。找不到、或那则既没有 date 也没有 now 时,退回长期记忆的「当前状态」;都没有返回空串。
 */
export function prevStateBlock(ctx, data, firstIdx) {
    let best = null, bestTi = -1;
    for (const cap of data?.capsules || []) {
        const { ti } = resolveCapsule(ctx, cap);
        if (ti >= 0 && ti < firstIdx && ti > bestTi) { best = cap; bestTi = ti; }
    }
    let date = best?.date || '', now = best?.now || '';
    if (!date) { // 紧挨着的那则没记日期(提取模式的札记、模型留空):往前找最近一则有日期的,免得日期链在这里断掉
        let dTi = -1;
        for (const cap of data?.capsules || []) {
            if (!cap.date) continue;
            const { ti } = resolveCapsule(ctx, cap);
            if (ti >= 0 && ti < firstIdx && ti > dTi) { date = cap.date; dTi = ti; }
        }
    }
    if (!date && !now) now = String((data?.memory?.sections || sectionsFromText(data?.memory?.text)).now || '').trim();
    if (!date && !now) return '';
    return `【上一段记录结束时】${date ? `\n日期:${date}` : ''}${now ? `\n现场:\n${now}` : ''}`;
}

export const FIXED_INFO_MAX = 20;
const lookLineOf = (block) => {
    for (const l of block.raw.split('\n')) {
        const m = l.match(/^\s*特征\s*[:：]\s*(.*)$/);
        if (m && m[1].trim()) return m[1].trim();
    }
    return '';
};

/**
 * 「已记下的固定信息」:只挑与这一批正文有关的。
 * 人物特征 = 长期记忆人物块里有「特征:」行、并且这个人的名字(任一别名)出现在这一批正文里;
 * 物品外观 = 生效锚点里类别是物品、有 d、并且 key(任一别名)出现在这一批正文里,写成 `t:d`。
 * 两类合计最多 FIXED_INFO_MAX 条;一条都没有返回空串。
 */
export function fixedInfoBlock(data, batchText) {
    const text = String(batchText || '');
    const people = [], items = [];
    const mem = data?.memory;
    if (mem) {
        const sections = mem.sections || sectionsFromText(mem.text); // 旧存档可能只有全文
        for (const b of parsePeople(String(sections.people || ''))) {
            if (!b.names.some(n => text.includes(n))) continue;
            const t = lookLineOf(b);
            if (t) people.push(`- ${b.names[0]}:${t}`);
        }
        for (const a of activeAnchors(data)) {
            if (a.k !== ITEM_KIND || !a.d) continue;
            if (keysOf(a).some(k => text.includes(k))) items.push(`- ${a.t}:${a.d}`);
        }
    }
    const room = FIXED_INFO_MAX;
    const pp = people.slice(0, room), ii = items.slice(0, room - pp.length);
    if (!pp.length && !ii.length) return '';
    const parts = ['【已记下的固定信息】'];
    if (pp.length) parts.push('人物特征:', ...pp);
    if (ii.length) parts.push('物品外观:', ...ii);
    return parts.join('\n');
}

/** 写札记前拼在用户消息最前面的参照块(事实 / 上一段记录结束时 / 已记下的固定信息);没有就是空串。 */
export function contextBlocks(ctx, data, batchText, firstIdx) {
    const blocks = [factsPromptBlock(data), prevStateBlock(ctx, data, firstIdx), fixedInfoBlock(data, batchText)].filter(Boolean);
    return blocks.length ? blocks.join('\n\n') + '\n\n' : '';
}

// ── 提醒 ──

const nrm = (s) => String(s || '').replace(/\s+/g, '');
/** 模型没标出处(src)时的兜底——记录语言和事实的语言不同时,was 常被模型转述,文字比对不上,所以优先用 src。与事实矛盾算 fact:was 的文字能在某条事实里找到,或 about 命中某条事实;分不清就算 attr。 */
export function conflictKind(facts, about, was) {
    const w = nrm(was), a = nrm(about);
    // about 只在模型没给 was 时才拿来判断:事实里只是提到过这个名字,不代表这次矛盾的就是那条事实
    return facts.some(f => { const n = nrm(f); return w.length >= 2 ? n.includes(w) : (a.length >= 2 && n.includes(a)); }) ? 'fact' : 'attr';
}

function makeAlertId() { return 'al' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3); }

/**
 * 一批札记产生的提醒(不写入,调用方并进 data.alerts)。
 *   rounds = 这一批的轮([{ idxs, fi, ti }]);items = 规范化后的札记条目(a、b = 轮号起止,date,dateSaid);
 *   caps[k] = items[k] 对应的札记对象(重写时都是同一则);conflicts = normalizeConflicts 的结果。
 * 楼号:date 提醒用该条的终点楼;attr / fact 用 round 那一轮里角色回复那一楼,round 不合法时用最后一则札记的终点楼。
 */
export function makeAlerts(ctx, data, { rounds, items, caps, conflicts }) {
    const out = [];
    const ts = Date.now();
    const at = (idx) => ({ floor: idx + 1, floorId: assignFloorId(ctx, idx) });
    items.forEach((it, k) => {
        if (!it.dateSaid || it.dateSaid === it.date) return;
        out.push({ id: makeAlertId(), kind: 'date', capId: caps[k].id, ...at(rounds[it.b - 1].ti), about: '', was: it.date || '', now: it.dateSaid, ts });
    });
    const facts = factsOf(data);
    for (const c of conflicts) {
        let idx, cap;
        const k = c.round === null ? -1 : items.findIndex(it => it.a <= c.round && c.round <= it.b);
        if (k >= 0) {
            const r = rounds[c.round - 1];
            idx = r.ti;
            for (let j = r.idxs.length - 1; j >= 0; j--) if (!ctx.chat[r.idxs[j]]?.is_user) { idx = r.idxs[j]; break; }
            cap = caps[k];
        } else {
            const last = items.length - 1;
            idx = rounds[items[last].b - 1].ti;
            cap = caps[last];
        }
        out.push({ id: makeAlertId(), kind: c.src === 'fact' ? 'fact' : c.src === 'record' ? 'attr' : conflictKind(facts, c.about, c.was), capId: cap.id, ...at(idx), about: c.about, was: c.was, now: c.now, ts });
    }
    return out;
}

/** 并进 data.alerts,只留最新的 ALERT_MAX 条。 */
export function pushAlerts(data, list) {
    if (!list.length) return;
    const all = alertsOf(data).concat(list);
    data.alerts = all.length > ALERT_MAX ? all.slice(all.length - ALERT_MAX) : all;
}

/** 清掉某则札记名下的提醒(重写前调用)。 */
export function dropAlertsOf(data, capId) {
    if (!Array.isArray(data?.alerts)) return;
    data.alerts = data.alerts.filter(a => a.capId !== capId);
}

/** 显示用楼号(1 起);楼被删了返回 0。 */
export function alertFloorNo(ctx, a) {
    const i = a.floorId ? idIndex(ctx, a.floorId) : -1;
    return i >= 0 ? i + 1 : 0;
}

/** 「不用管」/ 钉住之后:清掉这一条。 */
export function dismissAlert(ctx, id) {
    const data = peekData(ctx);
    if (!data || !Array.isArray(data.alerts)) return false;
    const k = data.alerts.findIndex(a => a.id === id);
    if (k < 0) return false;
    data.alerts.splice(k, 1);
    scheduleSave(ctx);
    emitChange();
    return true;
}

/** 「改用这一楼的日期」:把这则札记的 date 改成提醒里的 now,清掉提醒。已经写在它后面的札记不动。 */
export function adoptAlertDate(ctx, id) {
    const data = peekData(ctx);
    const a = alertsOf(data).find(x => x.id === id && x.kind === 'date');
    if (!a) return false;
    const cap = data.capsules.find(c => c.id === a.capId);
    if (cap) cap.date = a.now;
    data.alerts = data.alerts.filter(x => x.id !== id);
    scheduleSave(ctx);
    refreshInject(ctx);
    emitChange();
    return true;
}

// ── 按事实核对已有的记录 ──
// 起因:正文把某个人的固定外貌写错过一次,错的说法进了人物块的「特征」行(或札记的 looks、物品的 d)。
// 用户后来把对的钉成事实,可记错的那条没人改,写札记时副模型又拿正文去对它,同一条提醒反复报。
// 所以保存事实后(或用户点「核对记录」)让副模型看一眼:已记下的固定信息里有没有和事实直接矛盾的,有就改过来。
// 只改三类「固定不变的东西」:人物块的「特征」行、未折叠札记的 looks、物品的 d(生效锚点里的 + 未折叠札记里的)。
// 已折叠札记的 looks 不动(它们已经并进人物块;以后要靠它们找回是哪几楼写错的)。札记正文、前情、时间线都不碰,更不碰聊天正文。

export const FIX_MAX = 50;          // data.fixes 只留最新这么多条
export const FIX_LOOK_MAX = 60;     // looks 的 t
export const FIX_ITEM_MAX = POINT_ORIGIN_MAX; // 物品的 d(和写札记时的上限一致)
export const FIX_FACT_MAX = 200;    // 记进 fixes 的事实文字
export const CHECK_ITEMS_MAX = 100; // 物品超过这么多条时,只给名字或关键词出现在事实文字里的

/** 读:没有这个字段、或不是数组,都当空。 */
export const fixesOf = (data) => (Array.isArray(data?.fixes) ? data.fixes.filter(x => x && typeof x === 'object') : []);

const FEATURE_RE = /^(\s*特征\s*[:：]\s*)(.*?)\s*$/;

/**
 * 核对对象(每条 { id, kind, who, was, names, ... }):
 *   look     = 人物块的「特征」行(line = 它在人物一节里是第几行);只认「### 名字」格式的人物块,旧的单行格式里没有特征行;
 *   cap-look = 未折叠札记的 looks(cap、look 是对象本身,落库时直接改 look.t);
 *   item     = 物品的 d(cap、p 是对象本身,落库时直接改 p.d):生效锚点里的落到它来源的那个点上,加上未折叠札记里的物品必留点。
 * 编号是程序临时编的:P1、P2…(特征行)、L1…(looks)、I1…(物品),只在这一次请求里有效。
 * factText = 这次要核对的事实拼起来的文字,只在物品太多时用来筛。
 */
export function checkTargets(data, factText = '') {
    const out = [];
    if (!data) return out;
    const mem = data.memory;
    const people = mem ? String((mem.sections || sectionsFromText(mem.text)).people || '') : ''; // 旧存档可能只有全文
    const blocks = parsePeople(people);
    const aliasesOf = (who) => blocks.find(b => b.names.includes(who))?.names || [who];
    if (blocks.some(b => Number.isInteger(b.at))) {
        const lines = people.split('\n');
        let n = 0;
        for (const b of blocks) {
            if (!Number.isInteger(b.at)) continue;
            for (let i = b.at + 1; i < lines.length && !/^###\s+/.test(lines[i]); i++) {
                const m = lines[i].replace(/\r$/, '').match(FEATURE_RE);
                if (!m || !m[2]) continue;
                out.push({ id: `P${++n}`, kind: 'look', who: b.names[0], names: b.names, was: m[2], line: i });
                break; // 每人只认第一条有内容的特征行(和 fixedInfoBlock 一致)
            }
        }
    }
    let nl = 0;
    for (const cap of data.capsules || []) {
        if (cap.folded || !Array.isArray(cap.looks)) continue;
        for (const look of cap.looks) {
            if (look?.who && look.t) out.push({ id: `L${++nl}`, kind: 'cap-look', who: look.who, names: aliasesOf(look.who), was: look.t, cap, look });
        }
    }
    const items = [];
    const itemOf = (cap, p) => ({ kind: 'item', who: keysOf(p)[0] || p.t, names: [...keysOf(p), p.t], was: p.d, cap, p });
    for (const a of activeAnchors(data)) if (a.k === ITEM_KIND && a.d && a.p) items.push(itemOf(a.cap, a.p));
    for (const cap of data.capsules || []) {
        if (cap.folded || !Array.isArray(cap.points)) continue;
        for (const p of cap.points) if (p?.k === ITEM_KIND && p.d) items.push(itemOf(cap, p));
    }
    const picked = items.length > CHECK_ITEMS_MAX ? items.filter(it => it.names.some(n => n && factText.includes(n))) : items;
    picked.slice(0, CHECK_ITEMS_MAX).forEach((it, i) => out.push({ id: `I${i + 1}`, ...it }));
    return out;
}

/** 给副模型看的行:`[编号] 名字:说法`;物品的名字用短条 t(和「已记下的固定信息」里的写法一样)。 */
const targetLine = (t) => `[${t.id}] ${t.kind === 'item' ? t.p.t : t.who}:${t.was}`;

const fixLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** 这条对象现在是不是还和发请求时一样(等待期间用户可能删了札记、手动改了字)。特征行由调用方看 data.memory 有没有被换掉。 */
function targetIntact(data, t) {
    if (t.kind === 'look') return true;
    if (!data.capsules.includes(t.cap)) return false;
    if (t.kind === 'cap-look') return !t.cap.folded && Array.isArray(t.cap.looks) && t.cap.looks.includes(t.look) && t.look.t === t.was;
    return Array.isArray(t.cap.points) && t.cap.points.includes(t.p) && t.p.d === t.was;
}

/**
 * 按事实核对已有的记录(不带互斥,外面由 recorder.js 的 checkFactsExclusive 包一层,和记录、折叠、整理锚点排队用同一把锁)。
 * lines = 要核对的事实行;不给就是全部事实。没有事实或没有核对对象:不发请求,返回 { fixed: 0, none: true }。
 * 过期:聊天换了、长期记忆在等待期间被换掉、这几行事实已经不在了 → 整次放弃,返回 { skipped: 'stale' };
 *      只是个别对象变了(札记被删、被手动改过)→ 只丢掉那几条,其余照改。
 * 请求失败往外抛,由调用方提示;事实早已存好,这里什么都不回滚。成功返回 { fixed: 改了几处 }。
 */
export async function checkFactsAgainstRecords(ctx, lines = null) {
    const data = peekData(ctx);
    const all = factsOf(data);
    const facts = lines ? normalizeFacts(lines).filter(x => all.includes(x)) : all;
    if (!facts.length) return { fixed: 0, none: true };
    const factText = facts.join('\n');
    const targets = checkTargets(data, factText);
    if (!targets.length) return { fixed: 0, none: true };
    const settings = getSettings(ctx);
    const meta = ctx.chatMetadata;
    const mem = data.memory;
    const user = `【要核对的事实(用户确认)】\n${facts.map(x => `- ${x}`).join('\n')}\n\n【已记下的固定信息】\n${targets.map(targetLine).join('\n')}`;
    const out = await generateJson(ctx, PROMPT_FACT_CHECK, user, { ...llmOptsFrom(ctx, settings), alias: 'factcheck' });
    if (liveMeta(ctx) !== meta || peekData(ctx) !== data || data.memory !== mem) return { skipped: 'stale' };
    const now = factsOf(data);
    if (!facts.every(x => now.includes(x))) return { skipped: 'stale' }; // 等待期间这几行事实被改掉或删掉了:照旧的事实改记录就不对了

    // 校验每条 fix:编号存在、同一个编号只认第一条、to 非空、和原文不同、不超过原字段的上限、对象还是发请求时的样子
    const byId = new Map(targets.map(t => [t.id, t]));
    const todo = [];
    for (const it of Array.isArray(out?.fixes) ? out.fixes : []) {
        const t = byId.get(String(it?.id ?? '').trim().replace(/^\[|\]$/g, ''));
        if (!t) continue;
        let to = fixLine(it.to);
        // 模型把「名字:」也抄了回来:去掉,只留说法
        for (const n of [t.kind === 'item' ? t.p.t : '', ...t.names]) {
            if (n && (to.startsWith(`${n}:`) || to.startsWith(`${n}：`))) { to = to.slice(n.length + 1).trim(); break; }
        }
        if (!to || to === t.was) continue;
        if (t.kind === 'cap-look' && to.length > FIX_LOOK_MAX) continue;
        if (t.kind === 'item' && to.length > FIX_ITEM_MAX) continue;
        if (!targetIntact(data, t)) continue;
        byId.delete(t.id);
        todo.push({ t, to });
    }
    if (!todo.length) return { fixed: 0 };

    // ── 同步提交 ──
    const ts = Date.now();
    // 模型只回编号和改后的文字,对不回是哪一行事实:只核对一行时就是那一行,多行时记这次核对的全部行
    const fact = (facts.length === 1 ? facts[0] : facts.join(';')).slice(0, FIX_FACT_MAX);
    const lookFixes = todo.filter(x => x.t.kind === 'look');
    if (lookFixes.length) {
        // 只换那个人的「特征」这一行(行首的「特征:」原样留着),人物一节其余的字一个不动;
        // memory 换成新对象(和整理锚点一样:别处正等着的请求能看出长期记忆被改过),全文由 rebuildText 重算;不往版本链里压版本
        const sections = mem.sections || sectionsFromText(mem.text);
        const pl = String(sections.people || '').split('\n');
        for (const { t, to } of lookFixes) {
            const cr = pl[t.line].endsWith('\r') ? '\r' : '';
            pl[t.line] = pl[t.line].replace(/\r$/, '').replace(FEATURE_RE, (m, head) => head + to) + cr;
        }
        data.memory = { ...mem, sections: { ...sections, people: pl.join('\n') } };
    }
    for (const { t, to } of todo) {
        if (t.kind === 'cap-look') t.look.t = to;
        else if (t.kind === 'item') t.p.d = to;
    }
    if (data.memory?.sections) rebuildText(data); // 物品的 d 也写在全文的锚点行里
    const log = fixesOf(data).concat(todo.map(({ t, to }) => ({ ts, fact, kind: t.kind, who: t.who, ...(t.kind === 'look' ? {} : { capId: t.cap.id }), was: t.was, to })));
    data.fixes = log.length > FIX_MAX ? log.slice(log.length - FIX_MAX) : log;
    // 对应的还没处理的提醒一并清掉:同一个人或物,并且提醒里「记下的说法」出自改前的那段文字
    // (提醒的 was 常是副模型从整行特征里截出来的一小段,所以认包含,不要求全等;两个字以下的不认)。比对不上的不清,不猜
    if (Array.isArray(data.alerts) && data.alerts.length) {
        const from = (w, old) => w.length >= 2 && (old.includes(w) || w.includes(old));
        const hit = (a) => a?.kind === 'attr' && todo.some(({ t }) => t.names.includes(String(a.about || '').trim()) && from(nrm(a.was), nrm(t.was)));
        const keep = data.alerts.filter(a => !hit(a));
        if (keep.length !== data.alerts.length) data.alerts = keep;
    }
    scheduleSave(ctx);
    refreshInject(ctx);
    emitChange();
    return { fixed: todo.length };
}

/**
 * 保存事实后自动核对新增的行。改了东西才提示一句;没改、没对象不出声。
 * 插件关着时不跑(关着就不该自己发请求);有别的任务在跑时这次不核对,提示里说明可以手动再点。
 */
function autoCheckFacts(ctx, added) {
    if (!getSettings(ctx).enabled) return;
    if (!checkTargets(peekData(ctx), added.join('\n')).length) return; // 没有核对对象:不发请求,也不占互斥
    checkFactsExclusive(ctx, added).then((r) => {
        if (r?.skipped === 'busy') pushNotice('事实已保存。有任务正在进行,这次没有按新的事实核对已有的记录;等它结束后可以在长期记忆页点「核对记录」');
        else if (r?.fixed) pushNotice(`已按事实改正 ${r.fixed} 处记录`);
    }).catch((err) => {
        console.warn('[Mnemosyne] 按事实核对记录失败', err);
        pushNotice(`事实已保存,但核对已有的记录时请求失败:${errText(err)}。可以在长期记忆页点「核对记录」重试`);
    });
}
