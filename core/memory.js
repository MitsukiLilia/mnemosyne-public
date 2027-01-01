// 长期记忆的纯数据逻辑(不碰酒馆、不碰异步):分节 ⇄ 文本、锚点派生、版本链回退、旧版迁移。
// 锚点不单独存正文:它是「已折叠札记的 points 去掉 retired」得到的派生视图,
// 所以润色改不了它,删札记时它也跟着消失。

import {
    ANCHOR_TITLE, DUE_MAX, POINT_KINDS, SECTION_KEYS, SECTION_TITLES, THREAD_CLOSED_MARK, THREAD_QUOTE_LABEL, THREAD_QUOTE_MAX, THREAD_TITLE, isThreadKind, threadCapOf,
} from './prompts.js';

// ── token 估算(预算用,同步、O(长度)) ──
// 中日韩字符约 1 token/字,其余约 4 字符/token。精确计数留给写入时的 getTokenCountAsync。

export function estimateTokens(text) {
    const s = String(text || '');
    let cjk = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xff00 && c <= 0xffef) || (c >= 0xac00 && c <= 0xd7af)) cjk++;
    }
    return Math.ceil(cjk + (s.length - cjk) / 4);
}

// ── 分节 ⇄ 文本 ──

const EMPTY_MARK = '(暂无)';
const asText = (v) => (Array.isArray(v) ? v.map(String).join('\n') : String(v ?? '')).trim();
export { asText };

// 「伏笔与约定」一节和锚点一样由系统派生;认出它的标题,免得用户贴回全文时它被并进「未结事项」
const HEAD_RE = new RegExp(`^##\\s*(${[...SECTION_TITLES, THREAD_TITLE, ANCHOR_TITLE].join('|')})\\s*$`, 'gm');

/** 按固定标题切开(兼容旧的四节文本,缺的节给空串)。键是中文标题;线与锚点两节单列在 THREAD_TITLE、ANCHOR_TITLE 下。 */
export function parseSections(text) {
    const src = String(text || '');
    const out = Object.fromEntries([...SECTION_TITLES, THREAD_TITLE, ANCHOR_TITLE].map(t => [t, '']));
    const marks = [...src.matchAll(HEAD_RE)];
    for (let i = 0; i < marks.length; i++) {
        const start = marks[i].index + marks[i][0].length;
        const end = i + 1 < marks.length ? marks[i + 1].index : src.length;
        out[marks[i][1]] = src.slice(start, end).trim();
    }
    return out;
}

/** 文本 → { prelude, people, now, timeline, open }。标题之前的游离文字并入前情;完全没有标题则整段当前情。 */
export function sectionsFromText(text) {
    const src = String(text || '');
    const raw = parseSections(src);
    const sec = {};
    SECTION_KEYS.forEach((k, i) => { const v = raw[SECTION_TITLES[i]]; sec[k] = v === EMPTY_MARK ? '' : v; });
    const first = src.search(HEAD_RE);
    const pre = (first === -1 ? src : src.slice(0, first)).trim();
    if (pre) sec.prelude = sec.prelude ? `${pre}\n${sec.prelude}` : pre;
    return sec;
}

/** 分节(+ 线文本 + 锚点文本)→ 全文。线、锚点为空就不出对应的一节;线在锚点之前。 */
export function composeMemory(sections, anchorText = '', threadText = '') {
    const parts = SECTION_KEYS.map((key, i) => `## ${SECTION_TITLES[i]}\n${asText(sections?.[key]) || EMPTY_MARK}`);
    if (threadText) parts.push(`## ${THREAD_TITLE}\n${threadText}`);
    if (anchorText) parts.push(`## ${ANCHOR_TITLE}\n${anchorText}`);
    return parts.join('\n\n');
}

export function cloneMemory(mem) {
    return mem ? JSON.parse(JSON.stringify(mem)) : null;
}

// ── 锚点 ──

export const pointId = (cap, i) => `${cap.id}:${i}`;

const POINT_KEY_MAX = 60;
const POINT_TEXT_MAX = 120;
const POINT_LINE_MAX = 300; // 台词:t 是「说话人:「原句」」,要留得下整句原话,所以单独放宽
export const POINT_ORIGIN_MAX = 120; // 物品的来历 d
const ALIAS_MAX = 4;
export const ITEM_KIND = '物品';
/** 能带 due(约在几天后)的类别。 */
export const PROMISE_KIND = '约定';
export const ITEM_NOW_MAX = 60;

/** key 可以用「/」写最多 4 个别名(含输入语言的别名);拆分、去空、去重。入参可以是锚点、点或 key 字符串。 */
export function keysOf(a) {
    const raw = typeof a === 'string' ? a : a?.key;
    const out = [];
    for (const part of String(raw ?? '').split('/')) {
        const k = part.trim();
        if (k && !out.includes(k)) out.push(k);
        if (out.length >= ALIAS_MAX) break;
    }
    return out;
}

const CAP_KEYS_MAX = 9;
const CAP_KEY_LEN = 20;
/** 札记的召回关键词:去空、去重、每个最长 20 字、最多 9 个;数组或用逗号/顿号/斜杠分隔的字符串都收。 */
export function normalizeKeys(raw) {
    const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(/[\/,，、;；\n]/) : []);
    const out = [];
    for (const it of list) {
        const k = String(it ?? '').replace(/\s+/g, ' ').trim().slice(0, CAP_KEY_LEN);
        if (k && !out.includes(k)) out.push(k);
        if (out.length >= CAP_KEYS_MAX) break;
    }
    return out;
}

