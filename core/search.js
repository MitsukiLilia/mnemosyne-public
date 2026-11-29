// 当前聊天的原文搜索:纯字面、不分大小写、多个词都要出现在同一楼。
// 匹配和摘录都在净化后的文字上做(和写札记时同一套 cleanMessageText),所以思维链、被剔除的标签、标签属性搜不到,
// 摘录里也不会出现半截标签。净化结果按楼缓存在内存里,不往聊天数据里存任何东西。

import { cleanMessageText, ensureRegexEngine } from './purify.js';
import { keysOf } from './memory.js';
import { resolveCapsule } from './state.js';

export const searchStats = { cleaned: 0 }; // 实际跑了几次净化(测试台核对缓存用)

const SNIPPET_CTX = 30; // 摘录:命中词前后各约这么多字
const CORE_CTX = 6;     // 跳转后在页面上找的「核心部分」:命中词前后各这么多字,不跨行
const SLICE_MS = 24;    // 首次整本净化时,每干这么久让出一次,界面不卡死

// 消息对象 → { mes, ex, text }。正文或「额外剔除的标签」变了就重新净化;切换聊天时整个换掉。
let cache = new WeakMap();
export function clearSearchCache() { cache = new WeakMap(); }

/** 查询 → 词数组:按空白(含全角空格)拆开,转小写,去重。空查询返回空数组。 */
export function parseQuery(query) {
    const out = [];
    for (const part of String(query ?? '').split(/[\s　]+/)) {
        const w = lowerSameLength(part);
        if (w && !out.includes(w)) out.push(w);
    }
    return out;
}

// 转小写但保证长度不变:少数字符转小写后会变成两个字符,位置就对不上原文了,那些字符保持原样。
function lowerSameLength(text) {
    const low = text.toLowerCase();
    if (low.length === text.length) return low;
    let out = '';
    for (const ch of text) { const l = ch.toLowerCase(); out += l.length === ch.length ? l : ch; }
    return out;
}

/** 一楼的净化后正文(带缓存)。depth 同酒馆语义:距末尾的层数。 */
export function cleanedText(ctx, msg, depth, excludeTags) {
    const mes = String(msg?.mes || '');
    const ex = String(excludeTags || '');
    const hit = msg && typeof msg === 'object' ? cache.get(msg) : null;
    if (hit && hit.mes === mes && hit.ex === ex) return hit.text;
    searchStats.cleaned++;
    const text = cleanMessageText(ctx, msg, depth, ex);
    if (msg && typeof msg === 'object') cache.set(msg, { mes, ex, text });
    return text;
}

/** 所有词的出现位置,合起来按位置排:[{ pos, len }]。有任何一个词没出现就返回空数组(整楼不算命中)。 */
export function findHits(text, terms) {
    const low = lowerSameLength(String(text || ''));
    const hits = [];
    for (const w of terms) {
        let from = low.indexOf(w);
        if (from < 0) return [];
        while (from >= 0) { hits.push({ pos: from, len: w.length }); from = low.indexOf(w, from + w.length); }
    }
    return hits.sort((a, b) => a.pos - b.pos || b.len - a.len);
}

const isLowSurrogate = (c) => c >= 0xDC00 && c <= 0xDFFF;

/**
 * 命中位置 → 摘录:每处取前后各约 30 字;窗口连得上的几处合成一条,同一句话不重复出现。
 * 每条 { text, marks: [[起,止]...](相对 text,已合并重叠), pre, post(前后是否还有文字,显示成省略号), core, word }。
 * core / word 是给跳转后在页面上定位用的:这条摘录第一处命中的前后几个字、以及命中词本身(都是原文写法)。
 */
