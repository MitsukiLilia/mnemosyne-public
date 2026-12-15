// 跳到某一楼,以及跳走之后的「回到最新」按钮。
// 跳转本身交给酒馆自带的 /chat-jump(它会把没加载的楼补加载出来、滚过去、闪高亮),这里不另写加载逻辑;
// 本模块只管:事先判断楼层在不在、加载期间的小提示、跳到之后尽力对准某段文字(停下后再核对一次)、回到最新。
// 状态全在内存里,提示条和按钮都挂在 document.body 上(面板此时已经收起,悬浮球也可能被关掉)。

import { ICON_LATEST } from '../ui/icons.js';

const NEAR_BOTTOM = 80; // 离底部这么近以内算「在底部」
const TIP_ID = 'mnemosyne-jump-tip';
const LATEST_ID = 'mnemosyne-latest';
const LATEST_H = 40, LATEST_W = 76; // 按钮的高和宽(和 style.css 里写死的一致),定位时要用

let busy = false;      // 同一时间只跑一次跳转
let gen = 0;           // 切换聊天时加一:还在路上的那次跳转回来后不再摆按钮
let latestOff = null;  // 撤掉「回到最新」的滚动监听

const chatBox = () => document.getElementById('chat');
const mesEl = (index) => document.querySelector(`#chat .mes[mesid="${index}"]`);

function showTip(index) {
    hideTip();
    const el = document.createElement('div');
    el.id = TIP_ID;
    el.setAttribute('role', 'status');
    el.textContent = `正在加载到第 ${index + 1} 楼…`;
    document.body.appendChild(el);
}
function hideTip() { document.getElementById(TIP_ID)?.remove(); }

function removeLatest() {
    latestOff?.(); latestOff = null;
    document.getElementById(LATEST_ID)?.remove();
}

const distToBottom = (box) => box.scrollHeight - box.clientHeight - box.scrollTop;

/** 某个矩形在聊天区里对应的滚动位置(和酒馆 /chat-jump 同一种算法)。 */
const topOf = (box, rect) => rect.top - box.getBoundingClientRect().top + box.scrollTop;

/**
 * 「回到最新」:只在通过本插件跳转之后出现。destTop 是这次跳转最终会停在的滚动位置。
 * 跳完仍在底部附近就不显示。用户自己滚回底部时自动消失,但这个判断要等聊天区先离开底部才生效:
 * 跳转是从底部出发的平滑滚动,按钮出现时多半还在底部,马上判断会让它刚出现就把自己收掉。
 */
function showLatest(box, destTop) {
    removeLatest();
    if (!box) return;
    const max = Math.max(0, box.scrollHeight - box.clientHeight);
    const dest = Math.min(Math.max(0, destTop ?? box.scrollTop), max);
    if (max - dest <= NEAR_BOTTOM) return;
    const el = document.createElement('button');
    el.id = LATEST_ID;
    el.type = 'button';
    el.innerHTML = `${ICON_LATEST}<span>最新</span>`;
    try { // 贴着聊天区的右下角(输入栏在聊天区下面);取不到位置时用样式表里的默认位置
        // 只用 top / left 定位:真酒馆的 html 带 transform 且高度为 0,fixed 元素的 bottom 会从那个 0 高的框算起,按钮跑到屏幕外
        const r = box.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
            el.style.top = Math.max(8, Math.round(r.bottom - 12 - LATEST_H)) + 'px';
            el.style.left = Math.max(8, Math.round(r.right - 12 - LATEST_W)) + 'px';
        }
    } catch { /* 用默认位置 */ }
    let left = distToBottom(box) > NEAR_BOTTOM;
    const onScroll = () => {
        const far = distToBottom(box) > NEAR_BOTTOM;
        if (!left) { left = far; return; }
        if (!far) removeLatest();
    };
    box.addEventListener('scroll', onScroll, { passive: true });
    latestOff = () => box.removeEventListener('scroll', onScroll);
    el.addEventListener('click', () => { box.scrollTop = box.scrollHeight; removeLatest(); });
    document.body.appendChild(el);
}

// 收起的折叠块里的文字看不见(块自己的标题行除外)
function isVisible(el, stop) {
    if (el.tagName === 'DETAILS' && !el.open) return false; // 直接写在收起的折叠块里的文字
    for (let p = el; p && p !== stop; p = p.parentElement) {
        const d = p.parentElement;
        if (d && d.tagName === 'DETAILS' && !d.open && p.tagName !== 'SUMMARY') return false;
    }
    return el.getClientRects().length > 0;
}