/** 别名拼回「a/b/c」,总长不超过 max:放不下的别名整个丢掉,不从中间截(截出来的半个词会变成到处都能匹配的关键词)。 */
function joinKeys(keys, max) {
    let s = '';
    for (const k of keys) {
        const next = s ? `${s}/${k}` : k;
        if (next.length > max) { if (!s) s = k.slice(0, max); break; }
        s = next;
    }
    return s;
}

/**
 * 必留点解析:格式不对、类别不认识的丢掉,永远返回数组(不因为它让整则札记失败)。
 * 两个名额分开数:max 管台词、物品、数字、称呼、推测;threadMax 管约定、伏笔、心愿(默认按 threadCapOf(max):max 为 0 时线也不收)。
 * 线可以带原话 q:去首尾空白、压掉换行,超过 THREAD_QUOTE_MAX 字的整条丢掉 q(截半句的原话没法逐字引用)。q 是否真在原文里由 verifyQuotes 另核。
 * 约定可以带 due(约在这条记录的 date 之后几天):0～DUE_MAX 的整数才存;伏笔、心愿给了也丢掉。札记没有 date 时由调用方再丢(见 normalizeCapsules)。
 */
export function normalizePoints(raw, max = 5, threadMax = threadCapOf(max)) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    let nOther = 0, nThread = 0;
    for (const p of raw) {
        if (nOther >= max && nThread >= threadMax) break;
        if (!p || typeof p !== 'object') continue;
        const k = String(p.k ?? '').trim();
        if (!POINT_KINDS.includes(k)) continue;
        const thread = isThreadKind(k);
        if (thread ? nThread >= threadMax : nOther >= max) continue;
        const t = String(p.t ?? '').replace(/\s+/g, ' ').trim().slice(0, k === '台词' ? POINT_LINE_MAX : POINT_TEXT_MAX);
        if (!t || seen.has(k + t)) continue;
        seen.add(k + t);
        const pt = { k, t, key: joinKeys(keysOf(p.key), POINT_KEY_MAX) };
        if (k === ITEM_KIND) { // 来历只属于物品;空串当没有
            const d = String(p.d ?? '').replace(/\s+/g, ' ').trim().slice(0, POINT_ORIGIN_MAX);
            if (d) pt.d = d;
        }
        if (thread) { // 原话只属于线;空串当没有
            const q = typeof p.q === 'string' ? p.q.replace(/\s+/g, ' ').trim() : '';
            if (q && q.length <= THREAD_QUOTE_MAX) pt.q = q;
            if (k === PROMISE_KIND) { const due = dayCount(p.due, DUE_MAX); if (due !== null) pt.due = due; }
            nThread++;
        } else nOther++;
        out.push(pt);
    }
    return out;
}

// 原话核对:去掉全部空白后比较(换行、缩进、全角空格不算改动)。
const noSpace = (s) => String(s || '').replace(/\s+/g, '');
const QUOTE_PAIRS = [['「', '」'], ['『', '』'], ['“', '”'], ['"', '"'], ['‘', '’']];
/**
 * 原话 q 必须原样出现在这则札记覆盖的楼层的净化正文里(texts = 各楼正文);对不上就只丢 q,这条线照留。
 * 模型常给原话外面自己套一对引号:原样对不上时,去掉最外层一对引号再比一次。原地改 points,返回丢掉的条数。
 */
export function verifyQuotes(points, texts) {
    if (!Array.isArray(points)) return 0;
    let hay = null, n = 0;
    for (const p of points) {
        if (!p?.q) continue;
        hay ??= noSpace((texts || []).join('\n'));
        let core = noSpace(p.q);
        let ok = core.length > 0 && hay.includes(core);
        if (!ok) {
            const pair = QUOTE_PAIRS.find(([a, b]) => core.startsWith(a) && core.endsWith(b) && core.length > 2);
            if (pair) { core = core.slice(1, -1); ok = hay.includes(core); if (ok) p.q = p.q.trim().slice(1, -1).trim(); }
        }
        if (!ok) { delete p.q; n++; }
    }
    return n;
}

/** 人物动线条目:[{ who, t }],最多 4 条;格式不对当空。 */
export function normalizeShifts(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const it of raw) {
        if (out.length >= 4) break;
        if (!it || typeof it !== 'object') continue;
        const who = String(it.who ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
        const t = String(it.t ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
        if (who && t) out.push({ who, t });
    }
    return out;
}

/**
 * 天数(札记的 gap、约定的 due):非负整数(字符串数字也认),不超过 max;其余一律 null。
 * 小数、负数、超上限都当没给,不去凑整、不截到上限:算错的天数比没有天数更误事。
 */
export function dayCount(raw, max) {
    const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN);
    return Number.isInteger(n) && n >= 0 && n <= max ? n : null;
}

/** 故事内日期:去首尾空白、压掉换行与连续空白、最长 20 字;其他类型当空。 */
export function normalizeDate(raw) {
    return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 20) : '';
}

const oneLine = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** 人物固定外貌:[{ who, t }],最多 3 条,t 最长 60 字;格式不对当空。 */
export function normalizeLooks(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const it of raw) {
        if (out.length >= 3) break;
        if (!it || typeof it !== 'object') continue;
        const who = oneLine(it.who, 30), t = oneLine(it.t, 60);
        if (who && t) out.push({ who, t });
    }
    return out;
}

