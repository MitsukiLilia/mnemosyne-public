// 关键词召回旧记录:折叠后札记保留正文,日后剧情重新提到那一段时,把原始记录带回注入。
// 纯本地匹配,不调模型、不用向量:
//   · 索引 = 已折叠且有正文的札记的候选词(cap.keys + 它 points 的 key 别名);按数据变化缓存,数据不变不重建;
//   · 太常见的词(出现在超过 25% 的已折叠札记里,且这类札记不少于 8 个)整体丢掉,防止主要人物名每轮都命中;
//   · 匹配只看「最近几楼文本」(与锚点筛选共用同一次取文本),命中词按单层楼缓存;
//   · 用户最新一楼亲口提到的少见词分量更重,并且保底占一条名额:长回复里顺带出现的词再多,也挤不掉用户点名要的那一段;
//   · 被用户点名的札记,另从它覆盖的原楼层里摘出含那些词的段落(excerptOf),补上札记没记下的细节。

import { keysOf } from './memory.js';

export const recallStats = { builds: 0 };

const MIN_WORD = 2;          // 单字词几乎每轮都出现,不收
const COMMON_RATIO = 0.25;
const COMMON_MIN_CAPS = 8;
const RARE_SHARE = 3;        // 只被 1～3 则札记共享的词算 2 分
const MIN_SCORE = 2;
const FOCUS_RARE = 6;        // 用户最新一楼提到的少见词:一个顶三个
const EXCERPT_AFTER = 2;     // 摘录:命中的那一行 + 紧跟的至多两行(标题行的内容常在下一行)
const EXCERPT_WINDOW = 240;  // 带上后续行以后超过这个字数就不再往后带
const AMBIENT_RATIO = 0.5;   // 最近其余楼层里过半都出现的词是「一直在场」的词(主角名之类),不算用户点名

const cache = new WeakMap();

/** 索引:{ entries: [{ cap, words }], df: Map<词, 共享它的札记数>, words: [词...] }。 */
export function buildRecallIndex(data) {
    const caps = data.capsules;
    let folded = 0, firstF = '', lastF = '';
    for (const c of caps) if (c.folded) { if (!folded) firstF = c.id; lastF = c.id; folded++; }
    const sig = `${caps.length}|${folded}|${firstF}|${lastF}`;
    const hit = cache.get(data);
    if (hit && hit.sig === sig) return hit.idx;

    recallStats.builds++;
    const base = [];
    for (const cap of caps) {
        if (!cap.folded || !cap.text) continue;
        const words = new Set();
        for (const k of Array.isArray(cap.keys) ? cap.keys : []) { const w = String(k || '').trim(); if (w.length >= MIN_WORD) words.add(w); }
        for (const p of cap.points || []) for (const w of keysOf(p)) if (w.length >= MIN_WORD) words.add(w);
        base.push({ cap, words: [...words] });
    }
    const df = new Map();
    for (const e of base) for (const w of e.words) df.set(w, (df.get(w) || 0) + 1);
    if (base.length >= COMMON_MIN_CAPS) {
        const limit = base.length * COMMON_RATIO;
        for (const [w, n] of df) if (n > limit) df.delete(w);
    }
    const entries = base.map(e => ({ cap: e.cap, words: e.words.filter(w => df.has(w)) })).filter(e => e.words.length);
    const idx = { entries, df, words: [...df.keys()] };
    cache.set(data, { sig, idx });
    return idx;
}

// 命中词按「索引 + 单层楼文本」缓存:每条消息事件只有新出现的那一层要扫描,其余层直接取缓存。
// 词里没有换行,所以逐层匹配与拼起来匹配结果相同。
const PART_CACHE_MAX = 64;
let partMemo = { idx: null, map: new Map() };
function hitsOfPart(idx, text) {
    if (partMemo.idx !== idx) partMemo = { idx, map: new Map() };
    let hit = partMemo.map.get(text);
    if (!hit) {
        hit = [];
        for (const w of idx.words) if (text.includes(w)) hit.push(w);
        if (partMemo.map.size >= PART_CACHE_MAX) partMemo.map.clear();
        partMemo.map.set(text, hit);
    }
    return hit;
}