/**
 * 在那一楼渲染出来的正文里找含指定文字的文本节点,返回它在屏幕上的矩形;找不到返回 null。
 * finds 按顺序试(先长的核心部分,再只找命中词)。页面上是美化或译文之后的样子,对不上是正常的。
 */
function findRect(index, finds) {
    const root = mesEl(index)?.querySelector('.mes_text');
    if (!root) return null;
    for (const raw of finds) {
        const needle = String(raw || '').toLowerCase();
        if (!needle) continue;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const at = node.nodeValue.toLowerCase().indexOf(needle);
            if (at < 0) continue;
            const el = node.parentElement;
            if (!el || !isVisible(el, root)) continue;
            let rect = null;
            try { const r = document.createRange(); r.setStart(node, at); r.setEnd(node, Math.min(node.nodeValue.length, at + needle.length)); rect = r.getBoundingClientRect(); } catch { rect = null; }
            if (!rect || (!rect.width && !rect.height)) rect = el.getBoundingClientRect();
            return rect;
        }
    }
    return null;
}

/** 把命中的那段文字放到屏幕中间的滚动位置;找不到返回 null。 */
function findTop(box, index, finds) {
    if (!box) return null;
    const rect = findRect(index, finds);
    return rect ? Math.max(0, topOf(box, rect) - (box.clientHeight - rect.height) / 2) : null;
}

// ── 落地后的核对 ──
// 跳转按出发时的楼层高度算好落点,但滚动途中别的东西(离屏楼层的估计高度醒来、图片晚加载、折叠块、译文插进来)
// 会让上方楼层变高变矮,停下来时目标就偏了。所以等滚动停下,看一眼目标在不在该在的地方,不在就按现在的高度重算、直接定位。
const SETTLE_QUIET = 200;  // 连续这么久没有滚动事件算停下
const SETTLE_MAX = 3000;   // 每一轮最多等这么久
const MAX_RETRY = 3;       // 最多重新定位几次
const USER_EVENTS = ['wheel', 'touchstart', 'keydown', 'pointerdown'];
let cancelWait = null;     // 切换聊天时提前结束正在进行的等待

/**
 * 等聊天区的滚动停下来:连续 SETTLE_QUIET 毫秒没有 scroll 事件算停(滚动根本没发生时,从开始等算起)。
 * 返回 'settled' / 'user'(用户自己动了)/ 'cancel'(切了聊天)。
 * 不拿 scrollend 当「停了」:它在滚动刚到位时就来,楼层醒来变高往往还在这之后,用它会把这段缓冲省掉。
 */
function waitSettle(box) {
    return new Promise((resolve) => {
        let quiet = null, cap = null, done = false;
        const finish = (why) => {
            if (done) return;
            done = true;
            clearTimeout(quiet); clearTimeout(cap);
            box.removeEventListener('scroll', onScroll);
            for (const t of USER_EVENTS) document.removeEventListener(t, onUser, true);
            if (cancelWait === cancelMe) cancelWait = null;
            resolve(why);
        };
        const onScroll = () => { clearTimeout(quiet); quiet = setTimeout(() => finish('settled'), SETTLE_QUIET); };
        const onUser = () => finish('user');
        const cancelMe = () => finish('cancel');
        box.addEventListener('scroll', onScroll, { passive: true });
        // 聊天区在页面里:挂在 document 的捕获阶段,聊天区和页面上的操作都能听到
        for (const t of USER_EVENTS) document.addEventListener(t, onUser, { capture: true, passive: true });
        cancelWait = cancelMe;
        onScroll();
        cap = setTimeout(() => finish('settled'), SETTLE_MAX); // 一直在滚也不会无限等
    });
}

/**
 * 现在的落点对不对:命中文字要在聊天区可视范围内,且离可视区中线不超过可视高度的三分之一;
 * 没有文字可对时,楼顶在可视区内即可。返回 { ok, top }:不对时 top 是按现在的高度重算出的滚动位置(算不出为 null)。
 */
function checkLanding(box, index, finds) {
    const br = box.getBoundingClientRect();
    const vTop = br.top, vH = box.clientHeight, vBottom = vTop + vH;
    const rect = finds.length ? findRect(index, finds) : null;
    if (rect) {
        const mid = (rect.top + rect.bottom) / 2;
        const ok = rect.top >= vTop && rect.bottom <= vBottom && Math.abs(mid - (vTop + vH / 2)) <= vH / 3;
        return { ok, top: ok ? null : Math.max(0, topOf(box, rect) - (vH - rect.height) / 2) };
    }
    const el = mesEl(index);
    if (!el) return { ok: true, top: null }; // 楼已不在页面上:没有可对的,不动
    const r = el.getBoundingClientRect();
    const ok = r.top >= vTop && r.top <= vBottom;
    return { ok, top: ok ? null : topOf(box, r) };
}

