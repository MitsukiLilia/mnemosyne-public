// 面板:Shadow DOM 隔离,手机优先(宽 ≤ 480 全屏,桌面居中浮窗)。五页:首页 / 札记 / 伏笔 / 长期记忆 / 设置。
// 面板关着时不渲染、不订阅 DOM、不跑任何更新;状态变化通过 bus 订阅,开着才重绘(rAF 合并)。

import { beginEvent, peekData, resolveCapsule, scheduleSave, summary } from '../core/state.js';
import { DUP_RE, activeAnchors, alertsOf, asText, composeMemory, dayDiff, estimateTokens, factsOf, normalizeDate, pruneAlerts, retiredAnchors, sectionsFromText } from '../core/memory.js';
import { addFacts, adoptAlertDate, alertFloorNo, dismissAlert, editFact, fixesOf, removeFact } from '../core/facts.js';
import { getSettings, saveSettings, currentPresetName, effectiveRecordLang, DEFAULT_SETTINGS } from '../core/settings.js';
import { pushNotice, status, subscribe } from '../core/bus.js';
import { checkFactsExclusive, clearChatData, clearSkipped, countPending, foldNowExclusive, kick, rewriteCapsule, scanTextFixExclusive, setSource, skippedList, startBackfill, stopBackfill, tidyAnchorsExclusive } from '../core/recorder.js';
import { applyTextFix, fixesForFact, oneLine, planTextFix, skipTextFix, stopTextFix, textEditsOf, textFixFloor, textFixOf, textFixTargets, undoTextFix, unskipTextFix } from '../core/textfix.js';
import { editableMemoryText, restoreAnchor, retireAnchor, saveMemoryText, undoFold, undoableCount, unfoldedTokens } from '../core/fold.js';
import { reconcile, restoreAll } from '../core/hide.js';
import { PART_KEYS, factsBlockText, injectStats, latestCapNow, refreshInject } from '../core/inject.js';
import {
    closeThread, closedThreads, confirmThread, denyThread, dropThread, isSetAside, isThreadKind, threadRanked, openThreads, pendingAskCount, reopenThread, setThreadLit, setThreadSoonOff,
    splitIdleThreads, THREAD_KINDS, THREAD_LIT_MAX, threadActivity, threadExcerpts, threadFloor,
} from '../core/threads.js';
import { detectCandidates, isNameOk, sourceLabel, sourceOf } from '../core/extract.js';
import { parsePeople, presentLine } from '../core/people.js';
import { chapterViews } from '../core/chapters.js';
import { fetchCustomApiModels } from '../core/llm.js';
import { parseExcludeTags, textPurificationDegraded } from '../core/purify.js';
import { POINT_KINDS, SECTION_KEYS, SECTION_TITLES } from '../core/prompts.js';
import { jumpToFloor } from '../core/jump.js';
import { clearSearchCache, parseQuery, searchCapsules, searchChat } from '../core/search.js';
import * as I from './icons.js';

const CSS_URL = new URL('./panel.css', import.meta.url).href;