/** 人物之间的称呼:[{ who, to, as, changed }],最多 4 条;changed 只认布尔 true(字符串 "true"、1 都不算)。 */
export function normalizeCalls(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const it of raw) {
        if (out.length >= 4) break;
        if (!it || typeof it !== 'object') continue;
        const who = oneLine(it.who, 30), to = oneLine(it.to, 30), as = oneLine(it.as, 30);
        if (who && to && as) out.push({ who, to, as, changed: it.changed === true });
    }
    return out;
}

/**
 * 模型报的不一致:[{ round, about, was, now }],最多 5 条;about/was/now 缺一就丢,was/now 最长 60 字。
 * round 不是 1..n 的整数时给 null(由调用方落到札记的终点楼)。
 */
export function normalizeConflicts(raw, n) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const it of raw) {
        if (out.length >= 5) break;
        if (!it || typeof it !== 'object') continue;
        const about = oneLine(it.about, 30), was = oneLine(it.was, 60), now = oneLine(it.now, 60);
        if (!about || !was || !now) continue;
        const r = Number(it.round);
        // src:模型自己标的出处('fact' = 与用户的事实矛盾,'record' = 与已记下的固定信息矛盾);没标或乱写就留空,由文字比对兜底
        const src = it.src === 'fact' || it.src === 'record' ? it.src : '';
        out.push({ round: Number.isInteger(r) && r >= 1 && r <= n ? r : null, about, was, now, ...(src ? { src } : {}) });
    }
    return out;
}

// ── 不会变的事实(用户手写,data.facts) ──
export const FACT_MAX = 200;

/** 规整:数组或多行字符串都收;每条去首尾空白,空行丢掉,完全相同的去重,单条最长 200 字。 */
export function normalizeFacts(raw) {
    const list = Array.isArray(raw) ? raw : String(raw ?? '').split('\n');
    const out = [];
    for (const it of list) {
        const t = String(it ?? '').trim().slice(0, FACT_MAX);
        if (t && !out.includes(t)) out.push(t);
    }
    return out;
}
/** 读:没有这个字段、或不是数组,都当空。 */
export const factsOf = (data) => (Array.isArray(data?.facts) ? data.facts.filter(x => typeof x === 'string' && x) : []);

// ── 不一致提醒(data.alerts) ──
export const ALERT_MAX = 30;
export const alertsOf = (data) => (Array.isArray(data?.alerts) ? data.alerts : []);
/** 提醒所属的札记已经不在了(作废、删楼、删除):提醒一并清掉。返回清掉几条。 */
export function pruneAlerts(data) {
    if (!Array.isArray(data?.alerts) || !data.alerts.length) return 0;
    const ids = new Set(data.capsules.map(c => c.id));
    const keep = data.alerts.filter(a => ids.has(a.capId));
    const n = data.alerts.length - keep.length;
    if (n) data.alerts = keep;
    return n;
}

/** 现场快照:字符串(数组按行拼);其他类型当空。 */
export function normalizeNow(raw) {
    const s = Array.isArray(raw) ? raw.map(String).join('\n') : (typeof raw === 'string' ? raw : '');
    return s.split('\n').map(l => l.trim()).filter(Boolean).join('\n').slice(0, 400);
}

/**
 * 派生锚点:folded 札记(或 extraIds 里的札记,折叠提交前预演用)的 points 去掉 retired。
 * 返回 [{ id, k, t, key, at, d, now, cap, p }],顺序 = 札记顺序 × 序号。
 * d = 物品的来历(在点上);now = 物品的现状(itemNow[id],可不传)。
 */
export function deriveAnchors(caps, retired, extraIds = null, itemNow = null) {
    const out = [];
    const ret = retired || {};
    for (const cap of caps) {
        if (!cap.folded && !(extraIds && extraIds.has(cap.id))) continue;
        const pts = cap.points;
        if (!Array.isArray(pts)) continue;
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i];
            const id = p.id || pointId(cap, i);
            if (ret[id] !== undefined) continue;
            out.push({ id, k: p.k, t: p.t, key: p.key || '', at: p.at, d: p.d || '', now: itemNow?.[id] || null, cap, p });
        }
    }
    return out;
}

/** 当前生效的锚点;没有长期记忆就没有锚点。 */
export function activeAnchors(data) {
    return data?.memory ? deriveAnchors(data.capsules, data.memory.retired, null, data.memory.itemNow) : [];
}

/** 已撤下的锚点(含结果),面板底部折叠区用。 */
export function retiredAnchors(data) {
    const ret = data?.memory?.retired;
    if (!ret || !Object.keys(ret).length) return [];
    const out = [];
    for (const cap of data.capsules) {
        if (!cap.folded || !Array.isArray(cap.points)) continue;
        cap.points.forEach((p, i) => {
            const id = p.id || pointId(cap, i);
            if (ret[id] !== undefined) out.push({ id, k: p.k, t: p.t, key: p.key || '', at: p.at, d: p.d || '', cap, result: ret[id] });
        });
    }
    return out;
}

/** 注入与全文用的锚点行;物品多带「来历」和「现状」,空的部分省略。 */
export function anchorLine(a) {
    let s = `[${a.k}] ${a.t}`;
    if (a.k === ITEM_KIND) {
        if (a.d) s += `｜来历:${a.d}`;
        if (a.now?.t) s += `｜现状:${a.now.t}`;
    }
    return s;
}