/**
 * 等停下 → 核对 → 不对就直接定位再等,最多 MAX_RETRY 次。用户动了、切了聊天就立刻放弃。
 * 要去的位置和现在只差 1 像素以内(比如目标在最底下,滚不到正中间)时没有可改的,算结束。
 */
async function settleAndVerify(box, index, finds, mine) {
    for (let tries = 0; ; tries++) {
        const why = await waitSettle(box);
        if (why !== 'settled' || mine !== gen) return;
        const res = checkLanding(box, index, finds);
        if (res.ok || res.top === null) return;
        const max = Math.max(0, box.scrollHeight - box.clientHeight);
        const want = Math.min(Math.max(0, res.top), max);
        if (Math.abs(want - box.scrollTop) <= 1) return;
        if (tries >= MAX_RETRY) {
            console.info(`[Mnemosyne] 跳到第 ${index + 1} 楼后重新定位了 ${MAX_RETRY} 次仍没对准,停在这里`);
            return;
        }
        box.scrollTo({ top: want, behavior: 'auto' }); // 直接定位:平滑滚动途中高度可能再变
    }
}

/**
 * 跳到第 index 楼(0 起的下标)。返回 { ok, reason, total }:
 *   reason = 'missing'(下标不是整数或越界,不调用酒馆指令)/ 'unsupported'(酒馆没有这个接口或指令执行不了)/ 'busy'(上一次还没跑完,忽略)。
 * opts.find:一段文字或几段文字的数组,跳到之后尽力把含它的那一处放到屏幕中间;任何异常都吞掉,停在楼顶。
 * opts.onStart:确定会跳、调用酒馆指令之前回调一次(面板用它收起自己)。
 */
export async function jumpToFloor(ctx, index, opts = {}) {
    const total = ctx?.chat?.length ?? 0;
    if (!Number.isInteger(index) || index < 0 || index >= total) return { ok: false, reason: 'missing', total };
    const cmds = ctx.SlashCommandParser?.commands;
    if (typeof ctx.executeSlashCommandsWithOptions !== 'function' || (cmds && !cmds['chat-jump'])) return { ok: false, reason: 'unsupported', total };
    if (busy) return { ok: false, reason: 'busy', total };
    busy = true;
    const mine = gen;
    try {
        try { opts.onStart?.(); } catch { /* 回调出错不影响跳转 */ }
        removeLatest(); // 上一次留下的按钮先撤掉,这次跳完再决定
        if (!mesEl(index)) showTip(index); // 还没渲染出来,酒馆要补加载一阵
        try {
            await ctx.executeSlashCommandsWithOptions(`/chat-jump ${index}`, { handleParserErrors: false, handleExecutionErrors: false });
        } catch (err) {
            console.warn('[Mnemosyne] 跳转指令执行失败', err);
            return { ok: false, reason: 'unsupported', total };
        }
        hideTip(); // 楼已经加载出来了;下面等滚动停下、核对落点期间不必再挂着「正在加载」
        if (mine !== gen) return { ok: true, total }; // 中途切了聊天:不再动页面
        const box = chatBox();
        const finds = (Array.isArray(opts.find) ? opts.find : [opts.find]).filter(x => typeof x === 'string' && x.trim());
        let dest = null, aimed = false; // aimed:找到了文字、按文字定位(核对时也按文字);否则按楼顶
        try {
            const top = finds.length ? findTop(box, index, finds) : null;
            if (top !== null) { box.scrollTo({ top, behavior: 'smooth' }); dest = top; aimed = true; } else {
                const el = mesEl(index);
                if (el && box) dest = topOf(box, el.getBoundingClientRect());
            }
            // 等滚动停下再核对一次;核对过的话按最终停下的位置摆按钮(放弃核对时就是当时的位置)
            if (box) { await settleAndVerify(box, index, aimed ? finds : [], mine); dest = box.scrollTop; }
        } catch { dest = null; } // 定位是尽力而为:出错就停在当时的位置
        if (mine !== gen) return { ok: true, total }; // 等待途中切了聊天:不再摆按钮
        try { showLatest(box, dest); } catch (err) { console.warn('[Mnemosyne] 「回到最新」按钮没能显示', err); }
        return { ok: true, total };
    } finally {
        hideTip();
        busy = false;
    }
}

/** 切换聊天:撤掉「回到最新」和它的监听、撤掉加载提示。 */
export function resetJump() {
    gen++;
    cancelWait?.(); // 还在等滚动停下的那次跳转:立刻结束,让它放开

    hideTip();
    removeLatest();
}