export const panelStats = { renders: 0 };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nl2br = (s) => esc(s).replace(/\n/g, '<br>');
const fmtTime = (ts) => {
    if (!ts) return '';
    try { return new Date(ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
};
const fmtNum = (n) => (n >= 10000 ? (n / 1000).toFixed(1) + 'k' : String(n));

// 共用装饰件:分隔线(日间双线+蝴蝶结 / 夜间细线+蝴蝶结+四芒星)、节标题(日间居中+叶饰 / 夜间靠左+下划线)、点线
const divider = () => `<div class="mn-div" aria-hidden="true"><i class="mn-div-l"></i><span class="mn-div-mid">${I.DECO_BOW}<span class="mn-div-star">${I.DECO_SPARK}</span></span><i class="mn-div-r"></i></div>`;
const secHead = (t, extra = '') => `<div class="mn-sec-h"><i></i><h3>${esc(t)}</h3><i></i>${extra}</div><div class="mn-sec-rule" aria-hidden="true"><i></i>${I.DECO_SPARK}<i></i></div>`;
const pageHead = (title, sub, extra = '') => `<div class="mn-page-head"><h2>${esc(title)}</h2><span class="mn-page-sub">${sub}</span>${extra}</div>`;
const dots = '<i class="mn-dots" aria-hidden="true"></i>';
const pearl = '<span class="mn-pearl" aria-hidden="true"></span>';

// ── 可点的楼号 ──
// 楼号渲染成小按钮,点了跳到那一楼(data-floor 是 0 起的楼层下标;范围整个是一个按钮,跳到起始楼)。
// 面板里写出来的楼号一律从 1 起:「第 N 楼」和长期记忆里的「#N」是同一套数,下标 = N - 1。
const floorBtn = (index, label) => `<button class="mn-floor" data-action="jump" data-floor="${Number(index)}">${esc(label)}</button>`;
/** 同上,跳到之后尽力把含 find 的那一处放到屏幕中间(原文修正的条目用:find 是那一句原文)。 */
const floorBtnFind = (index, label, find, cls = 'mn-floor') => `<button class="${cls}" data-action="jump" data-floor="${Number(index)}" data-find="${esc(find)}">${esc(label)}</button>`;
const rangeLabel = (fi, ti) => (fi === ti ? `第 ${fi + 1} 楼` : `第 ${fi + 1}–${ti + 1} 楼`);
/** 「#12」「#12–14」这样的标签 → 按钮;认不出数字就照原样输出文字。 */
const hashBtn = (label) => { const m = String(label || '').match(/#(\d+)/); return m ? floorBtn(Number(m[1]) - 1, label) : esc(label); };
/**
 * 一段文字里的「#数字」「#数字–数字」转成按钮,其余部分照常转义。只用于展示,编辑框和存档不经过这里。
 * 前面紧挨着字母、数字或 & 的不算楼号(颜色值、实体之类)。
 */
const FLOOR_REF_RE = /#(\d{1,6})(?:\s*[–—~-]\s*#?(\d{1,6}))?/g;
function linkFloors(text, br = false) {
    const src = String(text ?? '');
    const plain = (t) => (br ? nl2br(t) : esc(t));
    let out = '', last = 0;
    for (const m of src.matchAll(FLOOR_REF_RE)) {
        if (m.index > 0 && /[A-Za-z0-9&]/.test(src[m.index - 1])) continue;
        out += plain(src.slice(last, m.index)) + floorBtn(Number(m[1]) - 1, m[0]);
        last = m.index + m[0].length;
    }
    return out + plain(src.slice(last));
}

const SEARCH_PAGE = 50;   // 结果先显示这么多楼
const SNIPPETS_SHOWN = 3; // 每楼先显示这么多条摘录
const NOTE_HITS_SHOWN = 8;
const newSearch = () => ({ open: false, q: '', results: null, total: 0, noteHits: [], desc: false, all: false, cards: new Set(), last: null, busy: false, seq: 0, backTop: 0 });
// 「原文修正」视图的状态:查的是哪条事实、报过数还没点「开始」的那份计划、各条建议句里用户正在改的字。清单本身在聊天数据里(data.textFix)。
const newTextFix = () => ({ open: false, fact: '', plan: null, drafts: new Map(), backTop: 0 });

const TABS = [
    { id: 'home', label: '首页', icon: I.ICON_HOME },
    { id: 'capsules', label: '札记', icon: I.ICON_NOTE },
    { id: 'threads', label: '伏笔', icon: I.ICON_THREAD },
    { id: 'memory', label: '长期记忆', icon: I.ICON_BOOK },
    { id: 'settings', label: '设置', icon: I.ICON_GEAR },
];

export function createPanel({ getCtx, onSettingsChanged }) {
    let host = null, shadow = null, root = null, body = null, mql = null, unsub = null;
    let page = 'home';
    let raf = 0;
    let pendingTop = null; // 下一次重绘后主区域要滚到的位置(进出搜索视图、重新打开面板时用)
    let closedTop = null;  // 面板收起时主区域的滚动位置
    const ui = {
        expanded: new Set(), editingCap: null, confirmDel: null, confirmRestore: false, confirmClear: false,
        // 长期记忆页:同一时间只编辑一节(editingSec = 节的键),和「不会变的事实」的编辑互斥;secDraft 保住重绘时正在改的文字
        editingSec: null, secDraft: '', secFocus: false, peopleOpen: new Set(), peopleIdleOpen: false,
        // 伏笔页:看的是哪一组、展开了哪几条、久未提起的组开没开、收好的显示到第几条(都只在内存里,不进聊天数据)
        thView: 'open', thOpen: new Set(), thKind: '', thIdleOpen: false, thAsideOpen: false, thLimit: 20,
        // 事实块一条一条操作:factEdit / factDel = 正在改、正在确认删除的那一条的文字(没有就是 null),同一时间只改一条;
        // factAdd = 最下面输入框里的字(从提醒、锚点钉过来的也先放在这里,用户自己点「添加」)
        factEdit: null, factDraft: '', factEditFocus: false, factDel: null, factAdd: '', factsHint: '', factsFocus: false, alertsOpen: false, fixesOpen: false, teditsOpen: false,
        search: newSearch(), // 聊天搜索:全在内存里,面板收起再打开原样还在,切换聊天时清空
        tf: newTextFix(),
        capLimit: 30, memOpen: new Set(), anchorOpen: new Set(), anchorLimits: {}, retiredOpen: false, srcOpen: false, injOpen: false, scan: null, tagScan: null, models: { loading: false, list: [], error: '' }, toast: '',
    };

    const ctx = () => getCtx();

    // ── 主题 ──
    function resolveTheme(s) {
        if (s.theme === 'day' || s.theme === 'night') return s.theme;
        try { return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'night' : 'day'; } catch { return 'day'; }
    }

    // ── 页面 ──
    function head(c) {
        return `<header class="mn-head">
            <div class="mn-head-ribbon" aria-hidden="true"></div>
            <div class="mn-head-top">
                <span class="mn-head-side">${I.DECO_SPARK}</span>
                <h1 class="mn-title">Mnemosyne</h1>
                <button class="mn-icon-btn mn-head-search" data-action="search-open" aria-label="搜索当前聊天" title="搜索当前聊天">${I.ICON_SEARCH}</button>
                <button class="mn-icon-btn" data-action="close" aria-label="关闭">${I.ICON_CLOSE}</button>
            </div>
            <div class="mn-head-orn">${I.DECO_FLOURISH}<span class="mn-bow-wrap">${I.DECO_BOW}</span></div>
            <div class="mn-head-lace">${I.laceEdge()}</div>
        </header>`;
    }

    function statCard(c) {
        const sm = summary(c);
        const lastTok = injectStats.last ? fmtNum(injectStats.last.tokens) : '—';
        return `<section class="mn-stats">
            <div class="mn-stat"><div class="mn-stat-num">${sm.coveredTo >= 0 ? sm.coveredTo + 1 : 0}</div><div class="mn-stat-label">已记录到第几楼</div></div>
            <div class="mn-stat"><div class="mn-stat-num">${sm.capsules}</div><div class="mn-stat-label">札记数</div></div>
            <div class="mn-stat"><div class="mn-stat-num">${lastTok}</div><div class="mn-stat-label">上次注入</div></div>
            <div class="mn-stat"><div class="mn-stat-num">${sm.hidden}</div><div class="mn-stat-label">已隐藏楼层</div></div>
            <span class="mn-stats-spark">${I.DECO_SPARK}</span>
            <i class="mn-corner l" aria-hidden="true"></i><i class="mn-corner r" aria-hidden="true"></i>
        </section>`;
    }

    function switchHtml(action, on, label) {
        return `<button class="mn-switch${on ? ' on' : ''}" role="switch" aria-checked="${on}" aria-label="${esc(label)}" data-action="${action}"><span></span></button>`;
    }

    // ── 摘要来源(每个聊天各自的设置) ──
    function candRow(kind, val, label, preview, cur, curFore) {
        const isCur = cur === val;
        return `<div class="mn-cand${isCur ? ' on' : ''}"><div class="mn-cand-main"><span class="mn-cand-name">${esc(label)}</span><span class="mn-cand-pre">${esc(preview || '(无内容)')}</span></div>
            <div class="mn-cand-btns"><button class="mn-btn mn-btn-sm${isCur ? ' mn-btn-primary' : ''}" data-action="pick-sum" data-kind="${kind}" data-val="${esc(val)}">${isCur ? '当前摘要' : '设为摘要'}</button>
            ${kind === 'tag' ? `<button class="mn-btn mn-btn-sm${curFore === val ? ' mn-btn-primary' : ''}" data-action="pick-fore" data-val="${esc(val)}">${curFore === val ? '当前伏笔' : '设为伏笔'}</button>` : ''}</div></div>`;
    }

    function sourceCard(c, src) {
        const extract = src.mode === 'extract';
        let html = `<section class="mn-blk mn-src"><button class="mn-lead mn-src-head" data-action="toggle-src" aria-expanded="${ui.srcOpen}">
            <span class="mn-lead-ico">${I.ICON_PEN}</span>${pearl}<span class="mn-lead-label">摘要来源</span><span class="mn-lead-sep">·</span><span class="mn-lead-val mn-lead-val-l">${esc(sourceLabel(src))}${extract && src.foreshadowTag ? `,伏笔:${esc(src.foreshadowTag)}` : ''}</span>${dots}
            <span class="mn-chev${ui.srcOpen ? ' down' : ''}">${I.ICON_CHEVRON}</span></button>`;
        if (ui.srcOpen) {
            html += `<div class="mn-src-body">
                <div class="mn-models"><button class="mn-model${extract ? '' : ' on'}" data-action="src-mode" data-mode="llm">自己写</button><button class="mn-model${extract ? ' on' : ''}" data-action="src-mode" data-mode="extract">从楼层提取</button></div>
                <p class="mn-hint">${extract ? '每一轮直接取 AI 楼里的摘要,不花 token;取不到的轮仍由模型补记。设置只对这个聊天生效。' : '由模型把每一轮写成记录(默认)。'}</p>`;
            if (extract) {
                html += `<div class="mn-src-form">
                    <select class="mn-input" data-src="ruleType"><option value="tag" ${src.rule.type === 'tag' ? 'selected' : ''}>标签</option><option value="details" ${src.rule.type === 'details' ? 'selected' : ''}>折叠块标题</option></select>
                    <input class="mn-input" type="text" data-src="ruleValue" value="${esc(src.rule.type === 'details' ? src.rule.title : src.rule.tag)}" placeholder="标签名或折叠块标题" spellcheck="false">
                    <input class="mn-input" type="text" data-src="fore" value="${esc(src.foreshadowTag)}" placeholder="伏笔标签(可留空)" spellcheck="false">
                    <button class="mn-btn mn-btn-primary" data-action="src-apply">应用</button></div>`;
            }
            html += `<div class="mn-btn-row"><button class="mn-btn" data-action="src-detect">${I.ICON_REFRESH}<span>检测最新一楼的标签</span></button></div>`;
            const sc = ui.scan;
            if (sc) {
                if (sc.floor < 0) html += '<p class="mn-hint">没有可检测的 AI 楼。</p>';
                else if (!sc.tags.length && !sc.details.length) html += `<p class="mn-hint">第 ${sc.floor + 1} 楼里没有标签。</p>`;
                else {
                    html += `<p class="mn-hint">第 ${sc.floor + 1} 楼里出现的标签:</p><div class="mn-cands">`;
                    const curTag = src.rule.type === 'tag' ? src.rule.tag : null, curDet = src.rule.type === 'details' ? src.rule.title : null;
                    for (const d of sc.details) html += candRow('details', d.title, `折叠块:${d.title}`, d.preview, extract ? curDet : null, '');
                    for (const t of sc.tags) html += candRow('tag', t.tag, `<${t.tag}>`, t.preview, extract ? curTag : null, src.foreshadowTag);
                    html += '</div>';
                }
            }
            html += '</div>';
        }
        return html + '</section>';
    }

    // ── 注入透明:上次注入多少 token、各部分占比、明细 ──
    const PART_LABEL = { facts: '事实', prelude: '前情', people: '人物', now: '现状', timeline: '时间线', open: '未结', threads: '伏笔', anchors: '锚点', recall: '旧记录', recent: '近期记录' };
    const WHY_LABEL = { recent: '最近没提到', budget: '预算裁剪', keyless: '没有关键词' };
    function injectCard(c, s) {
        const st = injectStats.last;
        if (!st) return `<section class="mn-blk mn-inj"><div class="mn-lead"><span class="mn-lead-ico">${I.ICON_FOLD}</span>${pearl}<span class="mn-lead-label">注入</span>${dots}<span class="mn-lead-val">还没有注入过</span></div></section>`;
        const warn = st.tokens > Number(s.injectWarnTokens);
        const total = Math.max(1, st.tokens);
        let html = `<section class="mn-blk mn-inj${warn ? ' mn-inj-warn' : ''}"><button class="mn-src-head mn-inj-head" data-action="toggle-inj" aria-expanded="${ui.injOpen}">
            <span class="mn-lead"><span class="mn-lead-ico">${I.ICON_FOLD}</span>${pearl}<span class="mn-lead-label">上次注入</span>${dots}<span class="mn-lead-val">约 ${st.tokens} token</span><span class="mn-chev${ui.injOpen ? ' down' : ''}">${I.ICON_CHEVRON}</span></span>
            <span class="mn-seg-bar">${PART_KEYS.filter(k => st.parts[k] > 0).map(k => `<span class="mn-seg" data-k="${k}" style="width:${(st.parts[k] / total * 100).toFixed(1)}%"></span>`).join('')}</span>
            <span class="mn-seg-legend">${PART_KEYS.filter(k => st.parts[k] > 0).map(k => `<span class="mn-seg-item"><i data-k="${k}"></i>${PART_LABEL[k]} ${Math.round(st.parts[k] / total * 100)}%</span>`).join('')}</span></button>`;
        if (warn) html += `<p class="mn-inj-note">${I.ICON_WARN}<span>注入偏长,模型可能分心;可以撤下不需要的锚点或手动精简长期记忆。</span></p>`;
        if (ui.injOpen) {
            const byId = new Map(activeAnchors(peekData(c)).map(a => [a.id, a]));
            const capById = new Map(peekData(c)?.capsules.map(x => [x.id, x]) || []);
            const recallTitle = (id) => capById.get(id)?.title || '(无标题)';
            // 楼号按札记现在的位置算(注入之后删过楼的话,当时记下的数字可能已经偏了);札记不在了就只显示当时的文字
            const recallRange = (r) => { const cap = capById.get(r.id); return cap ? anchorRangeHtml(c, cap) : esc(r.range || ''); };
            const anchorLineOf = (id) => { const a = byId.get(id); return a ? `${a.k}:${a.t}` : id; };
            html += `<div class="mn-src-body"><p class="mn-hint">注入的人物(${st.peopleIn.length}):${st.peopleIn.length ? esc(st.peopleIn.join('、')) : '无'}${st.peopleOut ? `,另有 ${st.peopleOut} 人没提到、未注入` : ''}</p>
                <p class="mn-hint">注入的锚点(${st.anchorsIn.length}):</p>${st.anchorsIn.slice(0, 40).map(id => `<div class="mn-inj-line">${esc(anchorLineOf(id))}</div>`).join('') || '<div class="mn-inj-line">无</div>'}
                ${st.anchorsIn.length > 40 ? `<div class="mn-inj-line">……还有 ${st.anchorsIn.length - 40} 条</div>` : ''}
                <p class="mn-hint">被筛掉的锚点(${st.anchorsOut.length}):</p>${st.anchorsOut.slice(0, 40).map(o => `<div class="mn-inj-line"><b>${WHY_LABEL[o.why] || o.why}</b> ${esc(anchorLineOf(o.id))}</div>`).join('') || '<div class="mn-inj-line">无</div>'}
                ${st.anchorsOut.length > 40 ? `<div class="mn-inj-line">……还有 ${st.anchorsOut.length - 40} 条</div>` : ''}
                <p class="mn-hint">召回的旧记录(${(st.recall || []).length}):</p>${(st.recall || []).map(r => `<div class="mn-inj-line"><b>${recallRange(r)}</b> ${esc(recallTitle(r.id))}<span class="mn-anchor-meta mn-inj-why">命中:${esc(r.hits.join('、'))}${r.excerpt ? `·附原文 ${r.excerpt} 字` : ''}</span></div>`).join('') || '<div class="mn-inj-line">无</div>'}</div>`;
        }
        return html + '</section>';
    }

    // ── 不一致提醒:接在失败条后面;超过 3 条只显示最新 3 条,下面「还有 N 条」展开 ──
    const ALERT_SHOW = 3;
    function alertRow(c, a) {
        const no = alertFloorNo(c, a);
        const at = no ? floorBtn(no - 1, `第 ${no} 楼`) : '';
        const link = (action, label, icon = '') => `<button class="mn-link" data-action="${action}" data-id="${esc(a.id)}">${icon}<span>${label}</span></button>`;
        let title, lines, links, small;
        if (a.kind === 'date') {
            title = `${at ? at + '写' : '这一楼写'}的日期比之前早`;
            lines = `<p>记录沿用的:${esc(a.was || '(空)')}</p><p>这一楼写的:${esc(a.now)}</p>`;
            links = link('alert-date', '改用这一楼的日期', I.ICON_CHECK) + link('alert-dismiss', '不用管');
            small = '之后新写的札记会从这个日期接着算;已经写好的可以在札记页里手动改日期。';
        } else {
            title = `${at ? at + ':' : ''}${esc(a.about)}的写法和记下的不一样`;
            lines = `<p>记下的:${esc(a.was)}</p><p>这一楼:${esc(a.now)}</p>`;
            links = (a.kind === 'fact' ? '' : link('alert-pin-was', '钉住记下的', I.ICON_PIN))
                + link('alert-pin-now', a.kind === 'fact' ? '改用这一楼的' : '钉住这一楼的', I.ICON_PIN) + link('alert-dismiss', '不用管');
            small = '正文写错了的话,可以回到这一楼改掉。钉住之后,模型以后都按钉住的说法写。';
        }
        return `<div class="mn-note mn-note-alert" data-alert="${esc(a.kind)}"><span class="mn-note-ico">${I.ICON_WARN}</span><div class="mn-note-body"><b>${title}</b>${lines}<div class="mn-links mn-links-wrap">${links}</div><small>${small}</small></div></div>`;
    }
    function alertsBlock(c, data) {
        const all = alertsOf(data).slice().reverse(); // 最新的在前
        if (!all.length) return '';
        const shown = ui.alertsOpen ? all : all.slice(0, ALERT_SHOW);
        let html = shown.map(a => alertRow(c, a)).join('');
        if (all.length > ALERT_SHOW) {
            html += `<button class="mn-link mn-link-l mn-alerts-more" data-action="alerts-more" aria-expanded="${ui.alertsOpen}"><span>${ui.alertsOpen ? '收起' : `还有 ${all.length - ALERT_SHOW} 条`}</span><span class="mn-chev${ui.alertsOpen ? ' down' : ''}">${I.ICON_CHEVRON}</span></button>`;
        }
        return `<div class="mn-notes mn-notes-alert">${html}</div>`;
    }

    function homePage(c, s) {
        const bf = status.backfill;
        const data = peekData(c);
        const failed = data?.backfill?.failedAt != null && !bf.running && status.error;
        let pending = 0;
        try { pending = countPending(c); } catch { /* 无聊天时忽略 */ }
        let bigLabel = '补建历史', bigIcon = I.ICON_REFRESH, bigAction = 'backfill';
        if (bf.running) { bigLabel = bf.stopRequested ? '正在停止……' : '停止补建'; bigIcon = I.ICON_STOP; bigAction = 'stop'; }
        else if (failed || (bf.done > 0 && !bf.finished && pending > 0)) { bigLabel = '继续补建'; bigIcon = I.ICON_PLAY; }
        const total = Math.max(bf.batches, 1);
        const pct = bf.running || bf.done ? Math.min(100, Math.round(((bf.running ? bf.batch - 1 : bf.done) / total) * 100)) : 0;
        let progText = bf.running
            ? `第 ${bf.batch} / ${bf.batches} 批,已覆盖到第 ${Math.max(0, bf.coveredTo + 1)} 楼`
            : (pending > 0 ? `还有 ${pending} 轮未记录` : '所有已移出保留区的楼层都已记录');

        const src = sourceOf(data);
        if (src.mode === 'extract' && (status.extract.extracted || status.extract.llm)) {
            progText += ` · 本次提取了 ${status.extract.extracted} 轮,用 LLM 补记了 ${status.extract.llm} 轮`;
        }

        const noteRow = (kind, ico, main, small = '', extra = '') => `<div class="mn-note${kind ? ' mn-note-' + kind : ''}"><span class="mn-note-ico">${ico}</span><div class="mn-note-body">${main}${small ? `<small>${small}</small>` : ''}${extra}</div></div>`;
        // 失败相关的条目(记录失败、折叠失败、被模型拒绝)单独一组,放在统计卡正下方:出了事一打开就看得到
        let fails = '';
        if (status.error) {
            const tip = status.error.truncated === 'maybe'
                ? `点「${failed ? '继续补建' : '补建历史'}」或等下一条消息再试一次`
                : status.error.truncated
                ? '调高「设置 → 生成模型」里的单次输出上限,再点「补建历史」'
                : `修好连接后点「${failed ? '继续补建' : '补建历史'}」或等下一条消息再试`;
            fails += noteRow('err', I.ICON_WARN, `<b>最近一次记录失败</b><p>${esc(status.error.msg)}</p>`, `${fmtTime(status.error.ts)} · ${tip}`);
        }
        const fe = status.foldError;
        if (fe) {
            const tip = (fe.truncated === 'maybe'
                ? '可以点「立即折叠」再试一次'
                : fe.truncated
                ? '调高「设置 → 生成模型」里的单次输出上限,再点「立即折叠」'
                : '可以点「立即折叠」重试;反复出现的话换一个生成模型')
                + (fe.paused ? ' · 已连续失败 2 次,自动折叠暂停,点「立即折叠」或改设置后恢复' : '');
            const canFold = !status.busy && !!data?.capsules.some(x => !x.folded);
            fails += noteRow('err', I.ICON_WARN, `<b>长期记忆折叠失败</b><p>${esc(fe.msg)}</p>`, `${fmtTime(fe.ts)} · ${tip}`,
                `<div class="mn-links"><button class="mn-link" data-action="fold-now" ${canFold ? '' : 'disabled'}>${I.ICON_FOLD}<span>立即折叠</span></button></div>`);
        }
        let notes = '';
        const skipped = skippedList(c);
        if (skipped.length) {
            const ranges = skipped.slice(0, 6).map(it => it.fi === it.ti ? `第 ${it.fi + 1} 楼` : `第 ${it.fi + 1}–${it.ti + 1} 楼`).join('、') + (skipped.length > 6 ? ` 等 ${skipped.length} 处` : '');
            fails += noteRow('err', I.ICON_WARN, `<b>有 ${skipped.length} 轮被模型拒绝,没有记录</b><p>${esc(ranges)}。这些楼不会被隐藏,主模型仍能看到原文;可以手动写进长期记忆,或换个模型后重试。</p>`, esc(skipped[skipped.length - 1].reason), `<div class="mn-links"><button class="mn-link" data-action="retry-skipped">${I.ICON_REFRESH}<span>清除标记并重试</span></button></div>`);
        }
        const hiddenNow = data?.hiddenIds?.length || 0;
        if (!s.enabled && hiddenNow) {
            notes += noteRow('err', I.ICON_WARN, `<b>插件已关闭,但还有 ${hiddenNow} 楼处于隐藏状态</b><p>模型现在看不到这些楼,也看不到记忆。只是临时关一下可以不管;打算长期关闭的话,点下面的「恢复全部隐藏」。</p>`);
        }
        if (status.backlog > 0 && !bf.running) {
            notes += noteRow('', I.ICON_BOOK, `<p>有 ${status.backlog} 轮旧对话还没有记录,自动记录不会一次处理这么多,请用下面的「补建历史」。</p>`);
        }
        if (textPurificationDegraded) {
            notes += noteRow('', I.ICON_WARN, `<p>正文提纯已降级:预设正则没有生效。可在设置里用「额外剔除的标签」兜底。</p>`);
        }
        for (const n of status.notices.slice(0, 3)) {
            notes += noteRow('', I.ICON_CHECK, `<p>${esc(n.msg)}</p>`, fmtTime(n.ts));
        }
        if (notes) notes = `<div class="mn-notes">${notes}</div>`;
        const alerts = alertsBlock(c, data);
        if (fails) fails = `<div class="mn-notes mn-notes-fail">${fails}</div>`;

        const bigCls = `mn-big${bf.running ? ' running' : ''}`;
        const showTrack = bf.running;
        return `${statCard(c)}
        ${fails}
        ${alerts}
        ${divider()}
        ${sourceCard(c, src)}
        ${divider()}
        ${injectCard(c, s)}
        ${divider()}
        <section class="mn-blk"><div class="mn-lead"><span class="mn-lead-ico">${I.ICON_REFRESH}</span>${pearl}<span class="mn-lead-label">自动记录</span>${dots}${switchHtml('toggle-auto', s.autoRecord, '自动记录')}</div><div class="mn-row-sub">新的一轮移出最近 ${s.reserve} 层后,自动写成记录</div></section>
        ${divider()}
        <div class="mn-big-wrap"><button class="${bigCls}" data-action="${bigAction}" ${status.busy && !bf.running ? 'disabled' : ''}><span class="mn-big-ico">${bigIcon}</span><span>${bigLabel}</span></button></div>
        <div class="mn-progress">${showTrack ? `<div class="mn-progress-track"><div class="mn-progress-fill" style="width:${pct}%"></div></div>` : ''}<span class="mn-progress-text">${esc(progText)}</span></div>
        ${notes}
        <div class="mn-links"><button class="mn-link" data-action="restore-hidden">${I.ICON_EYE}<span>${ui.confirmRestore ? '再点一次确认恢复' : '恢复全部隐藏'}</span></button></div>`;
    }

    /** 札记的楼层范围:按现在的位置解析(不用存档里的旧数字),整个范围是一个按钮;解析不到时是纯文字「楼层缺失」。 */
    function capRangeHtml(c, cap) {
        const { fi, ti } = resolveCapsule(c, cap);
        return fi >= 0 ? floorBtn(fi, rangeLabel(fi, ti)) : '楼层缺失';
    }

    function capsulesPage(c, s) {
        const data = peekData(c);
        beginEvent(c);
        const caps = data ? data.capsules : [];
        const live = caps.filter(x => !x.folded);
        const folded = caps.length - live.length;
        let html = pageHead('札记', `${live.length} 则未折叠${folded ? ` · ${folded} 则已并入长期记忆` : ''}`);
        if (!live.length) {
            html += `<section class="mn-empty"><p>还没有札记。聊下去会自动记录,长聊天可以在首页点「补建历史」。</p></section>`;
            return html;
        }
        const list = live.slice().reverse().slice(0, ui.capLimit);
        for (const cap of list) {
            const open = ui.expanded.has(cap.id);
            const editing = ui.editingCap === cap.id;
            html += `<section class="mn-cap${open ? ' open' : ''}" data-cap="${esc(cap.id)}">
                <button class="mn-cap-head" data-action="toggle-cap" data-id="${esc(cap.id)}" aria-expanded="${open}">
                    <span class="mn-cap-main"><span class="mn-cap-title">${esc(cap.title || '(无标题)')}</span>
                    <span class="mn-cap-meta-slot" aria-hidden="true"></span></span>
                    <span class="mn-chev${open ? ' down' : ''}">${I.ICON_CHEVRON}</span>
                </button>
                <div class="mn-cap-meta">${capRangeHtml(c, cap)}<span> · ${Number(cap.tokens) || 0} tokens · ${fmtTime(cap.ts)}</span></div>`;
            if (open) {
                if (editing) {
                    html += `<div class="mn-cap-body"><input class="mn-input" data-edit="title" value="${esc(cap.title)}" placeholder="标题">
                        <label class="mn-field"><span class="mn-field-label">故事内日期</span><input class="mn-input" data-edit="date" value="${esc(cap.date || '')}" placeholder="如 8月19日,没有可以留空" maxlength="40" spellcheck="false"></label>
                        <textarea class="mn-textarea" data-edit="text" rows="7">${esc(cap.text)}</textarea>
                        <div class="mn-btn-row"><button class="mn-btn mn-btn-primary" data-action="save-cap" data-id="${esc(cap.id)}">保存</button><button class="mn-btn" data-action="cancel-edit">取消</button></div></div>`;
                } else {
                    const delArmed = ui.confirmDel === cap.id;
                    html += `<div class="mn-cap-body">${cap.date ? `<p class="mn-cap-date">故事内日期 · ${esc(cap.date)}</p>` : ''}<p class="mn-cap-text">${nl2br(cap.text)}</p>${cap.shifts?.length ? `<p class="mn-hint">人物变化:${esc(cap.shifts.map(x => `${x.who}——${x.t}`).join(';'))}</p>` : ''}${cap.now ? `<p class="mn-hint">现场:${nl2br(cap.now)}</p>` : ''}
                        <div class="mn-btn-row">
                            <button class="mn-btn" data-action="edit-cap" data-id="${esc(cap.id)}">${I.ICON_PEN}<span>编辑</span></button>
                            <button class="mn-btn" data-action="rewrite-cap" data-id="${esc(cap.id)}" ${status.busy ? 'disabled' : ''}>${I.ICON_REFRESH}<span>按原文重写</span></button>
                            <button class="mn-btn mn-btn-danger" data-action="delete-cap" data-id="${esc(cap.id)}">${I.ICON_TRASH}<span>${delArmed ? '确认删除' : '删除'}</span></button>
                        </div>${delArmed ? '<p class="mn-hint">删除后这几楼会取消隐藏,并按设置重新记录。</p>' : ''}</div>`;
                }
            }
            html += `</section>`;
        }
        if (live.length > list.length) html += `<button class="mn-btn mn-btn-wide" data-action="more-caps">再显示 ${Math.min(30, live.length - list.length)} 条(还剩 ${live.length - list.length})</button>`;
        return html;
    }

    function anchorRangeHtml(c, cap) {
        const { fi, ti } = resolveCapsule(c, cap);
        if (fi < 0) return '楼层缺失';
        return floorBtn(fi, fi === ti ? `#${fi + 1}` : `#${fi + 1}–${ti + 1}`);
    }

    const ANCHOR_STEP = 30;
    // 锚点块不含线(约定、伏笔、心愿):它们在伏笔页里看、点亮、收。判断用核心的 isThreadKind,别在这里另列一份类别名。
    function anchorsBlock(c, data) {
        const list = activeAnchors(data).filter(a => !isThreadKind(a.k));
        const gone = retiredAnchors(data).filter(a => !isThreadKind(a.k));
        if (!list.length && !gone.length) return '';
        let html = `<section class="mn-sec mn-anchors" data-block="anchors">${secHead('锚点')}<p class="mn-sec-sub">${list.length} 条生效 · 伏笔、约定、心愿在「伏笔」页</p>
            <p class="mn-hint">折叠时由札记的必留点汇成,润色改不动它们。推测始终注入(会标「未证实」),其余类别在相关词出现于最近几层时才注入。物品会带上来历和现状,同一件东西会被合并成一条。</p>
            <div class="mn-btn-row"><button class="mn-btn" data-action="tidy-anchors" ${status.busy || !list.length ? 'disabled' : ''}>${I.ICON_RETIRE}<span>${status.busy === 'tidy' ? '整理中……' : '整理锚点'}</span></button></div>
            <p class="mn-hint">点「整理锚点」可以让模型把已经了结的条目撤下,撤错了可以恢复,也可以用「撤销上一次折叠」整体撤回。</p>`;
        if (!list.length) html += '<p class="mn-dim">(暂无生效的锚点)</p>';
        // 按类别分组,每组默认收起;展开后每次显示 ANCHOR_STEP 条
        for (const k of POINT_KINDS) {
            const group = list.filter(a => a.k === k);
            if (!group.length) continue;
            const open = ui.anchorOpen.has(k);
            html += `<button class="mn-agroup" data-action="toggle-akind" data-kind="${esc(k)}" aria-expanded="${open}"><span class="mn-tag" data-kind="${esc(k)}">${esc(k)}</span>${dots}<span class="mn-agroup-n">${group.length} 条</span><span class="mn-chev${open ? ' down' : ''}">${I.ICON_CHEVRON}</span></button>`;
            if (!open) continue;
            const limit = ui.anchorLimits[k] || ANCHOR_STEP;
            html += '<div class="mn-agroup-body">';
            for (const a of group.slice(0, limit)) {
                const itemMeta = a.k === '物品'
                    ? `${a.d ? `<span class="mn-anchor-meta">来历 · ${esc(a.d)}</span>` : ''}${a.now?.t ? `<span class="mn-anchor-meta">现状 · ${esc(a.now.t)}${a.now.at ? ` ${hashBtn(`#${a.now.at}`)}` : ''}</span>` : ''}`
                    : '';
                html += `<div class="mn-anchor">${pearl}
                    <span class="mn-anchor-main"><span class="mn-anchor-text">${esc(a.t)}</span>${itemMeta}<span class="mn-anchor-meta">${anchorRangeHtml(c, a.cap)}${a.key ? ` · ${esc(a.key)}` : ''}</span></span>
                    <button class="mn-mini mn-mini-pin" data-action="pin-anchor" data-id="${esc(a.id)}" aria-label="钉住" title="钉住">${I.ICON_PIN}</button>
                    <button class="mn-mini" data-action="retire-anchor" data-id="${esc(a.id)}" aria-label="撤下" title="撤下">${I.ICON_RETIRE}</button></div>`;
            }
            if (group.length > limit) html += `<button class="mn-btn mn-btn-wide" data-action="more-anchors" data-kind="${esc(k)}">再显示 ${Math.min(ANCHOR_STEP, group.length - limit)} 条(还剩 ${group.length - limit})</button>`;
            html += '</div>';
        }
        if (gone.length) {
            html += `<button class="mn-link mn-link-l" data-action="toggle-retired" aria-expanded="${ui.retiredOpen}"><span>已撤下 ${gone.length} 条</span><span class="mn-chev${ui.retiredOpen ? ' down' : ''}">${I.ICON_CHEVRON}</span></button>`;
            if (ui.retiredOpen) {
                for (const a of gone.slice(0, 80)) {
                    html += `<div class="mn-anchor mn-anchor-off">${pearl}<span class="mn-tag" data-kind="${esc(a.k)}">${esc(a.k)}</span>${dots}
                        <span class="mn-anchor-main"><span class="mn-anchor-text">${esc(a.t)}</span><span class="mn-anchor-meta">${esc(a.result)}</span></span>
                        <button class="mn-linkbtn" data-action="restore-anchor" data-id="${esc(a.id)}">恢复</button></div>`;
                }
            }
        }
        return html + '</section>';
    }

    // 长的节(前情、时间线)默认收起,状态只在内存
    const COLLAPSE_LINES = 6;
    const bulletLines = (text) => String(text || '').split('\n').map(x => x.trim().replace(/^[-·•*]\s*/, '')).filter(Boolean);
    const moreLink = (key, open) => `<button class="mn-link mn-link-l" data-action="toggle-sec" data-key="${key}" aria-expanded="${open}"><span>${open ? '收起' : '展开全部'}</span></button>`;

    // 前情按篇章分开:每篇篇首一行小字楼号,篇间用虚线隔开;展开/收起作用于整节
    function preludeHtml(text, views) {
        const paras = bulletLines(text);
        const long = views.length > 1 || paras.length > 2 || text.length > 150;
        const open = ui.memOpen.has('prelude');
        const chap = ({ ch, label }) => `<div class="mn-chap">${label ? `<span class="mn-anchor-meta mn-chap-no">${hashBtn(label)}</span>` : ''}${bulletLines(ch.text).map(p => `<p>${linkFloors(p)}</p>`).join('')}</div>`;
        return `<div class="mn-prose${long && !open ? ' clamp' : ''}">${views.map(chap).join('')}</div>${long ? moreLink('prelude', open) : ''}`;
    }

    function timelineHtml(text) {
        const lines = bulletLines(text);
        const long = lines.length > COLLAPSE_LINES;
        const open = ui.memOpen.has('timeline');
        const shown = long && !open ? lines.slice(0, COLLAPSE_LINES) : lines;
        const rows = shown.map(l => {
            const m = l.match(/^(#\d+(?:\s*[–—~-]\s*#?\d+)?)\s*[:：]?\s*(.*)$/);
            return m ? `<div class="mn-tl">${pearl}<span class="mn-tl-no">${hashBtn(m[1].replace(/\s+/g, ''))}</span>${dots}<span class="mn-tl-t">${linkFloors(m[2])}</span></div>`
                : `<div class="mn-tl mn-tl-raw">${pearl}<span class="mn-tl-t">${linkFloors(l)}</span></div>`;
        }).join('');
        return `<div class="mn-tls">${rows}</div>${long ? moreLink('timeline', open) : ''}`;
    }

    function linesHtml(text) {
        return `<div class="mn-tls">${bulletLines(text).map(l => `<div class="mn-tl mn-tl-raw">${pearl}<span class="mn-tl-t">${linkFloors(l)}</span></div>`).join('')}</div>`;
    }

    // ── 人物与关系:上下排,每人默认一行(名字 + 在场 + 截断的「当前」),点开看全部;可以同时展开多个 ──
    /** 离最后一楼超过这么多楼没出现在「来由」里、又不在场的人,收进底部「久未出场」。 */
    const PEOPLE_IDLE_FLOORS = 100;
    /** 来由行里最新的楼号(范围取终点);一个楼号都没有返回 null(这种人留在上面)。 */
    function latestOriginFloor(rows) {
        let n = null;
        for (const r of rows) {
            if (r[1] !== '来由') continue;
            for (const m of r[2].matchAll(FLOOR_REF_RE)) {
                for (const x of [m[1], m[2]]) if (x !== undefined && (n === null || Number(x) > n)) n = Number(x);
            }
        }
        return n;
    }
    /** 「原文名/别名」两半写法相同时只显示一个(记录语言和输入语言写出来一样的名字)。只改显示,存的名字不动。 */
    const shownName = (name) => { const parts = String(name).split('/').map(x => x.trim()).filter(Boolean); return parts.length === 2 && parts[0] === parts[1] ? parts[0] : name; };
    function personHtml(p) {
        const open = ui.peopleOpen.has(p.name);
        const now = p.rows.find(r => r[1] === '当前');
        return `<div class="mn-pp${open ? ' open' : ''}"><button class="mn-pp-head" data-action="toggle-person" data-key="${esc(p.name)}" aria-expanded="${open}">${pearl}<span class="mn-pp-main"><span class="mn-pp-name">${esc(shownName(p.name))}${p.here ? '<span class="mn-tag">在场</span>' : ''}</span>${!open && now ? `<span class="mn-pp-now">当前:${esc(now[2])}</span>` : ''}</span><span class="mn-chev${open ? ' down' : ''}">${I.ICON_CHEVRON}</span></button>
            ${open ? `<div class="mn-pp-rows">${p.rows.map(r => `<div class="mn-lead"><span class="mn-lead-label">${r[1]}</span><span class="mn-lead-val">${linkFloors(r[2])}</span></div>`).join('')}</div>` : ''}</div>`;
    }
    /** 返回 { sub, body };解析不出人物块时 sub 为空、body 整段原样。nowText = 判断在场用的现场快照(和注入同一个来源)。 */
    function peopleHtml(c, text, nowText) {
        const blocks = parsePeople(text);
        const parsed = blocks.map(b => {
            const lines = b.raw.split('\n');
            if (!/^###\s+/.test(lines[0])) return null;
            const rows = lines.slice(1).map(l => l.match(/^(倾向|当前|来由|特征|称呼)\s*[:：]\s*(.*)$/)).filter(Boolean);
            if (!rows.length) return null;
            return { name: lines[0].replace(/^###\s+/, ''), names: b.names, rows };
        });
        if (!blocks.length || parsed.some(x => !x)) return { sub: '', body: `<p class="mn-raw">${linkFloors(text, true)}</p>` };
        const present = presentLine(nowText); // 和注入的人物筛选同一个判断:任一别名出现在「在场」那一行里
        const last = c.chat?.length || 0;
        for (const p of parsed) {
            p.here = !!present && p.names.some(n => present.includes(n));
            const at = latestOriginFloor(p.rows);
            p.idle = !p.here && at !== null && last - at > PEOPLE_IDLE_FLOORS;
        }
        const top = [...parsed.filter(p => p.here), ...parsed.filter(p => !p.here && !p.idle)];
        const idle = parsed.filter(p => p.idle);
        let body = top.map(personHtml).join('');
        if (idle.length) {
            const open = ui.peopleIdleOpen;
            body += `<button class="mn-agroup mn-pp-idle" data-action="toggle-idle-people" aria-expanded="${open}"><span class="mn-tag">久未出场</span>${dots}<span class="mn-agroup-n">${idle.length} 人</span><span class="mn-chev${open ? ' down' : ''}">${I.ICON_CHEVRON}</span></button>`;
            if (open) body += `<div class="mn-pp-idle-list">${idle.map(personHtml).join('')}</div>`;
        }
        return { sub: `${parsed.length} 人 · 在场 ${parsed.filter(p => p.here).length} 人`, body };
    }

    // ── 不会变的事实:长期记忆页最上面,没有长期记忆时也显示 ──
    const FACTS_EMPTY = '写在这里的内容每次都会交给模型,并且优先于记忆里的说法。适合放不会随剧情改变的东西:外貌特征、物品的样子、只有某人能用的称呼、故事开始前的年份。';
    // 最下面那个输入框:平时只有一行高,和「添加」并排(样子像列表的下一行);字多了、贴进好几行时自己长高
    const FACTS_PLACEHOLDER = '加一条,例如:老陈左眼失明';
    const FACTS_ADD_MORE = '再加一条';
    const FACTS_CHECK_HINT = '添加或改动事实后,会让模型对照一遍已记下的人物特征和物品外观,把和事实说法相反的改过来。以前钉过、旧记录还错着的,点「核对记录」对全部事实再核一次。';
    const FACTS_PIN_HINT = '已把这条带过来。只留不会变的部分,删掉「现在在哪、谁拿着」这类会变的内容,再点「添加」。';
    /** 节卡头右边的笔:有任何一处在编辑(某一节或某一条事实)时都不显示,同一时间只编辑一处,也免得误点丢了正在改的字。 */
    const secPen = (action, key, label) => (ui.editingSec || ui.factEdit !== null ? ''
        : `<button class="mn-linkbtn mn-sec-pen" data-action="${action}"${key ? ` data-key="${key}"` : ''} aria-label="编辑${esc(label)}" title="编辑">${I.ICON_PEN}</button>`);
    /**
     * 事实一条一行:文字完整显示;右边依次是「查写错的原文」(只有按这条事实改正过记录的才有)、笔、叉。
     * 点笔这一行原地变成输入框;点叉原地变成「删除这一条?」。正在改某一条(或某一节)时,别的行不显示这三个按钮。
     */
    function factRow(data, f, k) {
        if (ui.factEdit === f) {
            return `<div class="mn-fact mn-fact-editing" data-fact="${k}"><textarea class="mn-textarea mn-fact-ta" data-edit="fact" data-grow="1" rows="1" spellcheck="false">${esc(ui.factDraft)}</textarea>
                <div class="mn-btn-row"><button class="mn-btn mn-btn-sm mn-btn-primary" data-action="fact-save">保存</button><button class="mn-btn mn-btn-sm" data-action="fact-cancel">取消</button></div></div>`;
        }
        const text = `${pearl}<span class="mn-tl-t">${esc(f)}</span>`;
        if (ui.factDel === f) {
            return `<div class="mn-fact mn-fact-del" data-fact="${k}"><div class="mn-tl mn-tl-raw">${text}</div>
                <div class="mn-fact-ask"><span>删除这一条?</span><button class="mn-btn mn-btn-sm mn-btn-danger" data-action="fact-del-ok" data-k="${k}">删除</button><button class="mn-btn mn-btn-sm" data-action="fact-del-no">取消</button></div></div>`;
        }
        let tools = '';
        if (ui.factEdit === null && !ui.editingSec) {
            tools = (fixesForFact(data, f).length ? `<button class="mn-mini mn-fact-fix" data-action="tf-open" data-k="${k}" aria-label="查写错的原文" title="查写错的原文">${I.ICON_FIXTEXT}</button>` : '')
                + `<button class="mn-mini" data-action="fact-edit" data-k="${k}" aria-label="改这一条" title="改这一条">${I.ICON_PEN}</button>`
                + `<button class="mn-mini" data-action="fact-del" data-k="${k}" aria-label="删这一条" title="删这一条">${I.ICON_CLOSE}</button>`;
        }
        return `<div class="mn-fact mn-tl mn-tl-raw" data-fact="${k}">${text}${tools}</div>`;
    }
    function factsBlock(c, data) {
        const list = factsOf(data);
        const tok = list.length ? estimateTokens(factsBlockText(list)) : 0;
        let html = `<section class="mn-sec mn-facts" data-block="facts">${secHead('不会变的事实')}<p class="mn-sec-sub">${list.length} 条 · 约 ${tok} token</p>`;
        html += list.length ? `<div class="mn-tls mn-fact-list">${list.map((f, k) => factRow(data, f, k)).join('')}</div>` : `<p class="mn-hint mn-facts-empty">${esc(FACTS_EMPTY)}</p>`;
        // 最下面:加新的。有换行时每行算一条;从提醒、锚点钉过来的也先填在这里
        html += `${ui.factsHint ? `<p class="mn-hint mn-facts-hint">${esc(ui.factsHint)}</p>` : ''}
            <div class="mn-fact-addrow"><textarea class="mn-textarea mn-fact-add" data-edit="fact-add" data-grow="1" rows="1" placeholder="${esc(list.length ? FACTS_ADD_MORE : FACTS_PLACEHOLDER)}" spellcheck="false">${esc(ui.factAdd)}</textarea><button class="mn-btn mn-btn-sm mn-btn-primary" data-action="fact-add">添加</button></div>`;
        if (list.length && ui.factEdit === null) {
            html += `<div class="mn-btn-row mn-facts-check"><button class="mn-btn mn-btn-sm" data-action="check-facts" ${status.busy ? 'disabled' : ''}>${I.ICON_CHECK}<span>${status.busy === 'check' ? '核对中……' : '核对记录'}</span></button></div>
                <p class="mn-hint">${FACTS_CHECK_HINT}</p>`;
        }
        return html + fixesHtml(data) + textEditsHtml(c, data) + '</section>';
    }
    // 按事实改过的记录:只读的一行小字,点开逐条列「谁/什么:改前 → 改后」(最新的在前);不做撤回,要改回去照旧手动编辑人物块
    const FIX_KIND_LABEL = { look: '特征', 'cap-look': '札记里的外貌', item: '物品外观' };
    function fixesHtml(data) {
        const all = fixesOf(data).slice().reverse();
        if (!all.length) return '';
        let html = `<button class="mn-link mn-link-l mn-fixes-more" data-action="toggle-fixes" aria-expanded="${ui.fixesOpen}"><span>按事实改过 ${all.length} 处</span><span class="mn-chev${ui.fixesOpen ? ' down' : ''}">${I.ICON_CHEVRON}</span></button>`;
        if (ui.fixesOpen) {
            html += `<div class="mn-fixes">${all.map(f => `<p class="mn-hint mn-fix">${esc(f.who)}(${FIX_KIND_LABEL[f.kind] || '记录'}):${esc(f.was)} → ${esc(f.to)}</p>`).join('')}</div>`;
        }
        return html;
    }
    // 原文修正改过的正文(留底):同样一行小字,点开逐条列「第几楼:改前 → 改后」(最新的在前),楼号可点,每条可以撤回。事实块和原文修正视图里各放一份
    function textEditsHtml(c, data) {
        const all = textEditsOf(data).slice().reverse();
        if (!all.length) return '';
        let html = `<button class="mn-link mn-link-l mn-fixes-more mn-tedits-more" data-action="toggle-tedits" aria-expanded="${ui.teditsOpen}"><span>原文改过 ${all.length} 处</span><span class="mn-chev${ui.teditsOpen ? ' down' : ''}">${I.ICON_CHEVRON}</span></button>`;
        if (ui.teditsOpen) {
            html += `<div class="mn-fixes mn-tedits">${all.map((e) => {
                const i = textFixFloor(c, e);
                return `<div class="mn-tedit"><p class="mn-hint mn-fix">${i >= 0 ? floorBtnFind(i, `第 ${i + 1} 楼`, e.after) : '(这一楼已经不在了)'}${esc(e.before)} → ${esc(e.after)}</p>${i >= 0 ? `<button class="mn-linkbtn" data-action="tf-undo" data-id="${esc(e.id)}">撤回</button>` : ''}</div>`;
            }).join('')}</div>`;
        }
        return html;
    }
    /** 把一行带到事实块最下面的输入框:接在框里已有的字后面,跳到长期记忆页并聚焦,不直接加进去(由用户看过、删改之后自己点「添加」)。 */
    function pinToFacts(c, line, hint = '') {
        const base = ui.factAdd.replace(/\s+$/, '');
        ui.factAdd = base ? `${base}\n${line}` : line;
        ui.factsHint = hint; ui.factsFocus = true; ui.factEdit = null; ui.factDel = null; ui.editingSec = null; ui.editingCap = null;
        ui.tf.open = false;
        page = 'memory';
        render();
    }

    // ── 原文修正:从某条事实旁的「查写错的原文」进来,主区域换成这个视图(写法同搜索视图),页签栏不变 ──
    const TF_INTRO = '让模型读一遍可能写错的楼,列出和这条事实矛盾的句子。每一条都要你点「照改」才会写进那一楼的正文;只改当前显示的那个回复版本,改了可以撤回。';
    const tfValid = (text, quote) => { const t = oneLine(text); return !!t && t !== quote; };
    function textFixItem(c, data, it) {
        const i = textFixFloor(c, it);
        const gone = i < 0;
        const head = gone ? '<span class="mn-tf-no">这一楼已经不在了</span>' : floorBtnFind(i, `第 ${i + 1} 楼`, it.state === 'done' ? it.applied : it.quote);
        const jump = gone ? '' : floorBtnFind(i, '跳到这一楼', it.state === 'done' ? it.applied : it.quote, 'mn-btn mn-btn-sm');
        const id = esc(it.id);
        let body;
        if (it.state === 'done') {
            const edit = textEditsOf(data).find(e => e.item === it.id);
            body = `<p class="mn-tf-q"><small>改前</small>${esc(it.quote)}</p><p class="mn-tf-q mn-tf-after"><small>改后</small>${esc(it.applied)}</p>
                <div class="mn-btn-row">${edit && !gone ? `<button class="mn-btn mn-btn-sm" data-action="tf-undo" data-id="${esc(edit.id)}">${I.ICON_UNDO}<span>撤回</span></button>` : ''}${jump}</div>`;
        } else if (it.state === 'skipped') {
            body = `<p class="mn-tf-q"><small>原句</small>${esc(it.quote)}</p><p class="mn-hint">已选「不改」。</p>
                <div class="mn-btn-row"><button class="mn-btn mn-btn-sm" data-action="tf-unskip" data-id="${id}">放回去再看</button></div>`;
        } else if (gone) {
            body = `<p class="mn-tf-q"><small>原句</small>${esc(it.quote)}</p>`;
        } else if (!it.canReplace) {
            body = `<p class="mn-tf-q"><small>原句</small>${esc(it.quote)}</p><p class="mn-hint mn-tf-cant">原句在这一楼里对不上(或不止一处),只能过去手改。</p>
                <div class="mn-btn-row">${jump}<button class="mn-btn mn-btn-sm" data-action="tf-skip" data-id="${id}">不改</button></div>`;
        } else {
            const draft = ui.tf.drafts.has(it.id) ? ui.tf.drafts.get(it.id) : it.to;
            body = `<p class="mn-tf-q"><small>原句</small>${esc(it.quote)}</p>
                <label class="mn-tf-to"><small>改成</small><textarea class="mn-textarea mn-tf-ta" data-edit="tf-to" data-id="${id}" data-grow="1" rows="1" spellcheck="false">${esc(draft)}</textarea></label>
                ${it.to ? '' : '<p class="mn-hint mn-tf-noto">模型没有给出建议,可以自己写。</p>'}
                <div class="mn-btn-row"><button class="mn-btn mn-btn-sm mn-btn-primary" data-action="tf-apply" data-id="${id}" ${tfValid(draft, it.quote) ? '' : 'disabled'}>${I.ICON_CHECK}<span>照改</span></button><button class="mn-btn mn-btn-sm" data-action="tf-skip" data-id="${id}">不改</button>${jump}</div>`;
        }
        return `<section class="mn-tf-item${gone || it.state === 'skipped' ? ' off' : ''}" data-item="${id}" data-state="${gone ? 'gone' : esc(it.state)}"><div class="mn-tf-head">${head}</div>${body}</section>`;
    }
    function textFixPage(c) {
        const tv = ui.tf;
        const data = peekData(c);
        const fact = tv.fact;
        let html = `<div class="mn-sr-bar mn-tf-bar"><button class="mn-btn mn-btn-sm mn-tf-back" data-action="tf-close">${I.ICON_CHEVRON}<span>返回</span></button><span class="mn-tf-title">原文修正</span></div>`;
        const tgt = textFixTargets(data, fact);
        if (!factsOf(data).includes(fact) || !tgt.fixes.length) return html + '<p class="mn-sr-state">这条事实已经不在了,或者没有按它改正过的记录。</p>' + textEditsHtml(c, data);
        html += `<section class="mn-tf-fact"><p class="mn-tf-q"><small>事实</small>${esc(fact)}</p><p class="mn-tf-q"><small>记录里曾经记成</small>${esc(tgt.was.join(';'))}</p><p class="mn-hint">${TF_INTRO}</p></section>`;
        const list = textFixOf(data);
        const mine = list && list.fact === fact ? list : null;
        const scanning = status.busy === 'textfix' && !!status.textfix;
        const plan = tv.plan;
        if (scanning) {
            const st = status.textfix;
            html += `<section class="mn-tf-plan"><p>正在读原文:第 ${st.batch} / ${st.batches} 次请求……</p><div class="mn-btn-row"><button class="mn-btn mn-btn-sm" data-action="tf-stop" ${st.stop ? 'disabled' : ''}>${I.ICON_STOP}<span>${st.stop ? '这一次回来就停' : '停'}</span></button></div></section>`;
        } else if (plan) {
            // 发请求之前先报数:点了「开始」才发
            const who = esc(plan.names.join('、'));
            html += '<section class="mn-tf-plan">';
            if (!plan.floors) {
                html += `<p>${plan.wide ? '整个聊天' : '默认范围(记过这件事的札记覆盖的楼,加上还没记录的楼)'}里,没有写到「${who}」的角色回复。</p>
                    <div class="mn-btn-row">${plan.wide ? '' : '<button class="mn-btn mn-btn-sm" data-action="tf-plan" data-wide="1">扩大范围</button>'}${mine ? '<button class="mn-btn mn-btn-sm" data-action="tf-plan-cancel">取消</button>' : ''}</div>`;
            } else {
                const left = list ? list.items.filter(x => x.state === 'open').length : 0;
                html += `<p>${plan.wide ? '扩大范围(全部角色回复里写到「' + who + '」的楼):' : ''}要读 ${plan.floors} 楼,大约分 ${plan.batches} 次请求。</p>
                    ${left ? `<p class="mn-hint mn-tf-warn">上一次的清单里还有 ${left} 条没处理,开始后会被这一次的清单盖掉。</p>` : ''}
                    ${status.busy ? '<p class="mn-hint">有任务正在进行,等它结束再开始。</p>' : ''}
                    <div class="mn-btn-row"><button class="mn-btn mn-btn-sm mn-btn-primary" data-action="tf-start" ${status.busy ? 'disabled' : ''}>${I.ICON_PLAY}<span>开始</span></button>${mine ? '<button class="mn-btn mn-btn-sm" data-action="tf-plan-cancel">取消</button>' : ''}</div>`;
            }
            html += '</section>';
        }
        if (mine) {
            beginEvent(c);
            // 按楼号顺序;楼已经不在了的排在后面;点了「不改」的收到最底下
            const rank = (it) => (it.state === 'skipped' ? 2 : textFixFloor(c, it) < 0 ? 1 : 0);
            const rows = mine.items.map((it, k) => ({ it, k })).sort((a, b) => rank(a.it) - rank(b.it) || textFixFloor(c, a.it) - textFixFloor(c, b.it) || a.k - b.k).map(x => x.it);
            const open = mine.items.filter(x => x.state === 'open').length;
            html += `<p class="mn-sec-sub mn-tf-sum">读了 ${Number(mine.floors) || 0} 楼,列出 ${mine.items.length} 处${mine.items.length ? ` · 还有 ${open} 处没处理` : ''} · ${fmtTime(mine.ts)}</p>`;
            html += rows.length ? rows.map(it => textFixItem(c, data, it)).join('') : '<p class="mn-sr-state mn-tf-none">没有找到和这条事实矛盾的原文</p>';
            if (!scanning && !plan) html += `<div class="mn-btn-row mn-tf-more"><button class="mn-btn mn-btn-sm" data-action="tf-plan" data-wide="1">扩大范围</button><button class="mn-btn mn-btn-sm" data-action="tf-plan">重新查</button></div>`;
        }
        return html + textEditsHtml(c, data);
    }
    /** 切换聊天、清除数据之后:原文修正视图的状态只属于刚才那个聊天。 */
    function resetTextFix() { ui.tf = newTextFix(); }

    // ── 长期记忆页:每节各自一支笔,只编辑这一节;保存时把其余各节的原文拼回去,走原有的整份解析(saveMemoryText) ──
    const MEM_SHOWN = SECTION_KEYS;
    const SEC_EDIT_HINT = {
        prelude: '前情按篇章分开,每篇以 ### #楼号 开头,请保留这一行。',
        people: '每人一块:先写一行「### 名字」,下面三行「倾向:……」「当前:……」「来由:#楼层 ……」。',
    };
    const MEM_JUMPS = [['facts', '事实'], ['prelude', '前情'], ['people', '人物'], ['now', '现状'], ['timeline', '时间线'], ['open', '未结'], ['anchors', '锚点']];
    /** 编辑框里这一节的原文(和整份编辑框同一份来源:前情带「### #楼号」行)。 */
    const sectionEditText = (c, mem, key) => sectionsFromText(editableMemoryText(mem, c))[key] || '';
    /** 这一节换成 text,其余各节照原文,拼成整份交给 saveMemoryText(同一套解析与校验)。 */
    async function saveSection(c, key, text) {
        const mem = peekData(c)?.memory;
        if (!mem) return;
        const secs = sectionsFromText(editableMemoryText(mem, c));
        secs[key] = String(text || '').trim();
        await saveMemoryText(c, composeMemory(secs, ''));
    }

    function memoryPage(c, s) {
        const data = peekData(c);
        const mem = data?.memory;
        const un = data ? unfoldedTokens(data) : 0;
        const busy = !!status.busy;
        const nv = undoableCount(data);
        let html = pageHead('长期记忆', `${mem ? `${mem.text.length} 字 · ${fmtTime(mem.ts)}` : '尚未生成'}`);
        html += `<p class="mn-sec-sub mn-mem-meta">未折叠的札记 ${un} / ${s.foldThreshold} tokens,超过后会自动折叠最早的一半 · 可撤销 ${nv} 次</p>`;
        const anchors = mem ? anchorsBlock(c, data) : '';
        if (mem) { // 快跳标签:只列页面上真有的块
            const has = new Set(['facts', ...MEM_SHOWN, ...(anchors ? ['anchors'] : [])]);
            html += `<nav class="mn-jump" aria-label="跳到">${MEM_JUMPS.filter(([k]) => has.has(k)).map(([k, l]) => `<button data-action="mem-jump" data-key="${k}">${l}</button>`).join('')}</nav>`;
        }
        html += factsBlock(c, data); // 页头和说明之后的第一块
        if (status.lastFold && !status.lastFold.polished && mem) {
            html += `<div class="mn-notes"><div class="mn-note"><span class="mn-note-ico">${I.ICON_WARN}</span><div class="mn-note-body"><p>本次用了草稿${status.lastFold.reason ? `:${esc(status.lastFold.reason)}` : ''}</p><small>${fmtTime(status.lastFold.ts)} · 前情没有经过润色,事实和锚点完整</small></div></div></div>`;
        }
        if (mem) {
            const sec = mem.sections || sectionsFromText(mem.text);
            for (const k of MEM_SHOWN) {
                const title = SECTION_TITLES[SECTION_KEYS.indexOf(k)];
                const t = sec[k] || '';
                let sub = '', body;
                if (ui.editingSec === k) {
                    body = `<textarea class="mn-textarea mn-textarea-sec" data-edit="sec" data-key="${k}" rows="${k === 'prelude' || k === 'people' ? 14 : 8}" spellcheck="false">${esc(ui.secDraft)}</textarea>
                        ${SEC_EDIT_HINT[k] ? `<p class="mn-hint">${SEC_EDIT_HINT[k]}</p>` : ''}
                        <div class="mn-btn-row"><button class="mn-btn mn-btn-primary" data-action="save-sec" data-key="${k}">保存</button><button class="mn-btn" data-action="cancel-edit">取消</button></div>`;
                } else if (!t) body = '<p class="mn-dim">(暂无)</p>';
                else if (k === 'prelude') body = preludeHtml(t, chapterViews(c, mem, data.capsules));
                else if (k === 'people') ({ sub, body } = peopleHtml(c, t, latestCapNow(data) || asText(sec.now)));
                else if (k === 'timeline') body = timelineHtml(t);
                else body = linesHtml(t);
                html += `<section class="mn-sec mn-mem-sec" data-sec="${k}" data-block="${k}">${secHead(title, secPen('edit-sec', k, title))}${sub ? `<p class="mn-sec-sub">${sub}</p>` : ''}${body}</section>`;
            }
            html += anchors;
        } else {
            html += `<section class="mn-empty"><p>长期记忆还是空的。未折叠的札记超过阈值后会自动生成,也可以点下面的「立即折叠」。</p></section>`;
        }
        html += `<div class="mn-btn-row mn-btn-row-wrap">
            <button class="mn-btn" data-action="undo-fold" ${nv ? '' : 'disabled'}>${I.ICON_UNDO}<span>撤销上一次折叠${nv ? `(${nv})` : ''}</span></button>
            <button class="mn-btn mn-btn-primary" data-action="fold-now" ${busy || !(data && data.capsules.some(x => !x.folded)) ? 'disabled' : ''}>${I.ICON_FOLD}<span>立即折叠</span></button></div>
        <div class="mn-foot-orn" aria-hidden="true"><i class="mn-shoe l"></i><span class="mn-foot-mid"><i></i>${I.DECO_BOW}<i></i></span><i class="mn-shoe r"></i></div>`;
        return html;
    }

    // ── 伏笔页:约定、伏笔、心愿这三类「线」。数据和动作全走 core/threads.js,这里只画 ──
    const THREAD_EMPTY = '这一页放故事里埋下、还没交代的线:伏笔、约定,还有角色自己许下的心愿。它们来自每则札记的必留点,聊下去会随札记自动记下,长聊天可以在首页点「补建历史」。模型觉得哪一条已经收了,会在这里问你一句,你点「连上」才算收好。';
    const THREAD_DONE_EMPTY = '还没有收好的线。模型问「好像收了」时点「连上」,或者在还没收的线里点开一条、点「标为已收」,它就会到这里。';
    const kindTag = (k) => `<span class="mn-tag" data-kind="${esc(k)}">${esc(k)}</span>`;
    const atBtn = (n) => (n >= 1 ? floorBtn(n - 1, `#${n}`) : '');

    /** 展开区:原话、从来源楼层现摘的原文、中途提到的记号,以及「钉到事实」「标为已收」。摘录有缓存,只在展开时取。 */
    function threadDetail(c, t) {
        let html = '<div class="mn-th-detail">';
        const ex = threadExcerpts(c, t, 'src');
        // 原文摘录里本来就含原话时不再单列一块(手机上一展开就占满一屏),把那一句标亮;摘不到原文或摘录里没有它时才单列
        const qe = t.q ? esc(t.q) : '';
        const inEx = !!qe && ex.some(x => esc(x).includes(qe));
        if (t.q && !inEx) html += `<div class="mn-th-quote">${qe}<small>原话</small></div>`;
        if (ex.length) {
            const { fi, ti } = resolveCapsule(c, t.cap);
            const src = fi >= 0 ? rangeLabel(fi, ti) : '';
            html += ex.map(x => `<div class="mn-th-quote">${inEx ? esc(x).split(qe).join(`<mark>${qe}</mark>`) : esc(x)}<small>${src}原文</small></div>`).join('');
        } else if (!t.q) html += '<p class="mn-hint">来源楼层里摘不到原文。</p>';
        if (t.marks.length) {
            html += `<div class="mn-th-marks"><span class="mn-hint">中途提到:</span>${t.marks.map(m => `<p>${atBtn(Number(m.at))} ${esc(m.t)}</p>`).join('')}</div>`;
        }
        html += `<div class="mn-links mn-th-links"><button class="mn-link" data-action="th-pin" data-id="${esc(t.id)}">${I.ICON_PIN}<span>钉到事实</span></button><button class="mn-link" data-action="th-close" data-id="${esc(t.id)}">${I.ICON_CHECK}<span>标为已收</span></button><button class="mn-link" data-action="th-drop" data-id="${esc(t.id)}">${I.ICON_RETIRE}<span>不是伏笔</span></button></div>`;
        return html + '</div>';
    }
    /** 「埋于 #N」后面的故事内日期:和「现在」同一段时括号里写相对时间;不同段(中间断了天数)只写日期。 */
    function threadDate(t) {
        const date = t.cap?.date;
        if (!date) return '';
        const d = dayDiff(t.born, t.now);
        const rel = d === null || d < 0 ? '' : d === 0 ? '（当天）' : `（${d} 天前）`;
        return `<span class="mn-th-date">${esc(date)}${rel}</span>`;
    }
    /** 约定的约期:算得出离「现在」几天就写几天;算不出(不同段、来源没有日期)写当时约了几天后。停自动的不写。 */
    function threadDue(t) {
        if (t.due === null || t.due === undefined || t.soonOff) return '';
        let s;
        if (t.left === null) s = t.due === 0 ? '当时约在当天' : `当时约了 ${t.due} 天后`;
        else s = t.left > 0 ? `距约定还有 ${t.left} 天` : t.left === 0 ? '约定就是今天' : `约定已过 ${-t.left} 天`;
        return `<span class="mn-th-due">· ${s}</span>`;
    }
    function threadRow(c, t) {
        const fl = threadFloor(c, t);
        const open = ui.thOpen.has(t.id);
        const lastMark = t.marks.length ? Number(t.marks[t.marks.length - 1].at) || 0 : 0; // 最近一次中途提到的楼(记号按楼号排)
        let html = `<div class="mn-th-row" data-thread="${esc(t.id)}">${I.threadStar(t.lit ? 'lit' : '')}
            <div class="mn-th-main"><button class="mn-th-text" data-action="th-toggle" data-id="${esc(t.id)}" aria-expanded="${open}">${esc(t.t)}</button>
            <span class="mn-th-meta">${kindTag(t.k)}<span>埋于</span>${fl ? atBtn(fl) : '<span>楼层缺失</span>'}${threadDate(t)}${threadDue(t)}${lastMark ? `<span>· 提到</span>${atBtn(lastMark)}` : ''}${t.lit ? '<span>· 下一轮带上原文</span>' : ''}</span>`;
        if (open) html += threadDetail(c, t);
        if (t.ask) {
            const at = Number(t.ask.at) || 0;
            const note = String(t.ask.t || '').trim();
            html += `<div class="mn-th-ask">${at ? floorBtn(at - 1, `第 ${at} 楼`) : '最近'}好像收了这一条${note ? `:${esc(note)}` : '。'}<div class="mn-btn-row"><button class="mn-btn mn-btn-sm mn-btn-primary" data-action="th-confirm" data-id="${esc(t.id)}">连上</button><button class="mn-btn mn-btn-sm" data-action="th-deny" data-id="${esc(t.id)}">还没收</button></div></div>`;
        }
        html += '</div>';
        // 有待确认时右边不放点亮按钮(照样稿):先回答「连上 / 还没收」
        const light = t.ask ? '' : `<button class="mn-th-light${t.lit ? ' on' : ''}" data-action="th-light" data-id="${esc(t.id)}" aria-pressed="${t.lit}">${I.threadStar(t.lit ? 'sm on' : 'sm')}<span>${t.lit ? '已点亮' : '点亮'}</span></button>`;
        // 临近的约定:「临近·自动带上」,点了停;停了的(不论临近与否)显示「已停自动」,点了恢复。手动点亮的不显示(点亮已经带上了)
        const soon = !t.lit && (t.soon || t.soonOff) ? `<button class="mn-th-soon${t.soonOff ? ' off' : ''}" data-action="th-soon" data-id="${esc(t.id)}" aria-pressed="${t.soonOff}">${I.ICON_CLOCK}<span>${t.soonOff ? '已停自动' : '临近·自动带上'}</span></button>` : '';
        html += light && soon ? `<div class="mn-th-side">${light}${soon}</div>` : light + soon;
        return html + '</div>';
    }
    // 手动撤下、旧版只写了「已了结」的:没有经过可显示
    const BARE_CLOSE_RE = /^(手动撤下|手动标为已收|已了结|已收)$/;
    function threadChain(c, t) {
        const node = (label, at, text, mid = false) => `<div class="mn-th-node${mid ? ' mid' : ''}">${I.threadStar(mid ? 'sm' : 'on')}<div class="mn-th-node-main"><b>${label}</b>${at >= 1 ? atBtn(at) + ' ' : ''}${esc(text)}</div></div>`;
        let html = `<div class="mn-th-chain" data-thread="${esc(t.id)}"><div class="mn-th-title"><span class="mn-th-title-t">${esc(t.t)}</span>${kindTag(t.k)}<button class="mn-linkbtn mn-th-reopen" data-action="th-reopen" data-id="${esc(t.id)}">恢复</button></div>`;
        html += node('埋', threadFloor(c, t), t.q || ''); // 没有原话时标题就是那一句,不再重复一遍
        for (const m of t.marks) html += node('提', Number(m.at), m.t, true);
        const how = t.result || t.end?.t || '';
        html += node('收', Number(t.end?.at) || 0, BARE_CLOSE_RE.test(how.trim()) ? '(没有记下经过)' : how);
        return html + '</div>';
    }
    function threadsPage(c) {
        const data = peekData(c);
        // 因「重复」并掉的、用户点了「不是伏笔」的线不是收好的剧情:不计数、注入不写,收在页底一组里(可恢复)
        const open = openThreads(data), allDone = closedThreads(data);
        const done = allDone.filter(t => !isSetAside(t.result)), aside = allDone.filter(t => isSetAside(t.result));
        const view = ui.thView;
        let html = pageHead('伏笔', `还没收的 ${open.length} 条 · 收好的 ${done.length} 条`);
        html += `<div class="mn-th-seg"><button class="mn-btn${view === 'open' ? ' cur' : ''}" data-action="th-view" data-view="open" aria-pressed="${view === 'open'}">还没收的 · ${open.length}</button><button class="mn-btn${view === 'done' ? ' cur' : ''}" data-action="th-view" data-view="done" aria-pressed="${view === 'done'}">收好的 · ${done.length}</button></div>`;
        // 类别筛选:全部 / 约定 / 伏笔 / 心愿,数字是当前这一组(还没收的 / 收好的)里各类的条数;只影响列表显示,久未提起的划分仍按全部的线算
        const kind = THREAD_KINDS.includes(ui.thKind) ? ui.thKind : '';
        const base = view === 'done' ? done : open;
        if (base.length) {
            const chip = (k, label, n) => `<button class="${kind === k ? 'cur' : ''}" data-action="th-kind" data-kind="${esc(k)}" aria-pressed="${kind === k}">${label} ${n}</button>`;
            html += `<div class="mn-th-kinds">${chip('', '全部', base.length)}${THREAD_KINDS.map(k => chip(k, k, base.filter(t => t.k === k).length)).join('')}</div>`;
        }
        const byKind = (list) => (kind ? list.filter(t => t.k === kind) : list);
        const NO_KIND = `<p class="mn-hint mn-th-nokind">这一类现在没有。</p>`;
        if (view === 'done') {
            const doneV = byKind(done), asideV = byKind(aside);
            if (!done.length) return html + `<section class="mn-empty mn-th-empty"><p>${THREAD_DONE_EMPTY}</p></section>`;
            html += '<section class="mn-sec mn-th-list"><p class="mn-hint mn-th-lead">平时不再交给模型。正文里再提到时带一句经过,你自己点名时才附上两头的原文。</p>';
            html += doneV.length ? doneV.slice(0, ui.thLimit).map(t => threadChain(c, t)).join('') : NO_KIND;
            if (doneV.length > ui.thLimit) html += `<button class="mn-btn mn-btn-wide" data-action="th-more">再显示 ${Math.min(20, doneV.length - ui.thLimit)} 条(还剩 ${doneV.length - ui.thLimit})</button>`;
            if (asideV.length) {
                const o = ui.thAsideOpen;
                html += `<button class="mn-agroup mn-th-aside" data-action="th-aside" aria-expanded="${o}"><span class="mn-tag">合并或移出的</span>${dots}<span class="mn-agroup-n">${asideV.length} 条</span><span class="mn-chev${o ? ' down' : ''}">${I.ICON_CHEVRON}</span></button>`;
                if (o) html += `<div class="mn-th-idle-list">${asideV.map(t => `<div class="mn-anchor mn-anchor-off">${pearl}${kindTag(t.k)}${dots}<span class="mn-anchor-main"><span class="mn-anchor-text">${esc(t.t)}</span><span class="mn-anchor-meta">${DUP_RE.test(String(t.result)) ? '和另一条重复,已合并' : '不算伏笔'}</span></span><button class="mn-linkbtn" data-action="th-reopen" data-id="${esc(t.id)}">恢复</button></div>`).join('')}</div>`;
            }
            return html + '</section>';
        }
        if (!open.length) return html + `<section class="mn-empty mn-th-empty"><p>${THREAD_EMPTY}</p></section>`;
        // 排序:有待确认的 > 点亮的 > 临近且没停的约定 > 其余按最近活动从新到旧(同样活跃的来源靠后的在前)。
        // 久未提起:和注入同一个划分(splitIdleThreads + threadRanked):参与排名的是已折叠的或带原话的、没点亮的线。
        const act = new Map(open.map(t => [t.id, threadActivity(c, t)]));
        const idle = new Set(splitIdleThreads(open.filter(threadRanked), t => act.get(t.id)).idle.filter(t => !t.ask)); // 有待确认的排在最前,不收进这一组
        const rank = (t) => (t.ask ? 0 : t.lit ? 1 : t.soon ? 2 : 3);
        const sorted = byKind(open.map((t, i) => ({ t, i })).sort((a, b) => rank(a.t) - rank(b.t) || act.get(b.t.id) - act.get(a.t.id) || b.i - a.i).map(x => x.t));
        const idleN = sorted.filter(t => idle.has(t)).length;
        html += `<section class="mn-sec mn-th-list"><p class="mn-hint mn-th-lead">最近有动静的线每一轮都会用一句话提醒模型。点亮的那条,会连同埋下时的原文一起交过去,直到你取消或它收好;最多同时点亮 ${THREAD_LIT_MAX} 条;约定说了日子的,临近时会自动带上。</p>`;
        html += sorted.length ? sorted.filter(t => !idle.has(t)).map(t => threadRow(c, t)).join('') : NO_KIND;
        if (idleN) {
            const o = ui.thIdleOpen;
            html += `<button class="mn-agroup mn-th-idle" data-action="th-idle" aria-expanded="${o}"><span class="mn-tag">久未提起</span>${dots}<span class="mn-agroup-n">${idleN} 条</span><span class="mn-chev${o ? ' down' : ''}">${I.ICON_CHEVRON}</span></button>`;
            if (o) html += `<div class="mn-th-idle-list">${sorted.filter(t => idle.has(t)).map(t => threadRow(c, t)).join('')}</div>`;
            html += '<p class="mn-hint">很久没被提到的线先不占每轮的提醒;正文里一出现相关的词,它会带着原文回来。</p>';
        }
        return html + '</section>';
    }

    function selectHtml(key, value, options) {
        return `<select class="mn-input" data-set="${key}">${options.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(value) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    }
    function numField(key, label, value, { min = 0, max = 1e9, step = 1, hint = '', placeholder = '' } = {}) {
        return `<label class="mn-field"><span class="mn-field-label">${label}</span><input class="mn-input" type="number" inputmode="numeric" data-set="${key}" data-num="1" min="${min}" max="${max}" step="${step}" value="${value ?? ''}" placeholder="${esc(placeholder)}">${hint ? `<span class="mn-hint">${hint}</span>` : ''}</label>`;
    }

    function excludePicker(s) {
        const sc = ui.tagScan;
        if (!sc) return '';
        if (sc.floor < 0) return '<p class="mn-hint">没有可检测的 AI 楼。</p>';
        if (!sc.tags.length) return `<p class="mn-hint">第 ${sc.floor + 1} 楼里没有标签。</p>`;
        const on = new Set(parseExcludeTags(s.excludeTags));
        return `<div class="mn-cands">${sc.tags.map(t => `<label class="mn-cand mn-cand-check"><input type="checkbox" data-excl="${esc(t.tag)}" ${on.has(t.tag) ? 'checked' : ''}><span class="mn-cand-main"><span class="mn-cand-name">&lt;${esc(t.tag)}&gt;</span><span class="mn-cand-pre">${esc(t.preview || '(无内容)')}</span></span></label>`).join('')}</div>`;
    }

    function settingsPage(c, s) {
        const profiles = c.ConnectionManagerRequestService?.getSupportedProfiles?.() || [];
        // 酒馆 1.20 起可以在配置里排除「自定义连接」,这样的配置不能单独拿来发请求:不列;已经选着的留着并标明
        const profileExcluded = p => p?.['custom-connection']?.excluded === true;
        const ca = s.customApi;
        const models = ui.models;
        // 记录语言按预设各记一份:显示的是当前预设下生效的那个
        const presetName = currentPresetName(c);
        const langLabel = !presetName ? '记录语言'
            : `记录语言(当前预设:${esc(presetName)}${Object.prototype.hasOwnProperty.call(s.presetLang, presetName) ? '' : ' · 沿用上次的选择'})`;
        return `${pageHead('设置', `Mnemosyne ${esc(globalThis.__MNEMO_VERSION || '')}`)}
        <section class="mn-group">
            <div class="mn-srow"><div class="mn-lead"><span class="mn-lead-label mn-lead-label-s">启用</span>${dots}${switchHtml('set-enabled', s.enabled, '启用')}</div><div class="mn-row-sub">关闭后不记录、不注入</div></div>
            <div class="mn-srow"><div class="mn-lead"><span class="mn-lead-label mn-lead-label-s">悬浮球</span>${dots}${switchHtml('set-fab', s.showFab, '悬浮球')}</div><div class="mn-row-sub">可拖动的入口</div></div>
            <label class="mn-field"><span class="mn-field-label">主题</span>${selectHtml('theme', s.theme, [['auto', '跟随系统'], ['day', '日间'], ['night', '夜间']])}</label>
        </section>
        <section class="mn-group">${secHead('记录')}
            ${numField('reserve', '保留楼层数', s.reserve, { min: 1, max: 50, hint: '最近这几层始终保留原文,不记录、不隐藏;最少 1 层' })}
            ${numField('foldThreshold', '折叠阈值(tokens)', s.foldThreshold, { min: 500, step: 100, hint: '未折叠札记合计超过它就折叠最早的一半' })}
            ${numField('preludeBudget', '前情上限(tokens)', s.preludeBudget, { min: 1000, max: 50000, step: 500, hint: '前情超过它时,把最早的两篇合并成一篇;越近的篇章保留越多细节' })}
            ${numField('batchMaxRounds', '补建每批轮数上限', s.batchMaxRounds, { min: 1, max: 40 })}
            ${numField('maxPoints', '每则札记的必留点上限', s.maxPoints, { min: 0, max: 10, hint: '台词、物品、数字、称呼、推测;伏笔、约定、心愿另算;0 = 都不收' })}
            ${numField('memoryVersions', '折叠版本保留数', s.memoryVersions, { min: 1, max: 10, hint: '可连续撤销的次数;前情篇章合并、整理锚点也各占一版' })}
            <div class="mn-field"><span class="mn-field-label">额外剔除的标签</span>
                <input class="mn-input" type="text" data-set="excludeTags" value="${esc(s.excludeTags)}" placeholder="逗号分隔,如 status, panel" spellcheck="false">
                <span class="mn-hint">预设和角色卡绑定的正则已经会自动生效(提纯走酒馆正则引擎「发送给模型」的口径,全局、角色、预设三类都算)。这里只做补充:正则没加载成功时兜底,或剔除预设留给主模型、但不想写进摘要的块(如状态栏)。整块连内容一起删。</span>
                <div class="mn-btn-row"><button class="mn-btn" data-action="scan-tags">${I.ICON_REFRESH}<span>从最新一楼勾选</span></button></div>
                ${excludePicker(s)}</div>
        </section>
        <section class="mn-group">${secHead('注入')}
            <label class="mn-field"><span class="mn-field-label">位置</span>${selectHtml('injectPosition', s.injectPosition, [[1, '聊天内'], [0, '主提示词之后'], [2, '主提示词之前']])}</label>
            ${numField('injectDepth', '深度', s.injectDepth ?? '', { min: 0, max: 200, placeholder: `跟随保留楼层数(${s.reserve})`, hint: '仅「聊天内」有效;留空 = 等于保留楼层数' })}
            <label class="mn-field"><span class="mn-field-label">角色</span>${selectHtml('injectRole', s.injectRole, [[0, 'system'], [1, 'user'], [2, 'assistant']])}</label>
            <label class="mn-field"><span class="mn-field-label">${langLabel}</span>${selectHtml('recordLang', effectiveRecordLang(c, s), [['zh', '简体中文'], ['ja', '日本語'], ['en', 'English']])}<span class="mn-hint">札记、长期记忆和注入给模型的标签用哪种语言写。正文是日语时选「日本語」,是英语时选「English」。按预设各记一份,切换预设后自动跟着换。已有的记录不会自动改写。</span></label>
            <label class="mn-field"><span class="mn-field-label">我输入用的语言</span>${selectHtml('inputLang', s.inputLang || '', [['', '和记录语言相同'], ['zh', '简体中文'], ['ja', '日本語'], ['en', 'English']])}<span class="mn-hint">锚点和旧记录靠关键词在最近几楼里匹配。你输入用的语言和记录语言不同时选上,之后新写的札记会给关键词多配一个这种语言的叫法,你用它提起时也能匹配到。已有的记录不会补。</span></label>
            <label class="mn-field"><span class="mn-field-label">注入方式</span>${selectHtml('injectMode', s.injectMode, [['auto', '自动'], ['macro', '宏']])}${s.injectMode === 'macro' ? '<span class="mn-hint">已不再自动注入。把 <code>{{mnemosyne}}</code> 写进预设或角色卡里想放的位置,生成时会替换成长期记忆全文。</span>' : '<span class="mn-hint">自动 = 按下面的位置/深度/角色注入</span>'}</label>
            ${numField('anchorRecentFloors', '锚点参考的最近楼层数', s.anchorRecentFloors, { min: 1, max: 50, hint: '物品、数字、称呼、台词类锚点,相关词出现在这几层正文里才注入' })}
            ${numField('recallMax', '召回旧记录条数', s.recallMax, { min: 0, max: 10, hint: '最近几层提到某段旧记录的关键词时,把那段记录带回来;你最新一楼点名的那段优先,并附上原楼层里含关键词的段落;0 = 关闭' })}
            ${numField('timelineInjectLines', '时间线注入条数', s.timelineInjectLines, { min: 0, max: 200, hint: '0 = 全部注入(默认);填数字则只注入最近这么多条,更早的交给前情' })}
            ${numField('injectWarnTokens', '注入偏长提醒线(tokens)', s.injectWarnTokens, { min: 1000, max: 200000, step: 500, hint: '上次注入超过它,首页的注入卡片会标黄' })}
            ${numField('injectBudgetPct', '预算(占上下文 %)', Math.round(s.injectBudgetRatio * 100), { min: 1, max: 80, hint: '超了先丢最旧的札记,再丢最旧的锚点;分节和伏笔页的线不裁' })}
        </section>
        <section class="mn-group">${secHead('生成模型')}
            <label class="mn-field"><span class="mn-field-label">连接</span>${selectHtml('profileId', s.profileId, [['', '跟随酒馆当前连接'], ...profiles.filter(p => !profileExcluded(p) || p.id === s.profileId).map(p => [p.id, profileExcluded(p) ? `${p.name}(排除了自定义连接,不能用)` : p.name])])}<span class="mn-hint">指定 Connection Profile 后,记录和折叠不占用主连接</span></label>
            ${numField('maxOutputTokens', '单次输出上限(max_tokens)', s.maxOutputTokens, { min: 1024, max: 1000000, hint: '每次请求允许模型输出的最大 token 数,模型的思考也算在内。带思考的模型折叠长记忆时需要比较大的额度,太小会被截断。所用模型不接受这么大的值时,按它的实际上限调低。' })}
            <div class="mn-srow"><div class="mn-lead"><span class="mn-lead-label mn-lead-label-s">独立 API</span>${dots}${switchHtml('set-capi', ca.enabled, '独立 API')}</div><div class="mn-row-sub">OpenAI 兼容端点,优先于上面的连接</div></div>
            <label class="mn-field"><span class="mn-field-label">Base URL</span><input class="mn-input" type="text" data-capi="baseUrl" value="${esc(ca.baseUrl)}" placeholder="https://…/v1" spellcheck="false"></label>
            <label class="mn-field"><span class="mn-field-label">API Key</span><input class="mn-input" type="password" data-capi="apiKey" value="${esc(ca.apiKey)}" autocomplete="off"></label>
            <label class="mn-field"><span class="mn-field-label">模型名</span><input class="mn-input" type="text" data-capi="model" value="${esc(ca.model)}" placeholder="模型 id" spellcheck="false"></label>
            <div class="mn-btn-row"><button class="mn-btn" data-action="fetch-models" ${models.loading ? 'disabled' : ''}>${I.ICON_REFRESH}<span>${models.loading ? '拉取中……' : '拉取模型列表'}</span></button></div>
            ${models.error ? `<p class="mn-hint mn-hint-err">${esc(models.error)}</p>` : ''}
            ${models.list.length ? `<div class="mn-models">${models.list.map(m => `<button class="mn-model${m === ca.model ? ' on' : ''}" data-action="pick-model" data-model="${esc(m)}">${esc(m)}</button>`).join('')}</div>` : ''}
        </section>
        <section class="mn-group">${secHead('数据')}
            <div class="mn-field"><span class="mn-field-label">清除这个聊天的记忆</span>
                <span class="mn-hint">删掉札记、长期记忆、锚点、折叠版本和补建进度,并恢复插件隐藏的楼层。聊天正文、这个聊天的「摘要来源」和设置页的所有选项(包括独立 API)都不受影响,不会变的事实也会保留。清除后可以重新补建。</span>
                <div class="mn-btn-row"><button class="mn-btn mn-btn-danger" data-action="clear-data" ${status.busy || !peekData(c) ? 'disabled' : ''}>${I.ICON_TRASH}<span>${ui.confirmClear ? '再点一次确认清除' : '清除数据'}</span></button></div></div>
        </section>`;
    }

    // ── 聊天搜索:顶栏的搜索按钮进来,主区域换成搜索框 + 结果,页签栏不变 ──
    function snippetHtml(sn) {
        let out = '', last = 0;
        for (const [a, b] of sn.marks) { out += esc(sn.text.slice(last, a)) + `<mark>${esc(sn.text.slice(a, b))}</mark>`; last = b; }
        return `${sn.pre ? '…' : ''}${out}${esc(sn.text.slice(last))}${sn.post ? '…' : ''}`;
    }
    function searchCard(r, sv) {
        const open = sv.cards.has(r.index);
        const shown = open ? r.snippets : r.snippets.slice(0, SNIPPETS_SHOWN);
        const isLast = sv.last?.floor === r.index;
        let html = `<section class="mn-sr-card${isLast ? ' last' : ''}" data-floor="${r.index}">
            <button class="mn-sr-top" data-action="jump" data-floor="${r.index}" data-from="search"><span class="mn-sr-no">第 ${r.index + 1} 楼</span><span class="mn-sr-who">${esc(r.name)}</span>${r.hidden ? '<span class="mn-sr-hid">已隐藏</span>' : ''}</button>`;
        shown.forEach((sn, k) => {
            html += `<button class="mn-sr-snip${isLast && sv.last.sn === k ? ' last' : ''}" data-action="jump" data-floor="${r.index}" data-from="search" data-sn="${k}">${snippetHtml(sn)}</button>`;
        });
        if (r.snippets.length > shown.length) html += `<button class="mn-link mn-link-l mn-sr-more" data-action="search-snips" data-floor="${r.index}"><span>展开本楼其余 ${r.snippets.length - shown.length} 处</span></button>`;
        return html + '</section>';
    }
    function searchPage(c) {
        const sv = ui.search;
        let html = `<div class="mn-sr-bar"><form class="mn-sr-form" data-form="search" role="search">
                <input class="mn-input" type="search" enterkeyhint="search" data-search="q" value="${esc(sv.q)}" placeholder="搜这个聊天的原文,多个词用空格隔开" aria-label="搜索当前聊天" autocomplete="off" spellcheck="false">
                <button class="mn-sr-go" type="submit" aria-label="搜索" title="搜索">${I.ICON_SEARCH}</button></form>
            <button class="mn-mini mn-sr-x" data-action="search-close" aria-label="关闭搜索" title="关闭搜索">${I.ICON_CLOSE}</button></div>`;
        if (sv.busy) return html + '<p class="mn-sr-state">正在搜索…</p>';
        if (!sv.results) return html + '<p class="mn-sr-state">搜的是每一楼的正文,思维链和状态栏不算在内。</p>';
        if (!sv.results.length) {
            if (!sv.noteHits.length) return html + '<p class="mn-sr-state">没有找到</p>';
            const btns = sv.noteHits.slice(0, NOTE_HITS_SHOWN).map(n => floorBtn(n.fi, rangeLabel(n.fi, n.ti))).join('');
            return html + `<div class="mn-sr-notes"><p>原文里没有找到。这些楼的札记里提到了:</p><div class="mn-sr-note-list">${btns}${sv.noteHits.length > NOTE_HITS_SHOWN ? `<span>等 ${sv.noteHits.length} 处</span>` : ''}</div></div>`;
        }
        const list = sv.desc ? sv.results.slice().reverse() : sv.results;
        const shown = sv.all ? list : list.slice(0, SEARCH_PAGE);
        html += `<div class="mn-sr-head"><span class="mn-sr-count">${sv.total} 楼命中</span><button class="mn-link mn-sr-order" data-action="search-order" aria-label="切换排序">${I.ICON_SWAP}<span>${sv.desc ? '最新在前' : '最早在前'}</span></button></div>`;
        html += shown.map(r => searchCard(r, sv)).join('');
        if (list.length > shown.length) html += `<button class="mn-btn mn-btn-wide" data-action="search-all">显示其余 ${list.length - shown.length} 楼</button>`;
        return html;
    }
    async function runSearch() {
        const sv = ui.search;
        const c = ctx();
        const terms = parseQuery(sv.q);
        root.querySelector('input[data-search="q"]')?.blur(); // 手机键盘收起,不挡结果
        if (!terms.length || !c.chat) return;                  // 空查询不搜
        const seq = ++sv.seq;
        Object.assign(sv, { busy: true, results: null, total: 0, noteHits: [], all: false, cards: new Set(), last: null });
        render();
        await new Promise(r => setTimeout(r, 16)); // 先让「正在搜索…」画出来:几百楼首次净化要一会儿
        let res = null;
        try { res = await searchChat(c, terms, getSettings(c).excludeTags, () => seq !== sv.seq || ui.search !== sv); }
        catch (err) { console.warn('[Mnemosyne] 搜索失败', err); if (seq === sv.seq && ui.search === sv) { sv.busy = false; toast('搜索失败:' + (err?.message || err)); } return; }
        if (!res || seq !== sv.seq || ui.search !== sv) return; // 期间又搜了一次,或者切了聊天
        sv.busy = false; sv.results = res.results; sv.total = res.total;
        if (!res.total) sv.noteHits = searchCapsules(c, peekData(c), terms); // 只在 0 条时看一眼札记
        pendingTop = 0;
        if (isOpen()) render();
    }
    /** 切换聊天:搜索词、结果、净化缓存都清掉,退出搜索视图。 */
    function resetChat() {
        const was = ui.search.open || ui.tf.open;
        ui.search = newSearch();
        resetTextFix(); // 清单跟着聊天走(存在各自的聊天数据里);视图和改到一半的建议句只属于刚才那个聊天
        ui.factEdit = null; ui.factDel = null; ui.factAdd = ''; ui.factsHint = ''; // 事实输入框里带过来还没添加的字也只属于刚才那个聊天
        clearSearchCache();
        if (was) pendingTop = 0;
        if (was && isOpen()) render();
    }

    // ── 渲染 ──
    function render() {
        if (!root) return;
        panelStats.renders++;
        const c = ctx();
        const s = getSettings(c);
        root.dataset.theme = resolveTheme(s);
        beginEvent(c);
        let content = '';
        if (!c.chatMetadata) content = `<section class="mn-empty"><p>请先打开一个聊天。</p></section>`;
        else if (ui.search.open) content = searchPage(c);
        else if (ui.tf.open) content = textFixPage(c);
        else if (page === 'home') content = homePage(c, s);
        else if (page === 'capsules') content = capsulesPage(c, s);
        else if (page === 'threads') content = threadsPage(c);
        else if (page === 'memory') content = memoryPage(c, s);
        else content = settingsPage(c, s);
        const scroller = body;
        const top = pendingTop ?? (scroller?.scrollTop || 0); // 后台重绘时原地不动,正在看的搜索结果不会被滚回顶上
        pendingTop = null;
        root.querySelector('.mn-head-search')?.classList.toggle('on', ui.search.open);
        root.querySelector('.mn-main').innerHTML = content;
        root.querySelector('.mn-main').scrollTop = top;
        // 伏笔页签:有待确认的线时小圆点亮成空心圈(当前页的点是实心;两样都有时是带圈的实心点)
        const asks = c.chatMetadata ? pendingAskCount(peekData(c)) : 0;
        root.querySelector('.mn-tabs').innerHTML = TABS.map(t => {
            const ask = t.id === 'threads' && asks > 0;
            return `<button class="mn-tab${t.id === page ? ' active' : ''}${ask ? ' ask' : ''}" data-action="tab" data-page="${t.id}" aria-current="${t.id === page}"${ask ? ` aria-label="${t.label}(${asks} 条等你确认)"` : ''}><span class="mn-tab-ico">${t.icon}</span><span class="mn-tab-label">${t.label}</span><span class="mn-tab-dot"></span></button>`;
        }).join('');
        const toastEl = root.querySelector('.mn-toast');
        toastEl.textContent = ui.toast; toastEl.classList.toggle('show', !!ui.toast);
        for (const ta of root.querySelectorAll('textarea[data-grow]')) growArea(ta); // 逐条的输入框随内容长高
        if (ui.factsFocus) { // 从锚点、提醒钉过来:滚到事实块最下面的输入框,光标落在追加的那一行末尾
            ui.factsFocus = false;
            const ta = root.querySelector('textarea[data-edit="fact-add"]');
            if (ta) {
                // 自己算滚动量(理由同 mem-jump):把输入框放到主区域靠上三分之一处,上面还看得到几条已有的事实
                body.scrollTop += ta.getBoundingClientRect().top - body.getBoundingClientRect().top - body.clientHeight / 3;
                ta.focus({ preventScroll: true }); ta.setSelectionRange(ta.value.length, ta.value.length);
            }
        }
        if (ui.factEditFocus) { // 刚点了某一条事实的笔:光标放进这一行的输入框末尾,不滚动页面
            ui.factEditFocus = false;
            const ta = root.querySelector('textarea[data-edit="fact"]');
            if (ta) { ta.focus({ preventScroll: true }); ta.setSelectionRange(ta.value.length, ta.value.length); }
        }
        if (ui.secFocus) { // 刚点了某一节的笔:光标放进这一节的文本框,不滚动页面
            ui.secFocus = false;
            root.querySelector('textarea[data-edit="sec"]')?.focus({ preventScroll: true });
        }
    }

    /** 多行输入框随内容长高(逐条改事实、加事实、原文修正的建议句)。 */
    function growArea(ta) {
        ta.style.height = 'auto';
        ta.style.height = (ta.scrollHeight + 2) + 'px';
    }

    function scheduleRender() {
        if (!isOpen() || raf) return;
        raf = requestAnimationFrame(() => {
            raf = 0;
            const a = shadow?.activeElement;
            if (a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT')) return; // 正在输入,不重绘打断
            render();
        });
    }

    function toast(msg) {
        ui.toast = msg; render();
        setTimeout(() => { if (ui.toast === msg) { ui.toast = ''; if (isOpen()) render(); } }, 2600);
    }

    // ── 动作 ──
    async function doAction(action, el) {
        const c = ctx();
        const s = getSettings(c);
        const id = el?.dataset?.id;
        switch (action) {
            case 'close': close(); return;
            case 'jump': {
                const index = Number(el.dataset.floor);
                const sv = ui.search;
                let find;
                if (el.dataset.from === 'search' && sv.results) {
                    const sn = el.dataset.sn != null ? Number(el.dataset.sn) : null;
                    const hit = sn != null ? sv.results.find(x => x.index === index)?.snippets[sn] : null;
                    if (hit) find = [hit.core, hit.word]; // 先找摘录的核心部分,再退到只找命中词
                    sv.last = { floor: index, sn };          // 从原文回来一眼知道看到哪了
                } else if (el.dataset.find) find = [el.dataset.find]; // 原文修正的条目:跳到之后对准那一句(面板收起,再打开还在原来的视图)
                const r = await jumpToFloor(c, index, { find, onStart: close });
                if (r.ok || r.reason === 'busy') return;
                if (!isOpen()) open(); // 指令执行失败时面板已经收起:重新打开再提示
                toast(r.reason === 'missing' ? `第 ${index + 1} 楼已不存在(当前共 ${r.total} 楼)` : '这个版本的酒馆不支持跳转楼层');
                return;
            }
            case 'search-open': {
                const sv = ui.search;
                if (sv.open || !c.chatMetadata) return;
                sv.open = true; sv.backTop = body.scrollTop; pendingTop = 0;
                ui.editingCap = null; ui.editingSec = null; ui.factEdit = null; ui.factDel = null; ui.confirmDel = null;
                render();
                if (!sv.results && !sv.busy) root.querySelector('input[data-search="q"]')?.focus(); // 还没有结果:直接可以打字
                return;
            }
            case 'search-close': ui.search.open = false; pendingTop = ui.search.backTop; render(); return;
            case 'search-order': ui.search.desc = !ui.search.desc; render(); return; // 只把现有结果倒过来,不重新搜
            case 'search-all': ui.search.all = true; render(); return;
            case 'search-snips': ui.search.cards.add(Number(el.dataset.floor)); render(); return;
            case 'tab':
                if (ui.search.open) { ui.search.open = false; pendingTop = el.dataset.page === page ? ui.search.backTop : 0; } // 点页签也等于关掉搜索视图
                if (ui.tf.open) { ui.tf.open = false; pendingTop = el.dataset.page === page ? ui.tf.backTop : 0; } // 原文修正视图同理
                page = el.dataset.page; ui.editingCap = null; ui.editingSec = null; ui.factEdit = null; ui.factDel = null; ui.confirmDel = null; render(); return;
            case 'toggle-auto': s.autoRecord = !s.autoRecord; saveSettings(c); if (s.autoRecord) kick(c, 0); render(); return;
            case 'backfill': {
                render(); const r = await startBackfill(c); if (r?.skipped) toast('有任务正在进行'); render(); return;
            }
            case 'stop': stopBackfill(); render(); return;
            case 'retry-skipped': clearSkipped(c); pushNotice('已清除跳过标记,点「补建历史」或等下一条消息重新记录'); render(); return;
            case 'restore-hidden':
                if (!ui.confirmRestore) { ui.confirmRestore = true; render(); setTimeout(() => { ui.confirmRestore = false; if (isOpen()) render(); }, 4000); return; }
                ui.confirmRestore = false;
                { const n = restoreAll(c); toast(n ? `已恢复 ${n} 层` : '没有需要恢复的楼层'); }
                return;
            case 'clear-data': {
                if (!ui.confirmClear) { ui.confirmClear = true; render(); setTimeout(() => { ui.confirmClear = false; if (isOpen()) render(); }, 4000); return; }
                ui.confirmClear = false;
                const r = clearChatData(c);
                ui.expanded.clear(); ui.editingCap = null; ui.editingSec = null; ui.factEdit = null; ui.factDel = null; ui.confirmDel = null;
                if (!r?.skipped) resetTextFix(); // 清单跟着清掉了(改过正文的留底还在,事实块下面照旧能撤回)
                toast(r?.skipped ? '有任务正在进行,请先停止' : `已清除${r.unhidden ? `,恢复了 ${r.unhidden} 层` : ''}`);
                return;
            }
            case 'toggle-cap': ui.expanded.has(id) ? ui.expanded.delete(id) : ui.expanded.add(id); ui.confirmDel = null; render(); return;
            case 'more-caps': ui.capLimit += 30; render(); return;
            case 'edit-cap': ui.editingCap = id; render(); return;
            case 'cancel-edit': ui.editingCap = null; ui.editingSec = null; render(); return;
            case 'save-cap': {
                const d = peekData(c), cap = d?.capsules.find(x => x.id === id);
                if (cap) {
                    cap.title = root.querySelector('[data-edit="title"]').value.trim();
                    const dv = normalizeDate(root.querySelector('[data-edit="date"]').value);
                    if (dv) cap.date = dv; else delete cap.date;
                    cap.text = root.querySelector('[data-edit="text"]').value.trim();
                    cap.tokens = estimateTokens(cap.title ? `${cap.title}:${cap.text}` : cap.text); // 和记录时一样,标题也算进去
                    scheduleSave(c); refreshInject(c);
                }
                ui.editingCap = null; render(); return;
            }
            case 'delete-cap': {
                if (ui.confirmDel !== id) { ui.confirmDel = id; render(); return; }
                ui.confirmDel = null;
                const d = peekData(c);
                const k = d ? d.capsules.findIndex(x => x.id === id) : -1;
                if (k >= 0) {
                    d.capsules.splice(k, 1);
                    pruneAlerts(d); // 它名下的不一致提醒一并清掉
                    beginEvent(c);
                    reconcile(c, s.reserve);
                    scheduleSave(c); refreshInject(c); kick(c, 0);
                }
                render(); return;
            }
            case 'rewrite-cap': {
                toast('按原文重写中……');
                try { const r = await rewriteCapsule(c, id); toast(r?.ok ? '已重写' : '没有重写(任务繁忙或内容已变)'); }
                catch (err) { toast('重写失败:' + (err?.message || err)); }
                render(); return;
            }
            case 'edit-sec': {
                const mem = peekData(c)?.memory;
                if (!mem || !MEM_SHOWN.includes(el.dataset.key)) return;
                ui.editingSec = el.dataset.key; ui.secDraft = sectionEditText(c, mem, el.dataset.key); ui.secFocus = true;
                ui.factEdit = null; ui.factDel = null;
                render(); return;
            }
            case 'save-sec': {
                const key = ui.editingSec;
                const ta = root.querySelector('textarea[data-edit="sec"]');
                if (key && ta) await saveSection(c, key, ta.value);
                ui.editingSec = null; ui.secDraft = ''; render(); return;
            }
            case 'mem-jump': {
                const el2 = root.querySelector(`[data-block="${el.dataset.key}"]`);
                if (!el2) return;
                // 自己算滚动量,不用 scrollIntoView:真酒馆的页面带 transform,scrollIntoView 可能连外层一起滚
                const bar = root.querySelector('.mn-jump');
                const off = el2.getBoundingClientRect().top - body.getBoundingClientRect().top - (bar ? bar.offsetHeight : 0) - 6;
                body.scrollTop += off;
                return;
            }
            case 'toggle-person': { const k = el.dataset.key; ui.peopleOpen.has(k) ? ui.peopleOpen.delete(k) : ui.peopleOpen.add(k); render(); return; }
            case 'toggle-idle-people': ui.peopleIdleOpen = !ui.peopleIdleOpen; render(); return;
            case 'th-view': ui.thView = el.dataset.view === 'done' ? 'done' : 'open'; pendingTop = 0; render(); return;
            case 'th-kind': ui.thKind = el.dataset.kind || ''; ui.thLimit = 20; render(); return;
            case 'th-toggle': ui.thOpen.has(id) ? ui.thOpen.delete(id) : ui.thOpen.add(id); render(); return;
            case 'th-idle': ui.thIdleOpen = !ui.thIdleOpen; render(); return;
            case 'th-more': ui.thLimit += 20; render(); return;
            case 'th-light': {
                const r = setThreadLit(c, id);
                if (r === 'limit') toast(`最多同时点亮 ${THREAD_LIT_MAX} 条`); else render();
                return;
            }
            case 'th-soon': setThreadSoonOff(c, id); render(); return;
            case 'th-confirm': confirmThread(c, id); ui.thOpen.delete(id); render(); return;
            case 'th-deny': denyThread(c, id); render(); return;
            case 'th-close':
                if (closeThread(c, id)) { ui.thOpen.delete(id); render(); } else toast('折叠过一次之后才能手动标记');
                return;
            case 'th-drop':
                if (dropThread(c, id)) { ui.thOpen.delete(id); render(); } else toast('折叠过一次之后才能手动标记');
                return;
            case 'th-aside': ui.thAsideOpen = !ui.thAsideOpen; render(); return;
            case 'th-reopen': reopenThread(c, id); render(); return;
            case 'th-pin': {
                const t = openThreads(peekData(c)).find(x => x.id === id);
                if (t) pinToFacts(c, t.t, FACTS_PIN_HINT);
                return;
            }
            // ── 事实一条一条:改、删(要确认)、加 ──
            case 'fact-edit': {
                const f = factsOf(peekData(c))[Number(el.dataset.k)];
                if (f === undefined) return;
                ui.factEdit = f; ui.factDraft = f; ui.factEditFocus = true; ui.factDel = null; ui.editingSec = null;
                render(); return;
            }
            case 'fact-cancel': ui.factEdit = null; ui.factDraft = ''; render(); return;
            case 'fact-save': {
                const ta = root.querySelector('textarea[data-edit="fact"]');
                const text = ta ? ta.value : ui.factDraft;
                if (!text.trim()) { toast('内容是空的。要删掉这一条,先取消再点右边的叉'); return; }
                if (ui.factEdit !== null) editFact(c, ui.factEdit, text);
                ui.factEdit = null; ui.factDraft = ''; render(); return;
            }
            case 'fact-del': {
                const f = factsOf(peekData(c))[Number(el.dataset.k)];
                if (f === undefined) return;
                ui.factDel = f; ui.factEdit = null; render(); return;
            }
            case 'fact-del-no': ui.factDel = null; render(); return;
            case 'fact-del-ok': {
                const f = factsOf(peekData(c))[Number(el.dataset.k)];
                if (f !== undefined && f === ui.factDel) removeFact(c, f); // 只删正在确认的那一条
                ui.factDel = null; render(); return;
            }
            case 'fact-add': {
                const ta = root.querySelector('textarea[data-edit="fact-add"]');
                const text = ta ? ta.value : ui.factAdd;
                if (!text.trim()) return;
                const n = addFacts(c, text);
                ui.factAdd = ''; ui.factsHint = '';
                if (n) render(); else toast('这几条已经有了');
                return;
            }
            // ── 原文修正 ──
            case 'tf-open': {
                const f = factsOf(peekData(c))[Number(el.dataset.k)];
                if (f === undefined) return;
                const keep = ui.tf.fact === f ? ui.tf.drafts : new Map(); // 同一条事实再进来:改到一半的建议句还在
                ui.tf = { ...newTextFix(), open: true, fact: f, drafts: keep, backTop: body.scrollTop };
                if (textFixOf(peekData(c))?.fact !== f) ui.tf.plan = planTextFix(c, f); // 还没查过这一条:先报数,等用户点「开始」
                pendingTop = 0;
                render(); return;
            }
            case 'tf-close': ui.tf.open = false; pendingTop = ui.tf.backTop; render(); return;
            case 'tf-plan': ui.tf.plan = planTextFix(c, ui.tf.fact, { wide: el.dataset.wide === '1' }); render(); return; // 只算不发
            case 'tf-plan-cancel': ui.tf.plan = null; render(); return;
            case 'tf-stop': stopTextFix(); render(); return;
            case 'tf-start': {
                const tv = ui.tf;
                if (!tv.plan || !tv.plan.floors) return;
                try {
                    const r = await scanTextFixExclusive(c, tv.fact, { wide: tv.plan.wide });
                    if (ui.tf !== tv) return; // 期间切了聊天
                    if (r?.skipped) toast(r.skipped === 'busy' ? '有任务正在进行' : '聊天已变化,没有查');
                    else {
                        tv.plan = null; tv.drafts = new Map();
                        toast(r.none ? '没有要读的楼' : `${r.stopped ? '已停下。' : ''}读了 ${r.floors} 楼,列出 ${r.found} 处`);
                    }
                } catch (err) {
                    if (ui.tf !== tv) return;
                    if (err?.partial) { tv.plan = null; tv.drafts = new Map(); }
                    toast('读原文时请求失败:' + (err?.message || err?.error?.message || err) + (err?.partial ? `。之前读的 ${err.partial.floors} 楼的结果留着` : '。可以再点一次「开始」'));
                }
                if (isOpen()) render();
                return;
            }
            case 'tf-apply': {
                const ta = [...root.querySelectorAll('textarea[data-edit="tf-to"]')].find(x => x.dataset.id === id);
                const text = ta ? ta.value : (ui.tf.drafts.get(id) ?? '');
                const r = await applyTextFix(c, id, text); // 只改这一条;写之前在里面重新核对原句
                if (r.ok) ui.tf.drafts.delete(id);
                toast(r.ok ? `已改第 ${r.floor} 楼` : r.msg);
                return;
            }
            case 'tf-skip': skipTextFix(c, id); ui.tf.drafts.delete(id); render(); return;
            case 'tf-unskip': unskipTextFix(c, id); render(); return;
            case 'tf-undo': {
                const r = await undoTextFix(c, id);
                toast(r.ok ? `已撤回第 ${r.floor} 楼的改动` : r.msg);
                return;
            }
            case 'toggle-tedits': ui.teditsOpen = !ui.teditsOpen; render(); return;
            case 'pin-anchor': {
                const a = activeAnchors(peekData(c)).find(x => x.id === id);
                if (a) pinToFacts(c, a.k === '物品' && a.d ? `${a.t}(${a.d})` : a.t, FACTS_PIN_HINT);
                return;
            }
            case 'alert-dismiss': dismissAlert(c, id); render(); return;
            case 'alert-date': adoptAlertDate(c, id); render(); return;
            case 'alert-pin-was': case 'alert-pin-now': {
                const a = alertsOf(peekData(c)).find(x => x.id === id);
                if (!a) return;
                const line = `${a.about}:${action === 'alert-pin-was' ? a.was : a.now}`;
                dismissAlert(c, id);
                pinToFacts(c, line);
                return;
            }
            case 'alerts-more': ui.alertsOpen = !ui.alertsOpen; render(); return;
            case 'toggle-fixes': ui.fixesOpen = !ui.fixesOpen; render(); return;
            case 'check-facts': {
                toast('核对中……');
                try {
                    const r = await checkFactsExclusive(c);
                    if (r?.skipped) toast(r.skipped === 'busy' ? '有任务正在进行' : '聊天已变化,没有核对');
                    else toast(r.fixed ? `已按事实改正 ${r.fixed} 处记录` : '没有发现与事实矛盾的记录');
                } catch (err) { toast('核对失败:' + (err?.message || err?.error?.message || err) + '。可以再点一次「核对记录」重试'); }
                render(); return;
            }
            case 'undo-fold': {
                const ok = undoFold(c);
                toast(ok ? `已撤销,还可撤销 ${undoableCount(peekData(c))} 次` : '没有可撤销的折叠');
                return;
            }
            case 'retire-anchor': retireAnchor(c, id); render(); return;
            case 'restore-anchor': restoreAnchor(c, id); render(); return;
            case 'toggle-sec': ui.memOpen.has(el.dataset.key) ? ui.memOpen.delete(el.dataset.key) : ui.memOpen.add(el.dataset.key); render(); return;
            case 'toggle-retired': ui.retiredOpen = !ui.retiredOpen; render(); return;
            case 'more-anchors': { const k = el.dataset.kind; ui.anchorLimits[k] = (ui.anchorLimits[k] || ANCHOR_STEP) + ANCHOR_STEP; render(); return; }
            case 'toggle-akind': { const k = el.dataset.kind; ui.anchorOpen.has(k) ? ui.anchorOpen.delete(k) : ui.anchorOpen.add(k); render(); return; }
            case 'fold-now': {
                toast('折叠中……');
                try { const r = await foldNowExclusive(c); toast(r?.folded ? `已折叠 ${r.folded} 则札记${r.polished ? '' : '(本次用了草稿)'}` : '没有折叠'); }
                catch (err) { toast('折叠失败:' + (err?.message || err)); }
                render(); return;
            }
            case 'tidy-anchors': {
                toast('整理中……');
                try {
                    const r = await tidyAnchorsExclusive(c);
                    if (r?.skipped) toast(r.skipped === 'busy' ? '有任务正在进行' : '聊天已变化,没有整理');
                    else if (r.resolved) { ui.retiredOpen = true; toast(r.partial ? `整理到一半失败,已撤下 ${r.resolved} 条` : `整理完成,撤下 ${r.resolved} 条`); }
                    else toast(r.partial ? '整理失败' : '整理完成,没有需要撤下的条目');
                } catch (err) { toast('整理失败:' + (err?.message || err)); }
                render(); return;
            }
            case 'toggle-src': ui.srcOpen = !ui.srcOpen; render(); return;
            case 'toggle-inj': ui.injOpen = !ui.injOpen; render(); return;
            case 'src-mode': setSource(c, { mode: el.dataset.mode }); render(); return;
            case 'src-detect': ui.scan = detectCandidates(c); render(); return;
            case 'scan-tags': ui.tagScan = detectCandidates(c); render(); return;
            case 'pick-sum': {
                const rule = el.dataset.kind === 'details' ? { type: 'details', title: el.dataset.val } : { type: 'tag', tag: el.dataset.val };
                setSource(c, { mode: 'extract', rule }); render(); return;
            }
            case 'pick-fore': {
                const cur = sourceOf(peekData(c)).foreshadowTag;
                setSource(c, { foreshadowTag: cur === el.dataset.val ? '' : el.dataset.val }); render(); return;
            }
            case 'src-apply': {
                const type = root.querySelector('[data-src="ruleType"]').value;
                const val = root.querySelector('[data-src="ruleValue"]').value.trim();
                const fore = root.querySelector('[data-src="fore"]').value.trim();
                if (!val || (type === 'tag' && !isNameOk(val))) { toast('标签名只能是字母、数字、下划线、连字符或汉字'); return; }
                if (fore && !isNameOk(fore)) { toast('伏笔标签名不合法'); return; }
                setSource(c, { rule: type === 'details' ? { type, title: val } : { type, tag: val }, foreshadowTag: fore });
                toast('已应用'); return;
            }
            case 'set-enabled': {
                s.enabled = !s.enabled; saveSettings(c); onSettingsChanged?.();
                const hidden = peekData(c)?.hiddenIds?.length || 0;
                if (!s.enabled && hidden) toast(`已关闭。还有 ${hidden} 楼处于隐藏状态,模型现在看不到它们,也看不到记忆`);
                else render();
                return;
            }
            case 'set-fab': s.showFab = !s.showFab; saveSettings(c); onSettingsChanged?.(); render(); return;
            case 'set-capi': s.customApi.enabled = !s.customApi.enabled; saveSettings(c); onSettingsChanged?.(); render(); return;
            case 'fetch-models': {
                ui.models = { loading: true, list: ui.models.list, error: '' }; render();
                try {
                    const list = await fetchCustomApiModels(s.customApi);
                    ui.models = { loading: false, list, error: list.length ? '' : '服务商没有返回任何模型' };
                } catch (err) {
                    ui.models = { loading: false, list: [], error: err instanceof TypeError ? '连不上(可能是网络或跨域限制)' : (err?.message || String(err)) };
                }
                render(); return;
            }
            case 'pick-model': s.customApi.model = el.dataset.model; saveSettings(c); onSettingsChanged?.(); render(); return;
        }
    }

    function onChange(e) {
        const c = ctx();
        const s = getSettings(c);
        const t = e.target;
        if (t.dataset.capi) { s.customApi[t.dataset.capi] = t.value.trim(); saveSettings(c); onSettingsChanged?.(); return; }
        if (t.dataset.excl) { // 勾选 ⇄ 手动输入框同步:都落在 excludeTags 上
            const list = parseExcludeTags(s.excludeTags);
            const k = list.indexOf(t.dataset.excl);
            if (t.checked && k < 0) list.push(t.dataset.excl);
            if (!t.checked && k >= 0) list.splice(k, 1);
            s.excludeTags = list.join(', ');
            saveSettings(c); render(); return;
        }
        const key = t.dataset.set;
        if (!key) return;
        let redraw = false;
        if (key === 'injectBudgetPct') {
            const v = Math.min(80, Math.max(1, Number(t.value) || 25));
            s.injectBudgetRatio = v / 100;
        } else if (key === 'injectDepth') {
            s.injectDepth = t.value === '' ? null : Math.max(0, Math.floor(Number(t.value) || 0));
        } else if (t.dataset.num) {
            const def = DEFAULT_SETTINGS[key];
            let v = Number(t.value);
            if (!Number.isFinite(v)) v = def;
            v = Math.min(Number(t.max) || v, Math.max(Number(t.min) || 0, Math.floor(v)));
            s[key] = v; t.value = v;
        } else if (key === 'recordLang') {
            // 同时记到当前预设名下和「上次选的」:预设改名、另存成新版本后,新名字沿用这次的选择
            const name = currentPresetName(c);
            if (name) s.presetLang[name] = t.value;
            s.recordLang = t.value;
            redraw = true;
        } else if (['injectPosition', 'injectRole'].includes(key)) {
            s[key] = Number(t.value);
        } else {
            s[key] = t.value;
            redraw = key === 'theme' || key === 'injectMode' || key === 'excludeTags';
        }
        saveSettings(c);
        refreshInject(c);
        onSettingsChanged?.();
        if (redraw) render();
    }

    function onClick(e) {
        const el = e.target.closest('[data-action]');
        if (el && !el.disabled) { doAction(el.dataset.action, el).catch(err => console.warn('[Mnemosyne] 操作失败', err)); return; }
        if (e.target.classList?.contains('mn-backdrop')) close();
    }

    // ── 挂载与开合 ──
    function mount() {
        host = document.createElement('div');
        host.id = 'mnemosyne-host';
        host.style.cssText = 'position:fixed;top:0;left:0;width:100vw;height:100vh;height:100dvh;z-index:2147483000;display:none;'; // 同 panel.css 注释:真酒馆里 inset:0 会算出 0 高
        document.body.appendChild(host);
        shadow = host.attachShadow({ mode: 'open' });
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        // 带上版本号:不带的话浏览器会一直用缓存里旧版的样式表,更新后新加的界面元素没有样式(v0.7.0 的搜索按钮就这样叠在关闭按钮底下看不见)
        link.href = `${CSS_URL}?v=${encodeURIComponent(globalThis.__MNEMO_VERSION || '')}`;
        shadow.appendChild(link);
        root = document.createElement('div');
        root.className = 'mn-root';
        root.innerHTML = `<div class="mn-backdrop"></div>
            <div class="mn-sheet" role="dialog" aria-label="Mnemosyne">
                ${head()}
                <main class="mn-main"></main>
                <nav class="mn-tabs"></nav>
                <div class="mn-toast" role="status"></div>
            </div>`;
        shadow.appendChild(root);
        body = root.querySelector('.mn-main');
        root.addEventListener('click', onClick);
        root.addEventListener('change', onChange);
        root.addEventListener('input', (e) => {
            const ed = e.target?.dataset?.edit;
            if (ed === 'fact') ui.factDraft = e.target.value;        // 重绘时编辑中的内容不丢
            if (ed === 'fact-add') { ui.factAdd = e.target.value; if (!e.target.value.trim()) ui.factsHint = ''; } // 带过来的那条被删光了:那句提示下次重绘时也收掉
            if (ed === 'tf-to') { // 建议句改到一半:记住草稿,并当场更新这一条的「照改」能不能点(空的、和原句一样的不能点)
                const tid = e.target.dataset.id;
                ui.tf.drafts.set(tid, e.target.value);
                const it = textFixOf(peekData(ctx()))?.items.find(x => x.id === tid);
                const btn = [...root.querySelectorAll('[data-action="tf-apply"]')].find(x => x.dataset.id === tid);
                if (it && btn) btn.disabled = !tfValid(e.target.value, it.quote);
            }
            if (e.target?.dataset?.grow) growArea(e.target);
            if (e.target?.dataset?.edit === 'sec') ui.secDraft = e.target.value;
            if (e.target?.dataset?.search === 'q') ui.search.q = e.target.value;
        });
        root.addEventListener('submit', (e) => { // 搜索框:回车和点搜索按钮都走这里
            if (e.target?.dataset?.form !== 'search') return;
            e.preventDefault();
            runSearch().catch(err => console.warn('[Mnemosyne] 搜索失败', err));
        });
    }

    function isOpen() { return !!host && host.style.display !== 'none'; }
    function open(p) {
        if (!host) mount();
        const wasOpen = isOpen();
        if (p) { page = p; ui.search.open = false; ui.tf.open = false; }
        else if (!wasOpen && closedTop !== null) pendingTop = closedTop; // 收起再打开:回到原来的滚动位置(搜索结果看到哪了还在哪)
        closedTop = null;
        host.style.display = 'block';
        unsub = unsub || subscribe(scheduleRender);
        try {
            mql = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
            mql?.addEventListener?.('change', scheduleRender);
        } catch { mql = null; }
        render();
    }
    function close() {
        if (!host) return;
        if (isOpen()) closedTop = body.scrollTop;
        host.style.display = 'none';
        unsub?.(); unsub = null;
        try { mql?.removeEventListener?.('change', scheduleRender); } catch { /* ignore */ }
        mql = null;
        cancelAnimationFrame(raf); raf = 0;
        ui.editingCap = null; ui.editingSec = null; ui.factEdit = null; ui.factDel = null; ui.confirmDel = null;
    }
    function toggle() { isOpen() ? close() : open(); }
    function goto(p) { page = p; ui.search.open = false; ui.tf.open = false; if (isOpen()) render(); }

    return { open, close, toggle, isOpen, goto, resetChat, refresh: scheduleRender, renderNow: render };
}
