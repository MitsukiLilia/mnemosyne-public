// 线(约定、伏笔、心愿)的用户操作:点亮、确认「连上」/「还没收」、手动标为已收、恢复、临近约定的「停自动」。
// 数据怎么存见 memory.js「线的派生视图」一节;派生视图(openThreads / closedThreads)和注入用的楼号、摘录也从这里转出,面板只认这一个入口。
// 模型只报「疑似收了」(threadAsk),撤下一律要用户点头:判断错了这条线不会悄悄消失。
// 每个动作改完数据后照现有做法:scheduleSave → refreshInject → emitChange。

import { ensureData, peekData, scheduleSave } from './state.js';
import { THREAD_KINDS, isThreadKind } from './prompts.js';
import {
    DUP_RE, THREAD_LIT_MAX, THREAD_MARKS_MAX, THREAD_SOON_DAYS, closedThreads, litIds, openThreads, pruneThreadLit, rebuildText, soonOffIds,
} from './memory.js';
import { refreshInject, splitIdleThreads, threadActivity, threadExcerpts, threadFloor, threadRanked } from './inject.js';
import { emitChange } from './bus.js';

export { THREAD_KINDS, isThreadKind, THREAD_LIT_MAX, THREAD_MARKS_MAX, THREAD_SOON_DAYS, openThreads, closedThreads, litIds, soonOffIds, splitIdleThreads, threadRanked, threadActivity, threadExcerpts, threadFloor };

/** 手动标为已收时写进结果的文字。 */
export const MANUAL_CLOSE_RESULT = '手动标为已收';

function commit(ctx, data, { text = false } = {}) {
    if (text) rebuildText(data);
    scheduleSave(ctx);
    refreshInject(ctx);
    emitChange();
}

const findOpen = (data, id) => openThreads(data).find(t => t.id === id) || null;

/**
 * 点亮 / 熄灭一条没收的线(on 不给就切换)。点亮存在 data.threadLit,不随楼层熄灭,撤销折叠也不动它。
 * 返回 true = 成功;'limit' = 已经点亮了 THREAD_LIT_MAX 条(面板提示「最多同时点亮 3 条」);false = 这条线不存在或已收。
 */
export function setThreadLit(ctx, id, on) {
    const data = peekData(ctx);
    if (!data) return false;
    pruneThreadLit(data); // 已收、已删的先清掉,别占名额
    const cur = litIds(data);
    const isOn = cur.includes(id);
    const want = on === undefined ? !isOn : !!on;
    if (want === isOn) return !!findOpen(data, id) || !want;
    if (want) {
        if (!findOpen(data, id)) return false;
        if (cur.length >= THREAD_LIT_MAX) return 'limit';
        ensureData(ctx).threadLit = [...cur, id];
    } else {
        const next = cur.filter(x => x !== id);
        if (next.length) data.threadLit = next; else delete data.threadLit;
    }
    commit(ctx, data);
    return true;
}

/**
 * 临近的约定「停自动」/ 恢复(on 不给就切换;on = true 表示停)。存在 data.threadSoonOff,和点亮一样不在 memory 里、撤销折叠不动它。
 * 停了的约定不自动进注入,行尾也不写天数(日子算错、剧情里改了期时的退路),照普通的线处理。
 * 返回 true = 成功;false = 这条不是没收的约定。
 */
export function setThreadSoonOff(ctx, id, on) {
    const data = peekData(ctx);
    if (!data) return false;
    pruneThreadLit(data); // 已收、已删的先清掉(两份列表同一套清理)
    const t = findOpen(data, id);
    const cur = soonOffIds(data);
    const isOn = cur.includes(id);
    const want = on === undefined ? !isOn : !!on;
    if (!t || t.k !== '约定') return false;
    if (want === isOn) return true;
    if (want) ensureData(ctx).threadSoonOff = [...cur, id];
    else {
        const next = cur.filter(x => x !== id);
        if (next.length) data.threadSoonOff = next; else delete data.threadSoonOff;
    }
    commit(ctx, data);
    return true;
}

/**
 * 「连上」:确认模型说的「第 N 楼收了」。线撤下(进 retired,结果 = 待确认里的那句),记下收在哪一楼(threadEnd),
 * 待确认清掉,点亮一并熄灭。没有待确认返回 false。
 */