/** 锚点 → 「[类别] 内容」每行一条,按类别分组(组内保持来源顺序)。线(约定、伏笔、心愿)不在这里,见 threadsText。 */
export function anchorsText(anchors) {
    const lines = [];
    for (const k of POINT_KINDS) if (!isThreadKind(k)) for (const a of anchors) if (a.k === k) lines.push(anchorLine(a));
    return lines.join('\n');
}

/** 线的行:`[类别] 短条｜原话:「q」`,没有 q 就没有后半。 */
export const threadLine = (a) => `[${a.k}] ${a.t}${a.q ? `${THREAD_QUOTE_LABEL}「${a.q}」` : ''}`;
/** 收好的线的行:`[类别·已收] 短条 → #N 结果`;没有楼号就省略 #N。 */
/** 没有内容的结果(手动撤下、手动标为已收、旧版的「已了结」):行里不写箭头后半,免得把操作说明当成剧情交给模型。 */
const BARE_RESULT_RE = /^(手动撤下|手动标为已收|已了结|已收)$/;
export const closedThreadLine = (a, at, result) => {
    const r = BARE_RESULT_RE.test(String(result || '').trim()) ? '' : String(result || '');
    const tail = `${at ? `#${at} ` : ''}${r}`.trim();
    return `[${a.k}·${THREAD_CLOSED_MARK}] ${a.t}${tail ? ` → ${tail}` : ''}`;
};

/** 生效锚点里的线 → 每行一条,按类别分组(组内保持来源顺序)。 */
export function threadsText(anchors) {
    const lines = [];
    for (const k of POINT_KINDS) if (isThreadKind(k)) for (const a of anchors) if (a.k === k) lines.push(threadLine(a));
    return lines.join('\n');
}

/** 全文 = 分节 + 线(只含已折叠札记里的,和锚点一致) + 其余锚点。 */
export const memoryTextOf = (sections, anchors) => composeMemory(sections, anchorsText(anchors), threadsText(anchors));

/** 同步重算 memory.text(分节 + 全部生效的线与锚点)与 tokens 估值;注入不读这份,它只用于显示、导出和手动编辑。 */
export function rebuildText(data) {
    const mem = data?.memory;
    if (!mem) return;
    mem.text = memoryTextOf(mem.sections, activeAnchors(data));
    mem.tokens = estimateTokens(mem.text);
}

// ── 线(约定、伏笔、心愿)的派生视图 ──
// 线不另存正文:它就是札记里那三类必留点,所以和锚点一样「删札记就跟着消失」。
// 和锚点不同的是:线不论札记折没折叠都算(刚埋下的线也要能在伏笔页里看到、点亮);撤下与否仍看 memory.retired。
// 线的附加状态都按点 id 存,没有就当空:
//   memory.threadAsk[id]   = { at, t }        模型说「收」了、等用户确认(at = 楼号,1 起)
//   memory.threadNo[id]    = at               用户点过「还没收」的那一楼:新的「收」更靠后才再问
//   memory.threadMarks[id] = [{ at, t }]      模型说「提」到了,最多 THREAD_MARKS_MAX 个,留最新的
//   memory.threadEnd[id]   = { at, t, ts }    用户确认收好(或手动标为已收,at 为 null)
//   data.threadLit         = [id, ...]        用户点亮的线(不在 memory 里:撤销折叠不熄灭)
//   data.threadSoonOff     = [id, ...]        用户对临近的约定点了「停自动」:不自动带上,也不写天数(同 threadLit,不在 memory 里)
// 前四个在 memory 里:跟着折叠的版本记录一起存、一起撤销。
// 故事里过了几天(storyDays)也是派生的:札记上只存 gap(离前一条隔几天)、约定上只存 due(约在几天后),不存「第几天」。

export const THREAD_MARKS_MAX = 3;
export const THREAD_LIT_MAX = 3;
export const THREAD_NOTE_MAX = 60;
/** 约定离约期还有 0～这么多天(含今天)算「临近」:自动带进注入。不做设置项。 */
export const THREAD_SOON_DAYS = 3;

/**
 * 故事第几天(纯函数,只派生、不存):沿 data.capsules 的顺序给每则有 date 的札记算 { seg, day }。
 * - 第一则有 date 的:开一段,day = 0。
 * - 之后有 date 且有 gap:同一段,day = 上一则有 date 的 day + gap。
 * - 有 date 但没有 gap(旧数据、模型算不出):date 文字和上一则有 date 的完全相同就当 gap 0,否则另开一段(seg + 1,day = 0)。
 * - 没有 date:没有 day,也不打断前后。
 * 不同段的 day 不能相减(段与段之间隔了多久不知道)。now = 最后一则有 day 的札记,没有就是 null。
 * 删楼、撤销札记之后重新算一遍就自然对了,所以不落库。旧聊天没有 gap,会断成很多段,大多数线没有天数,这是预期的。
 */
export function storyDays(data) {
    const of = new Map();
    let last = null, seg = -1;
    for (const cap of data?.capsules || []) {
        const date = typeof cap?.date === 'string' ? cap.date : '';
        if (!date) continue;
        const gap = Number.isInteger(cap.gap) && cap.gap >= 0 ? cap.gap : null;
        let d;
        if (!last) d = { seg: ++seg, day: 0 };
        else if (gap !== null) d = { seg: last.seg, day: last.day + gap };
        else if (date === last.date) d = { seg: last.seg, day: last.day };
        else d = { seg: ++seg, day: 0 };
        of.set(cap, d);
        last = { ...d, date };
    }
    return { of, now: last ? { seg: last.seg, day: last.day } : null };
}

