// 注入:长期记忆分节 + 筛选后的锚点 + 召回的旧记录 + 未折叠札记,经 setExtensionPrompt 放进提示词(或由 {{mnemosyne}} 宏输出)。
// 拼装顺序:不会变的事实(用户手写,始终注入,不参与预算裁剪) / 前情 / 人物与关系 / 当前状态 / 时间线 / 未结事项 / 伏笔与约定 / 锚点 / 相关的旧记录 / 近期记录。
// 人物与关系只注入在场的和最近提到的;当前状态优先用比长期记忆更新的札记快照;每次构建顺带记一份统计(injectStats.last)。
// 伏笔与约定(线:约定、伏笔、心愿)单独一节,见 threadPart:没收的线只为已折叠札记里的写行,超过 THREAD_RESIDENT_MAX 条时久未提起的平时不写;
//   收好的线只在 key 出现于最近几层时写一行;点亮的、用户点名的、key 命中的线附原文摘录(每次最多 THREAD_EXCERPT_MAX 条)。线的行不被预算裁掉。
//   约定算得出约期时行尾带天数;离约期 0～THREAD_SOON_DAYS 天的(临近)和点亮的一样常驻,不论来源札记折没折叠(用户「停自动」的除外)。
// 锚点筛选(不含线):推测没了结就始终注入;其余类别(含物品的来历与现状)只在 key(任一别名)出现于最近几层正文时注入;key 为空的只在锚点总数不多时注入。
// 旧记录召回:最近几楼文本里出现了某个已折叠札记的关键词(本地索引,见 recall.js)就把它的原始记录带回;与锚点筛选共用同一份最近文本。
//   用户最新一楼点名的札记排在前面,并从它覆盖的原楼层里摘出含那些词的段落附在后面(每则最多 EXCERPT_CHARS 字)。
// 预算超了先丢线的原文摘录(优先级最低的先丢),再丢召回的旧记录(得分最低的先丢),再丢最旧的札记,再丢最旧的锚点;分节和线的行不裁。
// 每条消息事件都会重算一次,代价只与「最近 N 楼文本 + 锚点数 + 召回词数」有关。

import { peekData, maxContextSize, isStory, estimateTokens, resolveCapsule, idIndex, fingerprint } from './state.js';
import { getSettings, effectiveDepth, effectiveRecordLang } from './settings.js';
import {
    DATE_SAME_DAY, FACTS_HEADER, FACTS_TITLE, MEMORY_HEADER, PEOPLE_HEADER, POINT_KINDS, SECTION_KEYS, SECTION_TITLES, ANCHOR_TITLE, RECALL_TITLE, RECALL_HEADER, EXCERPT_LABEL,
    THREAD_ASK_LABEL, THREAD_HEADER, THREAD_LIT_LABEL, THREAD_TITLE, isThreadKind, localizeInjection, threadDueLabel,
} from './prompts.js';
import { PEOPLE_LIMIT, parsePeople, presentLine, selectPeople } from './people.js';
import { DUP_RE, activeAnchors, anchorLine, asText, closedThreadLine, closedThreads, factsOf, keysOf, openThreads, sectionsFromText, threadLine } from './memory.js';
import { selectRecall, excerptOf, buildRecallIndex } from './recall.js';
import { cleanMessageText } from './purify.js';

export const INJECT_KEY = 'mnemosyne_memory';
export const MACRO_NAME = 'mnemosyne';
/** applied:交给酒馆的次数(测试台用);last:上次构建的统计(只放内存,不存档)。 */
export const injectStats = { applied: 0, last: null };
export const PART_KEYS = ['facts', 'prelude', 'people', 'now', 'timeline', 'open', 'threads', 'anchors', 'recall', 'recent'];

