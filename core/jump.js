// 跳到某一楼,以及跳走之后的「回到最新」按钮。
// 跳转本身交给酒馆自带的 /chat-jump(它会把没加载的楼补加载出来、滚过去、闪高亮),这里不另写加载逻辑;
// 本模块只管:事先判断楼层在不在、加载期间的小提示、跳到之后尽力对准某段文字、回到最新。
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
 * 在那一楼渲染出来的正文里找含指定文字的文本节点,返回把它放到屏幕中间的滚动位置;找不到返回 null。
 * finds 按顺序试(先长的核心部分,再只找命中词)。页面上是美化或译文之后的样子,对不上是正常的。
 */
function findTop(box, index, finds) {
    const root = mesEl(index)?.querySelector('.mes_text');
    if (!root || !box) return null;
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
            return Math.max(0, topOf(box, rect) - (box.clientHeight - rect.height) / 2);
        }
    }
    return null;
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
        if (mine !== gen) return { ok: true, total }; // 中途切了聊天:不再动页面
        const box = chatBox();
        let dest = null;
        try {
            const finds = (Array.isArray(opts.find) ? opts.find : [opts.find]).filter(x => typeof x === 'string' && x.trim());
            const top = finds.length ? findTop(box, index, finds) : null;
            if (top !== null) { box.scrollTo({ top, behavior: 'smooth' }); dest = top; } else {
                const el = mesEl(index);
                if (el && box) dest = topOf(box, el.getBoundingClientRect());
            }
        } catch { dest = null; } // 定位是尽力而为:出错就停在酒馆滚到的楼顶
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
    hideTip();
    removeLatest();
}