/** b 比 a 晚几天;不同段、任一方没有 day 返回 null(不知道)。 */
export const dayDiff = (a, b) => (a && b && a.seg === b.seg ? b.day - a.day : null);

const objOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const marksOf = (mem, id) => { const m = objOf(mem?.threadMarks)[id]; return Array.isArray(m) ? m : []; };
/** 点亮的线 id(原样读,不校验;校验见 litIds)。 */
const rawLit = (data) => (Array.isArray(data?.threadLit) ? data.threadLit.filter(x => typeof x === 'string') : []);
/** 停自动的约定 id(原样读)。 */
const rawSoonOff = (data) => (Array.isArray(data?.threadSoonOff) ? data.threadSoonOff.filter(x => typeof x === 'string') : []);

function eachThread(data, fn) {
    for (const cap of data?.capsules || []) {
        const pts = cap.points;
        if (!Array.isArray(pts)) continue;
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i];
            if (!p || !isThreadKind(p.k)) continue;
            fn(cap, p, p.id || pointId(cap, i));
        }
    }
}

/**
 * 没收的线:所有札记(不论是否已折叠)里的约定、伏笔、心愿,去掉已撤下的。按来源顺序。
 * 每条 { id, k, t, key, q, at(来源楼的楼层 id), folded, cap, p, ask, marks, lit,
 *       born(来源札记的 { seg, day } 或 null), now(故事的「现在」,同上), due(约定才有,否则 null),
 *       left(约期 − 现在,天;算不出为 null), soonOff(用户停了自动), soon(临近且没停:自动带进注入) }。
 */
export function openThreads(data) {
    const out = [];
    if (!data) return out;
    const mem = data.memory;
    const ret = objOf(mem?.retired);
    const ask = objOf(mem?.threadAsk);
    const lit = new Set(rawLit(data));
    const off = new Set(rawSoonOff(data));
    const days = storyDays(data);
    eachThread(data, (cap, p, id) => {
        if (ret[id] !== undefined) return;
        const born = days.of.get(cap) || null;
        const due = p.k === PROMISE_KIND && Number.isInteger(p.due) && p.due >= 0 ? p.due : null;
        const d = due === null ? null : dayDiff(days.now, born);
        const left = d === null ? null : d + due; // 到期日(born.day + due) − 现在.day
        const soonOff = p.k === PROMISE_KIND && off.has(id);
        out.push({ id, k: p.k, t: p.t, key: p.key || '', q: p.q || '', at: p.at, folded: !!cap.folded, cap, p,
            ask: ask[id] && typeof ask[id] === 'object' ? ask[id] : null, marks: marksOf(mem, id), lit: lit.has(id),
            born, now: days.now, due, left, soonOff, soon: !soonOff && left !== null && left >= 0 && left <= THREAD_SOON_DAYS });
    });
    return out;
}

/**
 * 收好的线:已撤下的约定、伏笔、心愿(含旧数据里撤下的,它们没有 end)。
 * 每条 { id, k, t, key, q, at, folded, cap, p, result, end, marks };end = { at, t, ts } 或 null。
 * 顺序:按收的先后从新到旧(有 end.ts 的按时间,没有的排在后面、按来源从新到旧)。
 */
export function closedThreads(data) {
    const out = [];
    const mem = data?.memory;
    const ret = objOf(mem?.retired);
    if (!Object.keys(ret).length) return out;
    const end = objOf(mem?.threadEnd);
    let order = 0;
    eachThread(data, (cap, p, id) => {
        if (ret[id] === undefined) return;
        const e = end[id] && typeof end[id] === 'object' ? end[id] : null;
        out.push({ id, k: p.k, t: p.t, key: p.key || '', q: p.q || '', at: p.at, folded: !!cap.folded, cap, p,
            result: String(ret[id] ?? ''), end: e, marks: marksOf(mem, id), order: order++ });
    });
    return out.sort((a, b) => (Number(b.end?.ts) || 0) - (Number(a.end?.ts) || 0) || b.order - a.order);
}

/** 点亮且仍然没收的线 id(已收、已删的自动不算)。 */
export function litIds(data) {
    const lit = rawLit(data);
    if (!lit.length) return [];
    const open = new Set(openThreads(data).map(t => t.id));
    return lit.filter(id => open.has(id));
}

/** 停自动且仍然没收的约定 id(已收、已删的自动不算)。 */
export function soonOffIds(data) {
    const off = rawSoonOff(data);
    if (!off.length) return [];
    const open = new Set(openThreads(data).filter(t => t.k === PROMISE_KIND).map(t => t.id));
    return off.filter(id => open.has(id));
}

/** 点亮列表、停自动列表里去掉已收、已删的;有变化返回 true(调用方负责保存)。两份用同一套清理,调用处不用分开写。 */
export function pruneThreadLit(data) {
    let changed = false;
    for (const [f, keepOf] of [['threadLit', litIds], ['threadSoonOff', soonOffIds]]) {
        if (!Array.isArray(data?.[f])) continue;
        const keep = keepOf(data);
        if (keep.length === data[f].length) continue;
        if (keep.length) data[f] = keep; else delete data[f];
        changed = true;
    }
    return changed;
}