// 锚点行文本与 token 估值按 point 对象缓存(每次收发消息都会重算注入,不重复估算)
const lineCache = new WeakMap();
function lineOf(a) {
    let hit = lineCache.get(a.p);
    const sig = `${a.t}\u0001${a.d || ''}\u0001${a.now?.t || ''}`; // 物品的来历、现状变了也要重算
    if (!hit || hit.sig !== sig || hit.k !== a.k) {
        const line = anchorLine(a) + (a.k === '推测' ? '（未证实）' : '');
        hit = { k: a.k, sig, line, tok: estimateTokens(line) + 1 };
        lineCache.set(a.p, hit);
    }
    return hit;
}

/** key 为空的锚点,总数不超过这个值才注入。 */
const KEYLESS_LIMIT = 30;
const ALWAYS_KINDS = new Set(['推测']); // 约定、伏笔(和心愿)是线,不在锚点节里,见 threadPart

// 分节注入文本按 memory 对象缓存(memory 只整体替换,不原地改分节);人物块的解析结果也挂在这里
const secCache = new WeakMap();
// 时间线只注入最近 tl 条:更早的事前情里已经讲过,全量注入会让时间线成为最长的一节。tl ≤ 0 = 全量。
function tailTimeline(v, tl) {
    if (!(tl > 0)) return { text: v, cut: 0 };
    const lines = v.split('\n').filter(l => l.trim());
    if (lines.length <= tl) return { text: v, cut: 0 };
    return { text: lines.slice(-tl).join('\n'), cut: lines.length - tl };
}

function sectionBlock(mem, tl = 0) {
    const sections = mem.sections || sectionsFromText(mem.text);
    const hit = secCache.get(mem);
    if (hit && hit.sections === sections && hit.peopleSrc === sections.people && hit.tl === tl) return hit;
    const texts = {}, toks = {};
    SECTION_KEYS.forEach((k, i) => {
        let v = asText(sections[k]);
        let title = SECTION_TITLES[i];
        if (k === 'timeline' && v) {
            const t = tailTimeline(v, tl);
            if (t.cut) { v = t.text; title += `(最近 ${tl} 条,更早的见前情)`; }
        }
        texts[k] = v ? `## ${title}\n${v}` : '';
        toks[k] = v ? estimateTokens(texts[k]) : 0;
    });
    const out = { sections, peopleSrc: sections.people, tl, texts, toks, blocks: parsePeople(asText(sections.people)) };
    secCache.set(mem, out);
    return out;
}

/** 最近 n 层正文楼的原文(每层一段,只取一次);锚点筛选拼成一个字符串用,召回按段缓存命中。 */
function recentParts(ctx, n) {
    const chat = ctx.chat || [];
    let left = Math.max(0, Math.floor(n));
    const parts = [];
    for (let i = chat.length - 1; i >= 0 && left > 0; i--) {
        const m = chat[i];
        if (!isStory(ctx, m)) continue;
        parts.push(typeof m.mes === 'string' ? m.mes : '');
        left--;
    }
    return parts;
}
/** 最近 n 层剧情楼里,用户最新的那一楼的文本;没有则空串。 */
function latestUserText(ctx, n) {
    const chat = ctx.chat || [];
    let left = Math.max(0, Math.floor(n));
    for (let i = chat.length - 1; i >= 0 && left > 0; i--) {
        const m = chat[i];
        if (!isStory(ctx, m)) continue;
        if (m.is_user) return typeof m.mes === 'string' ? m.mes : '';
        left--;
    }
    return '';
}
const recentText = (ctx, n) => recentParts(ctx, n).join('\n');

/**
 * 锚点筛选:返回要注入的锚点(保持来源顺序)。
 * rejected 给了数组就把被筛掉的记进去:{ id, why: 'recent' | 'keyless' };getRecent 可复用外面算好的最近文本。
 */
