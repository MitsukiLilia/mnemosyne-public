// 用户手写的「不会变的事实」、写札记时给副模型的参照材料、不一致提醒。
// 事实存在聊天数据顶层(data.facts),不属于 data.memory:折叠、撤销、整理锚点、删楼回退、版本链都不碰它;
// 提醒存在 data.alerts。两个字段都是「没有就当空」,不迁移旧数据。

import { assignFloorId, ensureData, idIndex, peekData, resolveCapsule, scheduleSave } from './state.js';
import { FACTS_PROMPT_LABEL } from './prompts.js';
import {
    ALERT_MAX, ITEM_KIND, activeAnchors, alertsOf, factsOf, keysOf, normalizeFacts, pruneAlerts, sectionsFromText,
} from './memory.js';
import { parsePeople } from './people.js';
import { emitChange } from './bus.js';
import { refreshInject } from './inject.js';

export { alertsOf, factsOf, pruneAlerts };

/** 写入事实(面板「保存」走这里):规整 → 存 → 重算注入。聊天还没有记忆数据时也能写。返回规整后的数组。 */
export function setFacts(ctx, lines) {
    const data = ensureData(ctx);
    const list = normalizeFacts(lines);
    if (list.length) data.facts = list; else delete data.facts;
    scheduleSave(ctx);
    refreshInject(ctx);
    emitChange();
    return list;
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
