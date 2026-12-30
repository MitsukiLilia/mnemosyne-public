import { aliasNote, langNote } from './prompts.js';
import { effectiveInputLang, effectiveRecordLang } from './settings.js';
import { pushNotice } from './bus.js';

// 模型调用:独立 API > 指定 Connection Profile > 酒馆当前连接(裸调用)。
// 裸调用带防污染卫兵:发送前酒馆会广播 CHAT_COMPLETION_PROMPT_READY,别的扩展可能借它向所有请求
// 注入自家指令。这里在该事件上挂最后一个监听,只认领本次请求的 system/user 两条消息,把外来消息剔掉。

// 单次输出上限来自设置(maxOutputTokens)。带思考的模型,思考也算在这个额度里,所以默认给得很大;
// 有的模型不接受这么大的值、直接回 400:那时降到 FALLBACK_BUDGET 重发一次(只降这一级)。
const MIN_BUDGET = 1024;
const FALLBACK_BUDGET = 16384;
/** 上限规整:非数字或小于 1024 时按 1024。 */
export function normalizeMaxTokens(v) {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= MIN_BUDGET ? n : MIN_BUDGET;
}
/** 降级记忆(只在本页面会话内,不存档):from = 被模型拒绝过的那个上限值。设置项改成别的值后自动作废。做成对象是为了测试台能清。 */
export const outputFallback = { from: null };

const TRUNCATED_MSG = '输出被截断:模型的思考和正文加起来超过了单次输出上限。请到「设置 → 生成模型」调高单次输出上限';
function truncatedError() {
    const err = new Error(TRUNCATED_MSG);
    err.truncated = true;
    return err;
}
// 服务商没说停在哪(走酒馆连接时拿不到 finish_reason),只是 JSON 没写完:可能是额度用完,也可能是模型自己把格式写坏了(比如字符串里的引号没转义)。
// 两种分不出来,所以话不说死;truncated 记成 'maybe',首页的提示跟着换说法。
const BROKEN_JSON_MSG = '模型输出的 JSON 没有写完整:可能是被单次输出上限截断,也可能是模型自己把格式写坏了。先再试一次;反复出现再到「设置 → 生成模型」调高单次输出上限';
function brokenJsonError() {
    const err = new Error(BROKEN_JSON_MSG);
    err.truncated = 'maybe';
    return err;
}

/**
 * 解析失败的输出是不是「写到一半被截断」:从第一个 { 起扫一遍,跳过字符串字面量(处理转义),
 * 扫完时还停在字符串里、或括号没有配平 → 截断。第一个对象已经闭合就不算(那是别的原因解析不了)。
 * 不能只看有没有 }:输出里有内层对象,断在后半截的数组里时,前面早就出现过 } 了。
 */