export function buildSnippets(text, hits) {
    const src = String(text || '');
    const wins = [];
    let cur = null;
    for (const h of hits) {
        const s = Math.max(0, h.pos - SNIPPET_CTX), e = Math.min(src.length, h.pos + h.len + SNIPPET_CTX);
        if (cur && s <= cur.end) { cur.end = Math.max(cur.end, e); cur.hits.push(h); } else { cur = { start: s, end: e, hits: [h] }; wins.push(cur); }
    }
    return wins.map(w => {
        let { start, end } = w;
        if (start > 0 && isLowSurrogate(src.charCodeAt(start))) start--;          // 不把一个字从中间切开
        if (end < src.length && isLowSurrogate(src.charCodeAt(end))) end++;
        const marks = [];
        for (const h of w.hits) {
            const a = h.pos - start, b = a + h.len;
            const last = marks[marks.length - 1];
            if (last && a <= last[1]) last[1] = Math.max(last[1], b); else marks.push([a, b]);
        }
        const first = w.hits[0];
        const word = src.slice(first.pos, first.pos + first.len);
        let cs = first.pos, ce = first.pos + first.len;
        while (cs > 0 && first.pos - cs < CORE_CTX && src[cs - 1] !== '\n') cs--;
        while (ce < src.length && ce - (first.pos + first.len) < CORE_CTX && src[ce] !== '\n') ce++;
        return {
            text: src.slice(start, end).replace(/[\r\n\t]/g, ' '), // 一换一,位置不变
            marks, pre: start > 0, post: end < src.length,
            core: src.slice(cs, ce).trim(), word,
        };
    });
}

/**
 * 搜当前聊天的全部楼层(包括没加载的、被隐藏的),每楼只搜当前显示的那一版正文。
 * query 可以是字符串或 parseQuery 的结果。isStale() 返回 true 时中途放弃,返回 null。
 * 返回 { terms, total: 命中楼数, results: [{ index, name, isUser, hidden, count, snippets }](按楼层顺序) }。
 */
export async function searchChat(ctx, query, excludeTags, isStale) {
    const terms = Array.isArray(query) ? query : parseQuery(query);
    if (!terms.length) return { terms, total: 0, results: [] };
    await ensureRegexEngine();
    const chat = ctx.chat || [];
    const results = [];
    let t0 = performance.now();
    for (let i = 0; i < chat.length; i++) {
        const msg = chat[i];
        // 先在没净化的原文上粗筛:净化只会删东西,原文里凑不齐这几个词的楼不可能命中,不必花时间净化
        // (几百楼逐楼跑预设正则要好几秒;被标签从中间切开的词会因此漏掉,极少见,不为它整本净化)。
        const rawLow = lowerSameLength(String(msg?.mes || ''));
        if (!terms.every(w => rawLow.includes(w))) continue;
        const text = cleanedText(ctx, msg, chat.length - 1 - i, excludeTags);
        const hits = findHits(text, terms);
        if (hits.length) {
            results.push({ index: i, name: String(msg?.name ?? ''), isUser: !!msg?.is_user, hidden: !!msg?.is_system, count: hits.length, snippets: buildSnippets(text, hits) });
        }
        if (performance.now() - t0 > SLICE_MS) {
            await new Promise(r => setTimeout(r, 0));
            if (isStale?.()) return null;
            t0 = performance.now();
        }
    }
    if (isStale?.()) return null;
    return { terms, total: results.length, results };
}

/**
 * 原文一条都没命中时用:同一组词去查札记(正文、关键词、关键词别名里全部出现才算)。
 * 返回能定位到楼层的札记范围 [{ fi, ti }],按楼层顺序。
 */
export function searchCapsules(ctx, data, terms) {
    if (!data?.capsules?.length || !terms?.length) return [];
    const out = [];
    for (const cap of data.capsules) {
        const parts = [cap.text || ''];
        for (const k of Array.isArray(cap.keys) ? cap.keys : []) parts.push(String(k ?? ''));
        for (const p of cap.points || []) parts.push(...keysOf(p));
        const hay = parts.join('\n').toLowerCase();
        if (!terms.every(w => hay.includes(w))) continue;
        const { fi, ti } = resolveCapsule(ctx, cap);
        if (fi < 0) continue; // 楼层缺失的跳不过去,不列
        out.push({ fi, ti: ti >= fi ? ti : fi });
    }
    return out.sort((a, b) => a.fi - b.fi);
}