export function selectAnchors(ctx, data, settings, rejected = null, getRecent = null) {
    const all = activeAnchors(data).filter(a => !isThreadKind(a.k));
    if (!all.length) return all;
    const keyless = all.length <= KEYLESS_LIMIT;
    let recent = null;
    const memo = new Map();
    const recentOf = getRecent || (() => recentText(ctx, Number(settings.anchorRecentFloors) || 8));
    return all.filter(a => {
        if (ALWAYS_KINDS.has(a.k)) return true;
        const keys = keysOf(a);
        if (!keys.length) { if (!keyless) rejected?.push({ id: a.id, why: 'keyless' }); return keyless; }
        let hit = false;
        for (const key of keys) { // 任意一个别名出现在最近文本里就算命中;memo 按单个别名缓存
            let h = memo.get(key);
            if (h === undefined) {
                if (recent === null) recent = recentOf();
                h = recent.includes(key);
                memo.set(key, h);
            }
            if (h) { hit = true; break; }
        }
        if (!hit) rejected?.push({ id: a.id, why: 'recent' });
        return hit;
    });
}

/** 比长期记忆更新的札记(未折叠)里,最新一个带现场快照的。长期记忆页判断「在场」也用它。 */
export function latestCapNow(data) {
    const caps = data.capsules;
    for (let i = caps.length - 1; i >= 0; i--) {
        if (caps[i].folded) return '';
        if (caps[i].now) return caps[i].now;
    }
    return '';
}

const EXCERPT_CHARS = 1000;
// 摘录按「札记范围指纹(或单楼指纹) + 点名的词 + 字数」缓存:每条消息事件都会重算注入,原楼层的提纯不必每次重做。
const EXCERPT_CACHE_MAX = 32;
const excerptMemo = new Map();
function memoExcerpt(key, make) {
    let out = excerptMemo.get(key);
    if (!out) {
        out = make();
        if (excerptMemo.size >= EXCERPT_CACHE_MAX) excerptMemo.clear();
        excerptMemo.set(key, out);
    }
    return out;
}
function floorTexts(ctx, fi, ti, settings) {
    const texts = [];
    for (let i = fi; i <= ti; i++) if (ctx.chat[i]) texts.push(cleanMessageText(ctx, ctx.chat[i], 1, settings.excludeTags));
    return texts;
}
function excerptsFor(ctx, data, settings, cap, fi, ti, words, budget = EXCERPT_CHARS, df = buildRecallIndex(data).df) {
    if (!words.length || fi < 0 || ti < fi) return [];
    return memoExcerpt(`${cap.id}|${cap.rangeHash}|${settings.excludeTags || ''}|${budget}|${words.join('\u0001')}`,
        () => excerptOf(floorTexts(ctx, fi, ti, settings), words, budget, df));
}

// ── 线(约定、伏笔、心愿) ──

/** 没收的线超过这么多条时,只有最近活动的这么多条常驻,其余算「久未提起」。点亮的、有待确认的不占名额。 */
export const THREAD_RESIDENT_MAX = 15;
/** 每次注入里附原文摘录的线最多几条。 */
export const THREAD_EXCERPT_MAX = 3;
/** 收好的线每次最多写几行。 */
export const THREAD_CLOSED_MAX = 3;
/** 每段原文摘录最多几个字。 */
export const THREAD_EXCERPT_CHARS = 300;

/**
 * 常驻 / 久未提起的划分(纯函数,注入和伏笔页共用,免得两边各写一套规则)。
 * rest = 参与排名的线(已折叠、没点亮、没有待确认的);不超过 THREAD_RESIDENT_MAX 条时全部常驻。
 * 超过时按 activityOf(最近活动)从新到旧排,同样活跃的来源靠后的在前;前 THREAD_RESIDENT_MAX 条常驻,其余算久未提起(按同样的顺序)。
 * key 出现在最近几层时久未提起的线会回到注入里,那是注入自己的事,这里不管。
 */
export function splitIdleThreads(rest, activityOf) {
    const list = Array.isArray(rest) ? rest : [];
    if (list.length <= THREAD_RESIDENT_MAX) return { resident: list.slice(), idle: [] };
    const ranked = list.map((t, i) => ({ t, i, act: Number(activityOf(t)) || 0 })).sort((a, b) => b.act - a.act || b.i - a.i);
    return { resident: ranked.slice(0, THREAD_RESIDENT_MAX).map(x => x.t), idle: ranked.slice(THREAD_RESIDENT_MAX).map(x => x.t) };
}