/** memory 里的线状态去掉已经没有对应点的 id(札记作废、删除后);原地改,返回是否有变化。 */
export function pruneThreadState(data, mem = data?.memory, floors = 0) {
    if (!mem) return false;
    const ids = new Set();
    eachThread(data, (cap, p, id) => ids.add(id));
    let changed = false;
    // floors = 聊天现在的楼数(给了才查):从某一楼起往后全删掉之后,「收在第 N 楼」「第 N 楼好像收了」「第 N 楼提到」里 N 已经不存在的一并退回。
    // 收的那一楼没了 = 这条线其实还没收:撤下记录和 threadEnd 一起清掉,它回到「还没收的」。
    if (floors > 0) {
        const gone = (at) => Number(at) > floors;
        for (const [id, e] of Object.entries(objOf(mem.threadEnd))) {
            if (!gone(e?.at)) continue;
            delete mem.threadEnd[id];
            if (mem.retired && mem.retired[id] !== undefined) delete mem.retired[id];
            changed = true;
        }
        for (const [id, a] of Object.entries(objOf(mem.threadAsk))) if (gone(a?.at)) { delete mem.threadAsk[id]; changed = true; }
        for (const [id, n] of Object.entries(objOf(mem.threadNo))) if (gone(n)) { delete mem.threadNo[id]; changed = true; }
        for (const [id, list] of Object.entries(objOf(mem.threadMarks))) {
            if (!Array.isArray(list)) continue;
            const keep = list.filter(m => !gone(m?.at));
            if (keep.length === list.length) continue;
            if (keep.length) mem.threadMarks[id] = keep; else delete mem.threadMarks[id];
            changed = true;
        }
    }
    for (const f of ['threadAsk', 'threadNo', 'threadMarks', 'threadEnd']) {
        const o = mem[f];
        if (!o || typeof o !== 'object') continue;
        for (const id of Object.keys(o)) if (!ids.has(id)) { delete o[id]; changed = true; }
    }
    return changed;
}

/** 模型的 threads → [{ id, state, at, t }],格式不对的丢掉(id 是否合法由 applyThreadReports 判断)。 */
export function normalizeThreadReports(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const it of raw) {
        const id = String(it?.id ?? '').trim();
        const st = String(it?.state ?? '').trim();
        const state = st === '收' || st === '収' ? '收' : st === '提' ? '提' : '';
        if (!id || !state) continue;
        const n = Number(it?.at);
        out.push({ id, state, at: Number.isInteger(n) && it?.at !== null && it?.at !== '' ? n : null, t: oneLine(it?.t, THREAD_NOTE_MAX) });
    }
    return out;
}

/**
 * 应用模型报的线(纯函数):validIds = 当时没收的线;[lo, hi] = 这批材料覆盖的楼号范围,at 不在范围内的按 hi 算。
 *   收 → threadAsk[id] = { at, t }(已有的用新的覆盖;at 不比用户否掉的那一楼更靠后就不问);
 *   提 → threadMarks[id] 追加 { at, t },同一楼只留一个,按楼号排,留最新的 THREAD_MARKS_MAX 个。
 *   srcFloorOf(id) = 这条线埋下的楼号(可不传):「提」的楼号不比它靠后就不记。
 * 返回 { threadAsk, threadMarks } 两张新表(不改 mem 原来的)。
 */
export function applyThreadReports(raw, validIds, lo, hi, mem, srcFloorOf = null) {
    const threadAsk = { ...objOf(mem?.threadAsk) };
    const threadMarks = {};
    for (const [id, v] of Object.entries(objOf(mem?.threadMarks))) if (Array.isArray(v)) threadMarks[id] = v.slice();
    const no = objOf(mem?.threadNo);
    for (const r of normalizeThreadReports(raw)) {
        if (!validIds.has(r.id)) continue;
        const at = r.at !== null && r.at >= lo && r.at <= hi ? r.at : hi;
        if (r.state === '收') {
            if (Number.isFinite(Number(no[r.id])) && at <= Number(no[r.id])) continue;
            threadAsk[r.id] = { at, t: r.t };
        } else {
            // 埋下它的那一楼(或更早)不算「又提到」:真模型常把刚埋下的线原样报成「提」
            const src = srcFloorOf ? Number(srcFloorOf(r.id)) || 0 : 0;
            if (src && at <= src) continue;
            const list = (threadMarks[r.id] || []).filter(m => m.at !== at);
            list.push({ at, t: r.t });
            list.sort((a, b) => a.at - b.at);
            threadMarks[r.id] = list.slice(-THREAD_MARKS_MAX);
        }
    }
    return { threadAsk, threadMarks };
}

/** 因「重复」以外的原因撤下线的 resolved 条目丢掉(线了结要用户确认);重复的认中日英三种写法。 */
export const DUP_RE = /重复|重複|duplicate/i;
export function dropThreadResolves(resolved, isThread) {
    for (const id of Object.keys(resolved)) if (isThread(id) && !DUP_RE.test(resolved[id])) delete resolved[id];
    return resolved;
}

// ── 锚点去重(只在折叠时跑,O(锚点数²),平时收发消息不碰) ──
// 不同札记常把同一件事各记一条(同一约定被重申、同一数字在物品和数字里各记一次)。
// 判重:内容互相包含,或者用字相似度高,或者(仅约定、称呼)同类别且 key 互相包含;台词只认相同或互相包含。
// 保留较新的一条(代表最新状态);旧的那条完整包含新的,或同一约定旧的写得更长时,保留旧的(信息更全)。
// 两条重复的物品,带来历 d 的优先保留(来历不经模型改写,丢了就补不回来)。