/**
 * 选出要召回的旧记录:[{ cap, score, hits: [命中的词], focus: [其中用户最新一楼提到的少见词] }],最多 max 条。
 * 得分 = 命中的不同词数,只被 1～3 则札记共享的词算 2 分;这类词若出现在用户最新一楼里、又不是最近楼层里一直在场的词,算 6 分(用户点名)。得分 ≥ 2 才入选。
 * 排序:得分高的在前,同分更早的在前;用户点名分最高的那一则保底排第一。
 * getParts 返回最近几层楼的文本数组(与锚点筛选共用同一次取文本);getFocus 返回用户最新一楼的文本(可不给)。
 */
export function selectRecall(data, max, getParts, getFocus) {
    const n = Math.floor(Number(max) || 0);
    if (n <= 0 || !data?.capsules?.length) return [];
    const idx = buildRecallIndex(data);
    if (!idx.entries.length) return [];
    const hits = new Set();
    const parts = getParts();
    for (const text of parts) if (text) for (const w of hitsOfPart(idx, text)) hits.add(w);
    if (!hits.size) return [];
    const focusText = getFocus ? String(getFocus() || '') : '';
    const focusHits = new Set();
    if (focusText) {
        const others = parts.filter(t => t && t !== focusText);
        for (const w of hitsOfPart(idx, focusText)) {
            if (idx.df.get(w) > RARE_SHARE) continue;
            const seen = others.filter(t => hitsOfPart(idx, t).includes(w)).length;
            if (others.length >= 2 && seen >= others.length * AMBIENT_RATIO) continue;
            focusHits.add(w);
        }
    }
    const out = [];
    idx.entries.forEach((e, order) => {
        let score = 0, fscore = 0;
        const matched = [], focus = [];
        for (const w of e.words) {
            if (!hits.has(w)) continue;
            matched.push(w);
            if (focusHits.has(w)) { focus.push(w); score += FOCUS_RARE; fscore += FOCUS_RARE; }
            else score += idx.df.get(w) <= RARE_SHARE ? 2 : 1;
        }
        if (score >= MIN_SCORE) out.push({ cap: e.cap, score, fscore, hits: matched, focus, order });
    });
    out.sort((a, b) => b.score - a.score || a.order - b.order);
    let top = null;
    for (const r of out) if (r.fscore && (!top || r.fscore > top.fscore)) top = r;
    if (top && out[0] !== top) { out.splice(out.indexOf(top), 1); out.unshift(top); }
    return out.slice(0, n);
}

/**
 * 从原楼层文本里摘出含指定词的段落:返回 [摘录...](按原文顺序,每条是一行或相邻几行拼成的一句)。
 * texts 是这则札记覆盖的各楼正文;words 是用户点名的词;budget 是总字数上限。
 * 每处命中取那一行加紧跟的至多两行(不超过 EXCERPT_WINDOW 字),相邻的并成一段;含的词越少见、越多的段落先占预算。
 */
export function excerptOf(texts, words, budget, df) {
    const ws = (words || []).filter(Boolean);
    let left = Math.floor(Number(budget) || 0);
    if (!ws.length || left <= 0) return [];
    const lines = [];
    for (const t of texts || []) for (const l of String(t || '').split('\n')) { const s = l.trim(); if (s) lines.push(s); }
    const wins = [];
    for (let i = 0; i < lines.length; i++) {
        const found = ws.filter(w => lines[i].includes(w));
        if (!found.length) continue;
        let end = i, size = lines[i].length;
        while (end < lines.length - 1 && end < i + EXCERPT_AFTER && size + lines[end + 1].length <= EXCERPT_WINDOW) { end++; size += lines[end].length; }
        const last = wins[wins.length - 1];
        if (last && i <= last.end + 1) { last.end = Math.max(last.end, end); for (const w of found) last.words.add(w); }
        else wins.push({ start: i, end, words: new Set(found) });
    }
    const weight = (win) => { let s = 0; for (const w of win.words) s += 1 / (df?.get(w) || 1); return s; };
    const ranked = wins.map(w => ({ ...w, score: weight(w), text: lines.slice(w.start, w.end + 1).join(' ') }))
        .sort((a, b) => b.score - a.score || a.start - b.start);
    const kept = [];
    for (const w of ranked) {
        if (w.text.length > left) {
            if (!kept.length) { kept.push({ ...w, text: w.text.slice(0, left) + '…' }); left = 0; }
            continue;
        }
        kept.push(w); left -= w.text.length;
    }
    return kept.sort((a, b) => a.start - b.start).map(w => w.text);
}