/** 线的来源楼号(1 起,面板显示「埋于 #N」也用它);来源楼已不存在返回 0。 */
export function threadFloor(ctx, th) {
    let i = th?.at ? idIndex(ctx, th.at) : -1;
    if (i < 0 && th?.cap) i = resolveCapsule(ctx, th.cap).ti;
    return i >= 0 ? i + 1 : 0;
}
/** 最近活动:来源楼和最新一个「提到」记号的楼,取大的。 */
export function threadActivity(ctx, th) {
    let n = threadFloor(ctx, th);
    for (const m of th?.marks || []) if (Number(m?.at) > n) n = Number(m.at);
    return n;
}

/**
 * 线的原文摘录(现摘,不另存):which = 'src' 回到来源札记覆盖的楼层,'end' 回到收的那一楼(th.end.at)。
 * 优先摘含原话 q 的那一段,摘不到再用 key;每段最多 THREAD_EXCERPT_CHARS 字。楼层不存在、没有可用的词返回 []。
 */
export function threadExcerpts(ctx, th, which = 'src', settings = getSettings(ctx)) {
    if (!th) return [];
    const tries = [th.q ? [th.q] : [], keysOf(th)].filter(w => w.length);
    if (!tries.length) return [];
    let fi, ti, sig;
    if (which === 'end') {
        const at = Number(th.end?.at);
        if (!(at >= 1)) return [];
        fi = ti = at - 1;
        const m = ctx.chat?.[fi];
        if (!m || !isStory(ctx, m)) return [];
        sig = `f|${fi}|${fingerprint(m)}`;
    } else {
        if (!th.cap) return [];
        ({ fi, ti } = resolveCapsule(ctx, th.cap));
        if (fi < 0 || ti < fi) return [];
        sig = `c|${th.cap.id}|${th.cap.rangeHash}`;
    }
    for (const words of tries) {
        const out = memoExcerpt(`${sig}|${settings.excludeTags || ''}|${THREAD_EXCERPT_CHARS}|${words.join('\u0001')}`,
            () => excerptOf(floorTexts(ctx, fi, ti, settings), words, THREAD_EXCERPT_CHARS));
        if (out.length) return out;
    }
    return [];
}

/** 参与「常驻 / 久未提起」排名的线:已折叠的或带原话的,且没被点亮、也不是临近自动带上的(t.soon,见 openThreads)。注入和伏笔页共用。 */
export const threadRanked = (t) => (t.folded || !!t.q) && !t.lit && !t.soon;
/** 约定行尾的天数标签:停自动的、算不出的不写。 */
const dueTail = (t) => (t.soonOff ? '' : threadDueLabel(t.left));

/**
 * 「伏笔与约定」一节的素材。返回 null(没有可写的)或
 * { rows: [{ line, tok, ex }], blocks: [{ id, lines, tok }], headTok, stat }:rows 是不被裁的行,
 * ex = 这一行后面附的摘录块下标(blocks 按优先级从高到低排,预算紧时从后往前丢)。
 * hit(th) = key 任一别名出现在最近几层;userText() = 用户最新一楼的文本。
 */