const normT = (s) => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '');
function bigrams(s) {
    const out = new Set();
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
    return out;
}
function jaccard(a, b) {
    if (!a.size || !b.size) return 0;
    let n = 0;
    for (const x of a) if (b.has(x)) n++;
    return n / (a.size + b.size - n);
}
const NUMERIC_KINDS = new Set(['物品', '数字']); // 这两类常互相重记
const KEY_KINDS = new Set(['约定', '称呼']);

// 数字(阿拉伯数字与中文数字)不同就是不同的事:「两张票」≠「三张票」
const NUM_RE = /\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万亿半]+/g;
const numsOf = (s) => (s.match(NUM_RE) || []).join(',');

function isDup(a, b) {
    if (a.num !== b.num && a.num && b.num) return false;
    const contains = a.n.length >= 4 && b.n.length >= 4 && (a.n.includes(b.n) || b.n.includes(a.n));
    if (a.n === b.n || contains) return true;
    if (a.k === '台词' || b.k === '台词') return false;
    const sameKind = a.k === b.k || (NUMERIC_KINDS.has(a.k) && NUMERIC_KINDS.has(b.k));
    if (!sameKind) return false;
    // key 重叠只对约定、称呼算重复(同一约定被重申、称呼被更新);物品同名常是不同事件(得到/使用/送出),不能并
    // key 有别名时,任意一对别名互相包含就算重叠
    if (KEY_KINDS.has(a.k) && a.k === b.k && a.keys.some(x => b.keys.some(y => Math.min(x.length, y.length) >= 2 && (x.includes(y) || y.includes(x))))) return true;
    return jaccard(a.g, b.g) >= 0.6;
}

/**
 * anchors 按来源顺序(旧→新)。返回 { [被合并的 id]: 结果 },调用方并进 retired。
 * keptOf 给了对象就记下 { [被合并的 id]: 保留的那条 id },调用方据此挪现状。
 */
export function dedupeAnchors(anchors, keptOf = null) {
    const items = anchors.map(a => { const n = normT(a.t); return { a, k: a.k, keys: keysOf(a).map(normT).filter(Boolean), n, g: bigrams(n), num: numsOf(n) }; });
    const kept = [];
    const drop = {};
    for (let i = items.length - 1; i >= 0; i--) { // 从新到旧
        const it = items[i];
        if (!it.n) { kept.push(it); continue; }
        const hit = kept.find(k => k.n && isDup(it, k));
        if (!hit) { kept.push(it); continue; }
        const bothItems = it.k === ITEM_KIND && hit.k === ITEM_KIND && !!it.a.d !== !!hit.a.d;
        const fuller = bothItems ? !!it.a.d
            : it.n.length > hit.n.length && (it.n.includes(hit.n) || (it.k === '约定' && hit.k === '约定'));
        if (fuller) { // 旧的包含新的(或同一约定旧的写得更全、旧的物品带来历):换成保留旧的
            drop[hit.a.id] = `与「${it.a.t.slice(0, 30)}」重复,已合并`;
            if (keptOf) keptOf[hit.a.id] = it.a.id;
            kept[kept.indexOf(hit)] = it;
        } else {
            drop[it.a.id] = `与「${hit.a.t.slice(0, 30)}」重复,已合并`;
            if (keptOf) keptOf[it.a.id] = hit.a.id;
        }
    }
    return drop;
}

// ── 物品现状(itemNow) ──

/** 模型的 items → [{ id, now, at, merge }],格式不对的丢掉(id 是否合法由 applyItems 对着锚点判断)。 */
export function normalizeItems(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const it of raw) {
        const id = String(it?.id ?? '').trim();
        if (!id) continue;
        const now = String(it?.now ?? '').replace(/\s+/g, ' ').trim().slice(0, ITEM_NOW_MAX);
        const at = Number.isInteger(Number(it?.at)) && it?.at !== null && it?.at !== '' ? Number(it.at) : null;
        const merge = Array.isArray(it?.merge) ? it.merge.map(x => String(x ?? '').trim()).filter(Boolean) : [];
        out.push({ id, now, at, merge });
    }
    return out;
}

/**
 * 应用模型的 items(纯函数)。anchors = 提交前预演的生效锚点(已去掉 resolved 撤下的),按来源顺序(旧→新)。
 * 只认其中 k === '物品' 的 id;合并时主条优先取最早的、带来历 d 的那条,其余并入 retired 候选。
 * atOk(n) 判断现状楼号是否合法,不合法则 at 置空、现状文字保留。
 * 返回 { itemNow: 新表, merged: { [被并入的 id]: 结果 } }。
 */
export function applyItems(rawItems, anchors, oldItemNow, atOk = () => true) {
    const itemNow = {};
    for (const [id, v] of Object.entries(oldItemNow || {})) if (v && typeof v === 'object') itemNow[id] = { t: String(v.t ?? ''), at: v.at ?? null };
    const merged = {};
    const order = new Map();
    const byId = new Map();
    anchors.forEach((a, i) => { if (a.k === ITEM_KIND) { byId.set(a.id, a); order.set(a.id, i); } });
    for (const it of normalizeItems(rawItems)) {
        if (!byId.has(it.id) || merged[it.id]) continue;
        const group = [it.id];
        for (const m of it.merge) if (byId.has(m) && !merged[m] && !group.includes(m)) group.push(m);
        const withD = group.filter(id => byId.get(id).d).sort((x, y) => order.get(x) - order.get(y));
        const primary = withD.length ? withD[0] : it.id;
        const others = group.filter(id => id !== primary);
        for (const o of others) merged[o] = `并入「${byId.get(primary).t.slice(0, 30)}」`;
        if (it.now) {
            itemNow[primary] = { t: it.now, at: it.at !== null && atOk(it.at) ? it.at : null };
        } else if (!itemNow[primary]) { // 这次没给现状:继承被并入的那条里最新的
            const from = others.filter(o => itemNow[o]).sort((x, y) => order.get(y) - order.get(x))[0];
            if (from) itemNow[primary] = itemNow[from];
        }
        for (const o of others) delete itemNow[o];
    }
    return { itemNow, merged };
}