export function confirmThread(ctx, id) {
    const data = peekData(ctx);
    const mem = data?.memory;
    const ask = mem?.threadAsk?.[id];
    if (!ask || !findOpen(data, id)) return false;
    const t = String(ask.t || '').trim() || '已收';
    mem.retired = { ...(mem.retired || {}), [id]: t };
    mem.threadEnd = { ...(mem.threadEnd || {}), [id]: { at: Number(ask.at) || null, t, ts: Date.now() } };
    const nextAsk = { ...mem.threadAsk };
    delete nextAsk[id];
    mem.threadAsk = nextAsk;
    pruneThreadLit(data);
    commit(ctx, data, { text: true });
    return true;
}

/** 「还没收」:待确认清掉,记下被否掉的那一楼;以后模型再说「收」,楼号更靠后才再问。没有待确认返回 false。 */
export function denyThread(ctx, id) {
    const data = peekData(ctx);
    const mem = data?.memory;
    const ask = mem?.threadAsk?.[id];
    if (!ask) return false;
    const nextAsk = { ...mem.threadAsk };
    delete nextAsk[id];
    mem.threadAsk = nextAsk;
    const prev = Number(mem.threadNo?.[id]) || 0;
    mem.threadNo = { ...(mem.threadNo || {}), [id]: Math.max(prev, Number(ask.at) || 0) };
    commit(ctx, data);
    return true;
}

/**
 * 不等模型,用户自己把一条没收的线标成收好:结果「手动标为已收」,没有楼号(threadEnd.at = null,只记时间供排序)。
 * 待确认清掉,点亮熄灭。还没有长期记忆(没折叠过)时撤下记录无处存放,返回 false。
 */
export function closeThread(ctx, id) {
    const data = peekData(ctx);
    const mem = data?.memory;
    if (!mem || !findOpen(data, id)) return false;
    mem.retired = { ...(mem.retired || {}), [id]: MANUAL_CLOSE_RESULT };
    mem.threadEnd = { ...(mem.threadEnd || {}), [id]: { at: null, t: MANUAL_CLOSE_RESULT, ts: Date.now() } };
    if (mem.threadAsk?.[id]) { const nextAsk = { ...mem.threadAsk }; delete nextAsk[id]; mem.threadAsk = nextAsk; }
    pruneThreadLit(data);
    commit(ctx, data, { text: true });
    return true;
}

/** 用户说「这条不是伏笔」时写进结果的文字(长期生效的安排、被误记成线的东西)。 */
export const NOT_THREAD_RESULT = '不算伏笔';
/** 被合并掉的重复线、用户移出的线:不是收好的剧情,注入不写,伏笔页单独收在一组里。 */
export const isSetAside = (result) => { const r = String(result || ''); return r === NOT_THREAD_RESULT || DUP_RE.test(r); };

/**
 * 「不是伏笔」:把一条没收的线移出去(进 retired,结果「不算伏笔」),不记收在哪一楼;待确认清掉,点亮熄灭。
 * 和 closeThread 一样,还没有长期记忆时返回 false。恢复走 reopenThread。
 */
export function dropThread(ctx, id) {
    const data = peekData(ctx);
    const mem = data?.memory;
    if (!mem || !findOpen(data, id)) return false;
    mem.retired = { ...(mem.retired || {}), [id]: NOT_THREAD_RESULT };
    if (mem.threadAsk?.[id]) { const nextAsk = { ...mem.threadAsk }; delete nextAsk[id]; mem.threadAsk = nextAsk; }
    pruneThreadLit(data);
    commit(ctx, data, { text: true });
    return true;
}

/** 把收好的线恢复成没收:撤下记录和「收在哪一楼」一起清掉(提到的记号、被否掉的楼保留)。不是收好的线返回 false。 */
export function reopenThread(ctx, id) {
    const data = peekData(ctx);
    const mem = data?.memory;
    if (!mem?.retired || mem.retired[id] === undefined) return false;
    if (!closedThreads(data).some(t => t.id === id)) return false;
    const ret = { ...mem.retired };
    delete ret[id];
    mem.retired = ret;
    if (mem.threadEnd?.[id]) { const e = { ...mem.threadEnd }; delete e[id]; mem.threadEnd = e; }
    commit(ctx, data, { text: true });
    return true;
}

/** 有待确认的线条数(页签上的小圆点用)。 */
export function pendingAskCount(data) {
    return openThreads(data).filter(t => t.ask).length;
}