function threadPart(ctx, data, settings, hit, userText) {
    const open = openThreads(data);
    const closed = closedThreads(data);
    if (!open.length && !closed.length) return null;
    // 没收的线:只为已折叠札记里的写行(未折叠的整段在「近期记录」里);点亮的、有待确认的永远常驻。
    // 两个例外,来源札记还没折叠也写行:点亮的(「打算近期回收」这句话得让模型看到);带原话 q 的(近期记录只有概括,没有原话,
    //   原楼层滑出上下文之后、札记折叠之前这段时间,模型手里会没有原话)。
    // 第三个例外:临近的约定(t.soon)自动带上,不论折没折叠、有没有原话,也不占点亮的名额。过了约期的不再自动带,照常排名。
    const folded = open.filter(t => t.lit || t.soon || threadRanked(t));
    // 只有用户点亮的和临近的约定永远常驻;模型报了「疑似已收」的不享受这个待遇(用户久不确认时会越攒越多),照常按最近活动排
    const pinned = (t) => t.lit || t.soon;
    const rest = folded.filter(threadRanked);
    const split = splitIdleThreads(rest, (t) => threadActivity(ctx, t));
    const shownSet = new Set(split.resident);
    let idle = 0;
    for (const t of split.idle) { if (hit(t)) shownSet.add(t); else idle++; } // 久未提起的:key 出现在最近几层才回来
    const shown = folded.filter(t => pinned(t) || shownSet.has(t));
    // 收好的线:key 出现在最近几层才写,最多 THREAD_CLOSED_MAX 条(closedThreads 已按收的先后从新到旧)
    // 因「重复」并掉的线、用户移出的线(「不算伏笔」,见 threads.js 的 isSetAside)不算收好的剧情,不写
    const closedIn = closed.filter(t => !DUP_RE.test(String(t.result || '')) && t.result !== '不算伏笔' && hit(t)).slice(0, THREAD_CLOSED_MAX);
    if (!shown.length && !closedIn.length) return null;

    // 摘录:点亮的 > 用户点名的收好的线 > key 命中的没收的线(按最近活动),合计最多 THREAD_EXCERPT_MAX 条
    const ut = String(userText() || '');
    const named = (t) => !!ut && keysOf(t).some(k => ut.includes(k));
    const want = [];
    for (const t of shown) if (t.lit) want.push({ t, closed: false });
    for (const t of closedIn) if (named(t)) want.push({ t, closed: true });
    // 没点亮的线只有带原话 q 时才自动附原文:没有 q 只能按关键词摘,摘到的常常不是埋线的那一段(旧数据都没有 q)
    shown.filter(t => !t.lit && t.q && hit(t)).map((t, i) => ({ t, i, act: threadActivity(ctx, t) }))
        .sort((a, b) => b.act - a.act || b.i - a.i).forEach(x => want.push({ t: x.t, closed: false }));
    const blocks = [], blockOf = new Map();
    for (const w of want) {
        if (blocks.length >= THREAD_EXCERPT_MAX) break;
        const segs = threadExcerpts(ctx, w.t, 'src', settings);
        if (w.closed) segs.push(...threadExcerpts(ctx, w.t, 'end', settings));
        if (!segs.length) continue; // 来源楼层已不存在:不附
        const lines = segs.map(x => EXCERPT_LABEL + x);
        blockOf.set(w.t, blocks.length);
        blocks.push({ id: w.t.id, lines, tok: lines.reduce((a, l) => a + estimateTokens(l) + 1, 0) });
    }

    const rows = [];
    for (const k of POINT_KINDS) {
        if (!isThreadKind(k)) continue;
        for (const t of shown) {
            if (t.k !== k) continue;
            const tail = (t.ask ? THREAD_ASK_LABEL(t.ask.at, t.ask.t || '') : '') + (t.lit ? THREAD_LIT_LABEL : '') + dueTail(t);
            const line = threadLine(t) + tail;
            // lineEx:原文摘录真的附上了(没被预算丢掉)时用的写法,行里不再重复那句原话
            rows.push({ line, lineEx: t.q && blockOf.has(t) ? threadLine({ ...t, q: '' }) + tail : '', tok: estimateTokens(line) + 1, ex: blockOf.has(t) ? blockOf.get(t) : -1 });
        }
    }
    for (const t of closedIn) {
        const line = closedThreadLine(t, t.end?.at, t.result);
        rows.push({ line, tok: estimateTokens(line) + 1, ex: blockOf.has(t) ? blockOf.get(t) : -1 });
    }
    return {
        rows, blocks, headTok: estimateTokens(`## ${THREAD_TITLE}\n${THREAD_HEADER}`) + 1,
        stat: { open: shown.map(t => t.id), closed: closedIn.map(t => t.id), idle },
    };
}