// ── 版本链 ──

/** 链里第一个吞掉 capId 的版本下标;不在链里返回 -1。 */
export function versionIndexOf(data, capId) {
    const vs = data?.versions || [];
    for (let j = 0; j < vs.length; j++) if (vs[j].foldedIds?.includes(capId)) return j;
    return -1;
}

/** 链里所有版本吞掉的札记 id(这些札记保留 text,也不参与占位合并)。 */
export function protectedIds(data) {
    const s = new Set();
    for (const v of data?.versions || []) for (const id of v.foldedIds || []) s.add(id);
    return s;
}

/**
 * 回退到第 j 版之前:memory = versions[j].before;j 到最新这几版吞掉的札记恢复成未折叠(goneIds 里的直接移除);
 * versions 截到 j 之前。返回 { restored, removed }。
 */
export function rollbackVersions(data, j, goneIds = new Set()) {
    const vs = data.versions;
    const byId = new Map(data.capsules.map(c => [c.id, c]));
    const out = { restored: 0, removed: 0 };
    for (let k = j; k < vs.length; k++) {
        for (const id of vs[k].foldedIds || []) {
            const cap = byId.get(id);
            if (!cap) continue;
            if (goneIds.has(id)) { data.capsules.splice(data.capsules.indexOf(cap), 1); byId.delete(id); out.removed++; continue; }
            if (cap.folded) { cap.folded = false; out.restored++; }
        }
    }
    data.memory = vs[j].before || null;
    vs.length = j;
    if (data.memory) rebuildText(data);
    return out;
}

// ── 旧版迁移 ──

export const DATA_VERSION = 2;

/** v1 → v2 的纯变换(在副本上做,成功后由调用方一次性写回)。 */
function migrateV1(d) {
    // 先严格校验:结构不对就整个放弃(调用方保留原数据),不要「宽容」成空数据
    if (!Array.isArray(d.capsules) || !d.capsules.every(c => c && typeof c === 'object' && typeof c.id === 'string')) throw new Error('capsules 结构异常');
    if (!Array.isArray(d.hiddenIds)) throw new Error('hiddenIds 结构异常');
    const nd = { ...d };
    nd.capsules = d.capsules.map(c => ({ ...c, points: Array.isArray(c.points) ? c.points : [] }));
    const byId = new Map(nd.capsules.map(c => [c.id, c]));
    const toMem = (m) => {
        if (!m || typeof m.text !== 'string' || !m.text.trim()) return null;
        const sections = sectionsFromText(m.text);
        const mem = { sections, retired: {}, text: '', tokens: m.tokens || 0, ts: m.ts || 0 };
        mem.text = composeMemory(sections, '');
        return mem;
    };
    nd.memory = toMem(d.memory);
    nd.versions = [];
    const prev = d.memoryPrev;
    if (prev && typeof prev === 'object') {
        const ids = (prev.undo?.ids || []).filter(id => byId.has(id));
        // v1 折叠时把正文挪进了 undo.texts;新结构要求链里的札记保留 text,迁移时放回去
        for (const id of ids) {
            const saved = prev.undo?.texts?.[id];
            const cap = byId.get(id);
            if (saved && cap && !cap.text) { cap.title = saved.title ?? cap.title; cap.text = saved.text || ''; cap.tokens = saved.tokens || 0; }
        }
        nd.versions.push({ ts: prev.ts || Date.now(), before: toMem(prev), foldedIds: ids });
    }
    delete nd.memoryPrev;
    nd.v = 2;
    return nd;
}

const failedMigration = new WeakSet();

/**
 * 把任意旧版数据对象原地升到当前版本。成功返回 true(含已是最新);
 * 失败(变换抛错、结果校验不过、版本比本插件还新)返回 false,原对象一个字节都不动,并在控制台报警。
 */
export function migrateData(d) {
    if (!d || typeof d !== 'object') return false;
    if (d.v === DATA_VERSION) return true;
    if (failedMigration.has(d)) return false;
    try {
        if (!(d.v >= 1 && d.v < DATA_VERSION)) throw new Error(`无法识别的数据版本 ${d.v}(本插件支持到 ${DATA_VERSION})`);
        let nd = JSON.parse(JSON.stringify(d)); // 在副本上做:中途出错原数据完整保留
        if (nd.v === 1) nd = migrateV1(nd);
        if (!Array.isArray(nd.capsules) || !Array.isArray(nd.versions) || !Array.isArray(nd.hiddenIds)) {
            throw new Error('迁移结果结构不完整');
        }
        for (const k of Object.keys(d)) delete d[k];
        Object.assign(d, nd);
        return true;
    } catch (err) {
        failedMigration.add(d);
        console.error('[Mnemosyne] 旧版数据迁移失败,已保留原数据(本聊天暂不记录;请勿清除,联系作者)', err);
        return false;
    }
}