export function looksTruncatedJson(raw) {
    const s = String(raw ?? '').trim().replace(/^```[a-z]*\s*/i, '');
    const start = s.indexOf('{');
    if (start < 0) return false;
    let depth = 0, inStr = false;
    for (let i = start; i < s.length; i++) {
        const ch = s[i];
        if (inStr) {
            if (ch === '\\') i++;            // 转义:跳过下一个字符
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') { depth--; if (depth <= 0) return false; }
    }
    return inStr || depth > 0;
}

/** 一段文字的结尾是不是正常收住了:最后一个非空白字符是句末标点,或收尾的引号、括号。润色稿、合并稿用它判断有没有被截断。 */
const END_OK_RE = /[。！？.!?…」』”"’'）)》〉—―]$/;
export function endsCleanly(text) {
    return END_OK_RE.test(String(text ?? '').trimEnd());
}

/** 宽容 JSON 解析:剥代码围栏、剥前后杂文,失败返回 null。 */
export function parseLenientJson(raw) {
    if (!raw) return null;
    const s = String(raw).trim();
    const tryParse = (t) => {
        const once = (x) => { try { const v = JSON.parse(x); return (v && typeof v === 'object') ? v : null; } catch { return null; } };
        // 原样解析失败再补一次:模型偶尔把字段的值整个漏掉(真模型下见过 "rounds":, ),补成 null 交给后面的规范化按「没给」处理
        return once(t) || once(t.replace(/("[^"\\\n]{1,40}"\s*:)\s*(?=[,}\]])/g, '$1null'));
    };
    // 答案通常在最后:围栏从后往前试,每个围栏各试各的,不覆写原文。
    const fences = [...s.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
    for (let i = fences.length - 1; i >= 0; i--) {
        const hit = tryParse(fences[i][1].trim());
        if (hit) return hit;
    }
    const whole = tryParse(s);
    if (whole) return whole;
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start !== -1 && end > start) return tryParse(s.slice(start, end + 1));
    return null;
}

// ── 独立 API ──

function buildChatEndpoint(baseUrl) {
    const u = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!u) return null;
    if (u.endsWith('/chat/completions')) return u;
    if (/\/v\d+$/.test(u)) return u + '/chat/completions';
    return u + '/v1/chat/completions';
}

function buildModelsEndpoint(baseUrl) {
    let u = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!u) return null;
    u = u.replace(/\/chat\/completions$/, '');
    if (/\/v\d+$/.test(u)) return u + '/models';
    return u + '/v1/models';
}

/** 拉取模型列表(OpenAI 兼容 GET /models),返回去重排序后的 id 数组;失败抛错。 */
export async function fetchCustomApiModels(customApi) {
    const url = buildModelsEndpoint(customApi?.baseUrl);
    if (!url) throw new Error('先填 Base URL');
    const res = await fetch(url, {
        headers: customApi.apiKey ? { Authorization: `Bearer ${customApi.apiKey}` } : {},
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const list = Array.isArray(data) ? data : (data?.data || data?.models || []);
    const ids = list.map(m => (typeof m === 'string' ? m : (m?.id || m?.name || ''))).map(x => String(x).replace(/^models\//, '')).filter(Boolean);
    return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

// 部分网关无视 stream:false 强行回 SSE:收到 SSE 就逐行拼出全文。
function parseSseText(text) {
    let out = '', finish = '';
    for (const line of text.split('\n')) {
        const l = line.trim();
        if (!l.startsWith('data:')) continue;
        const payload = l.slice(5).trim();
        if (payload === '[DONE]') break;
        try {
            const j = JSON.parse(payload);
            out += j?.choices?.[0]?.delta?.content ?? j?.choices?.[0]?.message?.content ?? '';
            finish = j?.choices?.[0]?.finish_reason || finish;
        } catch { /* 跳过坏行 */ }
    }
    return { out, finish };
}

async function callCustomApi(customApi, systemPrompt, userContent, maxTokens, meta) {
    const res = await fetch(buildChatEndpoint(customApi.baseUrl), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(customApi.apiKey ? { Authorization: `Bearer ${customApi.apiKey}` } : {}),
        },
        body: JSON.stringify({
            model: customApi.model,
            messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }],
            max_tokens: maxTokens,
            stream: false,
        }),
    });
    if (!res.ok) throw new Error(`独立 API HTTP ${res.status}`);
    const text = await res.text();
    // finish_reason = length:服务商明说了是输出额度用完(思考把额度吃光时正文可能是空的),直接按截断报
    if (text.trimStart().startsWith('data:')) {
        const sse = parseSseText(text);
        if (sse.finish === 'length') throw truncatedError();
        if (meta && sse.finish) meta.finish = sse.finish;
        return sse.out;
    }
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('独立 API 返回了无法解析的响应'); }
    if (data?.choices?.[0]?.finish_reason === 'length') throw truncatedError();
    if (meta && data?.choices?.[0]?.finish_reason) meta.finish = data.choices[0].finish_reason;
    return data?.choices?.[0]?.message?.content ?? '';
}

// ── 裸调用防污染卫兵 ──
// 必须是集合不是单例:两路裸调用可能同时在飞,单例会互相覆盖认领前缀。
const rawGuards = new Set();
function onPromptReady(eventData) {
    if (!rawGuards.size || eventData?.dryRun || !Array.isArray(eventData?.chat)) return;
    const ours = eventData.chat.filter(m => typeof m?.content === 'string'
        && [...rawGuards].some(g => m.content.startsWith(g.sysHead) || m.content.startsWith(g.userHead)));
    if (ours.length >= 2 && ours.length < eventData.chat.length) {
        console.warn('[Mnemosyne] 裸调用被注入了', eventData.chat.length - ours.length, '条外来消息,已剔除');
        eventData.chat.splice(0, eventData.chat.length, ...ours);
    }
}

const BAD_REQUEST_RE = /Bad Request|\b400\b/i;
// 酒馆的 generateRaw 失败时可能抛普通对象({ error: { message } }),不是 Error
const errMessage = (err) => (typeof err === 'string' ? err : String(err?.message || err?.error?.message || ''));

/**
 * 发一次请求。400 且这次的上限大于 16384 → 用 16384 原样重发一次:
 * 成功就记住(本页面会话内之后都按 16384 发)并提示一次;仍失败把第二次的错误抛出去,由调用方照常分类。
 */
export async function callLLM(ctx, systemPrompt, userContent, opts = {}) {
    const want = normalizeMaxTokens(opts.maxOutputTokens);
    if (outputFallback.from !== null && outputFallback.from !== want) outputFallback.from = null; // 设置项改过了:忘掉上次的降级
    const limit = outputFallback.from === want ? FALLBACK_BUDGET : want;
    try {
        return await sendOnce(ctx, systemPrompt, userContent, opts, limit);
    } catch (err) {
        if (limit <= FALLBACK_BUDGET || !BAD_REQUEST_RE.test(errMessage(err))) throw err;
        const out = await sendOnce(ctx, systemPrompt, userContent, opts, FALLBACK_BUDGET);
        outputFallback.from = want;
        pushNotice(`模型不接受 ${want} 的输出上限,本次起按 ${FALLBACK_BUDGET} 发送。可在「设置 → 生成模型」里调低单次输出上限`);
        return out;
    }
}

/**
 * 设置里选的连接配置现在能不能拿来单独发请求。
 * missing:配置已经被删掉(设置页这时显示的是「跟随酒馆当前连接」,所以照它说的走当前连接);
 * excluded:酒馆 1.20 起可以在配置里排除「自定义连接」,这样的配置官方不让后台请求用。
 * 查不到配置列表时返回 ok,原样交给官方。
 */
export function profileState(ctx, profileId) {
    if (!profileId) return 'none';
    const list = ctx.extensionSettings?.connectionManager?.profiles;
    if (!Array.isArray(list)) return 'ok';
    const profile = list.find(p => p?.id === profileId);
    if (!profile) return 'missing';
    return profile['custom-connection']?.excluded === true ? 'excluded' : 'ok';
}
export const PROFILE_EXCLUDED_MESSAGE = '这份连接配置排除了「自定义连接」,没法单独用它发请求。请到「设置 → 生成模型」换一份配置,或在酒馆的连接配置里把自定义连接勾回去';

// 走连接配置失败时,酒馆把一切原因包成一句「API request failed」,真正的原因(Bad Request、Forbidden、状态码)在 cause 里。
// 这里把它带出来:首页能看到原因,400 也才认得出来(降一级重发、按内容被拦拆批都靠这句话)。
function unwrapProfileError(err) {
    const msg = String(err?.message || '');
    if (!/^API request failed/.test(msg)) return err;
    const why = String(err?.cause?.message || '').trim() || msg.replace(/^API request failed:?\s*/, '').trim();
    return new Error(why ? `请求失败:${why}` : '请求失败,酒馆没有给出原因', { cause: err });
}

async function sendOnce(ctx, systemPrompt, userContent, { profileId, customApi, meta }, maxTokens) {
    if (customApi?.enabled && customApi.baseUrl && customApi.model) {
        return await callCustomApi(customApi, systemPrompt, userContent, maxTokens, meta);
    }
    const state = profileState(ctx, profileId);
    if (state === 'excluded') throw new Error(PROFILE_EXCLUDED_MESSAGE);
    if (state === 'ok' && ctx.ConnectionManagerRequestService) {
        const messages = [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }];
        try {
            const constructed = ctx.ConnectionManagerRequestService.constructPrompt(messages, profileId);
            const result = await ctx.ConnectionManagerRequestService.sendRequest(profileId, constructed, maxTokens);
            return result?.content ?? '';
        } catch (err) {
            throw unwrapProfileError(err);
        }
    }
    const ev = ctx.eventTypes?.CHAT_COMPLETION_PROMPT_READY ?? ctx.event_types?.CHAT_COMPLETION_PROMPT_READY;
    let guard = null;
    if (ctx.eventSource && ev) {
        ctx.eventSource.makeLast?.(ev, onPromptReady); // 幂等:每次重挂保持排在最后
        guard = { sysHead: systemPrompt.trim().slice(0, 80), userHead: userContent.trim().slice(0, 80) };
        rawGuards.add(guard);
    }
    try {
        return await ctx.generateRaw({ prompt: userContent, systemPrompt, responseLength: maxTokens });
    } finally {
        if (guard) rawGuards.delete(guard); // 只撤自己那把
    }
}

/**
 * 取 JSON:解析失败才重试一次;调用本身失败(网络/鉴权)直接抛,不轰炸。
 * 解析失败是因为输出没写完时不重试:要是被上限截断的,同样的请求再发一遍只会断在同一个地方,白花一次大请求。
 * 例外:独立 API 明说了是正常停下(finish_reason 不是 length)的,那就不是截断,是模型把格式写坏了,照常重试一次。
 */
export async function generateJson(ctx, systemPrompt, userContent, opts) {
    // 关键词别名只给札记提示词和折叠合并提示词(opts.alias = 'capsule' | 'fold'),放在语言说明之后
    const sys = systemPrompt + langNote(opts?.lang) + aliasNote(opts?.alias, opts?.inputLang);
    for (let i = 0; i < 2; i++) {
        const meta = {};
        const raw = await callLLM(ctx, sys, userContent, { ...opts, meta });
        const parsed = parseLenientJson(raw);
        if (parsed) return parsed;
        if (!meta.finish && looksTruncatedJson(raw)) throw brokenJsonError();
    }
    throw new Error('模型返回的内容无法解析成 JSON');
}

/** 取纯文本(去围栏)。空内容视为失败。 */
export async function generateText(ctx, systemPrompt, userContent, opts) {
    const raw = await callLLM(ctx, systemPrompt + langNote(opts?.lang), userContent, opts);
    const s = String(raw || '').replace(/^\s*```[a-z]*\s*/i, '').replace(/\s*```\s*$/i, '').trim();
    if (!s) throw new Error('模型返回了空内容');
    return s;
}

/** 从设置里取模型连接选项。记录语言按当前预设现取;输入语言只有和记录语言不同才带上(见 settings.js 的 effectiveRecordLang),所以要 ctx。 */
export function llmOptsFrom(ctx, settings) {
    return {
        profileId: settings.profileId || null, customApi: settings.customApi,
        lang: effectiveRecordLang(ctx, settings), inputLang: effectiveInputLang(ctx, settings), maxOutputTokens: normalizeMaxTokens(settings.maxOutputTokens),
    };
}