/** 召回的旧记录 → 注入行与统计;楼层范围解析不到就只写标题。用户点名的札记后面附原文摘录。 */
function recallLines(ctx, data, settings, picks) {
    return picks.map((r) => {
        const { fi, ti } = resolveCapsule(ctx, r.cap);
        const range = fi >= 0 && ti >= fi ? (fi === ti ? `#${fi + 1}` : `#${fi + 1}–${ti + 1}`) : '';
        const ex = excerptsFor(ctx, data, settings, r.cap, fi, ti, r.focus || []);
        const line = [`· ${range ? range + ' ' : ''}${r.cap.date ? `〔${r.cap.date}〕` : ''}${r.cap.title ? r.cap.title + ':' : ''}${r.cap.text}`, ...ex.map(t => EXCERPT_LABEL + t)].join('\n');
        return { id: r.cap.id, range, hits: r.hits, excerpt: ex.reduce((a, t) => a + t.length, 0), line, tok: estimateTokens(line) + 1 };
    });
}

/** 「不会变的事实」注入块(标题 + 说明 + 逐条);没有事实返回空串。面板估 token 也用它。 */
export const factsBlockText = (facts) => (facts.length ? `## ${FACTS_TITLE}\n${FACTS_HEADER}\n${facts.map(f => `- ${f}`).join('\n')}` : '');

/** 近期记录行首的日期标记:有日期才有;与最新一则带日期的札记同一天(date 字符串完全相同)的旧札记多写「与当前同一天」。 */
const dateMark = (date, same) => (date ? `〔${date}${same ? `·${DATE_SAME_DAY}` : ''}〕` : '');

export function buildInjection(ctx, settings) {
    const data = peekData(ctx);
    if (!data) { injectStats.last = null; return ''; } // 这个聊天没有记忆:别让首页留着上一个聊天的数字
    const mem = data.memory;
    const facts = factsOf(data);
    const factsText = factsBlockText(facts);
    const factsTok = factsText ? estimateTokens(factsText) : 0;
    const sec = mem ? sectionBlock(mem, Math.floor(Number(settings.timelineInjectLines) || 0)) : null;
    const capNow = latestCapNow(data);
    let caps = data.capsules.filter(c => !c.folded && c.text);
    const rejected = [];
    // 锚点筛选、人物筛选、旧记录召回共用同一份最近文本(只取一次)
    let partsMemo = null, recentMemo = null;
    const getParts = () => (partsMemo ??= recentParts(ctx, Number(settings.anchorRecentFloors) || 8));
    const getRecent = () => (recentMemo ??= getParts().join('\n'));
    let anchors = mem ? selectAnchors(ctx, data, settings, rejected, getRecent) : [];
    // 线:key 命中按单个别名缓存,和锚点筛选看同一份最近文本
    const keyMemo = new Map();
    const keyHit = (t) => keysOf(t).some(k => { let h = keyMemo.get(k); if (h === undefined) { h = getRecent().includes(k); keyMemo.set(k, h); } return h; });
    const th = threadPart(ctx, data, settings, keyHit, () => latestUserText(ctx, Number(settings.anchorRecentFloors) || 8));
    const thRowTok = th ? th.headTok + th.rows.reduce((a, r) => a + r.tok, 0) : 0;
    const thKept = th ? th.blocks.map(() => true) : [];

    // 人物动线:只注入在场的和最近提到过的
    const nowRaw = capNow || (sec ? asText(sec.sections.now) : '');
    let peopleText = '', peopleIn = [], peopleOut = 0;
    if (sec && asText(sec.sections.people)) {
        if (!sec.blocks.length) peopleText = sec.texts.people; // 解析不出人物块:整段原样
        else {
            const sel = selectPeople(sec.blocks, presentLine(nowRaw), getRecent(), PEOPLE_LIMIT);
            peopleOut = sel.outCount;
            peopleIn = sel.chosen.map(b => b.names[0]);
            if (sel.chosen.length) peopleText = `## 人物与关系\n${PEOPLE_HEADER}\n${sel.chosen.map(b => b.raw).join('\n')}`;
        }
    }
    const nowText = nowRaw ? `## 当前状态\n${nowRaw}` : '';
    const secParts = {
        prelude: sec?.texts.prelude || '', people: peopleText, now: nowText,
        timeline: sec?.texts.timeline || '', open: sec?.texts.open || '',
    };
    const secTok = {
        prelude: sec?.toks.prelude || 0, people: peopleText ? estimateTokens(peopleText) : 0,
        now: nowText ? estimateTokens(nowText) : 0, timeline: sec?.toks.timeline || 0, open: sec?.toks.open || 0,
    };
    const secSum = Object.values(secTok).reduce((a, b) => a + b, 0);
    let recall = Number(settings.recallMax) > 0 ? recallLines(ctx, data, settings, selectRecall(data, settings.recallMax, getParts, () => latestUserText(ctx, Number(settings.anchorRecentFloors) || 8))) : [];
    if (!secSum && !factsTok && !th && !anchors.length && !caps.length && !recall.length) { injectStats.last = null; return ''; }

    const budget = Math.floor(maxContextSize(ctx) * Math.max(0.01, Number(settings.injectBudgetRatio) || 0.25));
    const aTok = anchors.map(a => lineOf(a).tok);
    const recallHeadTok = estimateTokens(`## ${RECALL_TITLE}\n${RECALL_HEADER}`);
    let used = factsTok + secSum + thRowTok + (th ? th.blocks.reduce((a, b) => a + b.tok, 0) : 0)
        + caps.reduce((a, c) => a + (c.tokens || 0), 0) + aTok.reduce((a, b) => a + b, 0)
        + (recall.length ? recallHeadTok + recall.reduce((a, r) => a + r.tok, 0) : 0);
    for (let i = thKept.length - 1; i >= 0 && used > budget; i--) { thKept[i] = false; used -= th.blocks[i].tok; } // 最先丢线的摘录:优先级最低的先走
    while (recall.length && used > budget) { used -= recall.pop().tok; if (!recall.length) used -= recallHeadTok; } // 再丢召回:得分最低的先走
    let drop = 0;
    while (drop < caps.length && used > budget) { used -= (caps[drop].tokens || 0); drop++; }
    if (drop) caps = caps.slice(drop);
    if (used > budget) { // 再丢最旧的锚点(线不在这里,不会被裁)
        const keepIdx = [];
        for (let i = 0; i < anchors.length; i++) {
            if (used > budget) { used -= aTok[i]; rejected.push({ id: anchors[i].id, why: 'budget' }); continue; }
            keepIdx.push(i);
        }
        anchors = keepIdx.map(i => anchors[i]);
    }

    const body = [];
    for (const k of SECTION_KEYS) if (secParts[k]) body.push(secParts[k]);
    const parts = [`<mnemosyne_memory>`, MEMORY_HEADER];
    if (factsText) parts.push('', factsText); // 紧跟 MEMORY_HEADER、在所有分节之前;不看关键词、不被预算裁掉
    if (body.length) parts.push('', body.join('\n\n'));
    let threadTok = 0;
    if (th) { // 在「未结事项」之后、「锚点」之前
        parts.push('', `## ${THREAD_TITLE}`, THREAD_HEADER);
        threadTok = thRowTok;
        for (const r of th.rows) {
            const withEx = r.ex >= 0 && thKept[r.ex];
            parts.push(withEx && r.lineEx ? r.lineEx : r.line);
            if (withEx) { parts.push(...th.blocks[r.ex].lines); threadTok += th.blocks[r.ex].tok; }
        }
    }
    let anchorTok = 0;
    if (anchors.length) {
        const lines = [];
        for (const k of POINT_KINDS) for (const a of anchors) if (a.k === k) lines.push(lineOf(a).line);
        parts.push('', `## ${ANCHOR_TITLE}`, ...lines);
        anchorTok = anchors.reduce((t, a) => t + lineOf(a).tok, 0);
    }
    let recallTok = 0;
    if (recall.length) {
        parts.push('', `## ${RECALL_TITLE}`, RECALL_HEADER, ...recall.map(r => r.line));
        recallTok = recallHeadTok + recall.reduce((a, r) => a + r.tok, 0);
    }
    let recentTok = 0;
    if (caps.length) {
        parts.push('', '## 近期记录');
        let latestAt = -1; // 最新一则带日期的札记;它的日期记为 D,只做字符串相等,不解析日期
        for (let i = caps.length - 1; i >= 0 && latestAt < 0; i--) if (caps[i].date) latestAt = i;
        caps.forEach((c, i) => {
            const mark = dateMark(c.date, latestAt >= 0 && i !== latestAt && c.date === caps[latestAt].date);
            parts.push(`· ${mark}${c.title ? c.title + ':' : ''}${c.text}`);
            recentTok += (c.tokens || 0) + (mark ? estimateTokens(mark) + 1 : 0);
        });
    }
    parts.push('</mnemosyne_memory>');

    const stat = { facts: factsTok, prelude: secTok.prelude, people: secTok.people, now: secTok.now, timeline: secTok.timeline, open: secTok.open, threads: threadTok, anchors: anchorTok, recall: recallTok, recent: recentTok };
    injectStats.last = {
        ts: Date.now(), tokens: Object.values(stat).reduce((a, b) => a + b, 0), parts: stat,
        peopleIn, peopleOut, anchorsIn: anchors.map(a => a.id), anchorsOut: rejected,
        // 线:写了行的没收的线、收好的线、平时不写的「久未提起」条数、附了摘录的线
        threads: th ? { ...th.stat, excerpts: th.blocks.filter((b, i) => thKept[i]).map(b => b.id) } : { open: [], closed: [], idle: 0, excerpts: [] },
        recall: recall.map(r => ({ id: r.id, range: r.range, hits: r.hits, excerpt: r.excerpt })),
    };
    return localizeInjection(parts.join('\n'), effectiveRecordLang(ctx, settings));
}

/** 宏的输出:与自动注入同一份文本;插件关闭时为空。 */
export function macroText(ctx) {
    const s = getSettings(ctx);
    return s.enabled ? buildInjection(ctx, s) : '';
}

/** 重算并交给酒馆。injectMode='macro' 时传空串,只靠宏。返回实际交给酒馆的文本。 */
export function refreshInject(ctx) {
    const s = getSettings(ctx);
    const value = s.enabled && s.injectMode !== 'macro' ? buildInjection(ctx, s) : '';
    injectStats.applied++;
    ctx.setExtensionPrompt?.(INJECT_KEY, value, Number(s.injectPosition), effectiveDepth(s), false, Number(s.injectRole));
    return value;
}

/**
 * 注册 {{mnemosyne}} 宏。优先新宏引擎的 macros.register(name, { handler, description }),
 * 退回旧的 registerMacro,都没有就跳过。返回用了哪条路径('macros.register' | 'registerMacro' | null)。
 */
export function registerMacro(ctx, getCtx) {
    const handler = () => { try { return macroText(getCtx()); } catch { return ''; } };
    const description = '输出 Mnemosyne 的长期记忆(分节、锚点、近期记录)。在设置里把注入方式切到「宏」后,由预设自己决定放在哪里。';
    try {
        if (typeof ctx.macros?.register === 'function') {
            ctx.macros.register(MACRO_NAME, { handler, description });
            return 'macros.register';
        }
        if (typeof ctx.registerMacro === 'function') {
            ctx.registerMacro(MACRO_NAME, handler, description);
            return 'registerMacro';
        }
    } catch (err) {
        console.warn('[Mnemosyne] 宏注册失败', err);
    }
    return null;
}
