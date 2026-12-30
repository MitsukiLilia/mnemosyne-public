// 全局设置(extensionSettings.mnemosyne)。读取时归一化:缺项补默认值,不整份深拷贝。

export const SETTINGS_KEY = 'mnemosyne';

export const DEFAULT_SETTINGS = {
    enabled: true,
    autoRecord: false,       // 默认关:装上后不会擅自在每个聊天里花 token、隐藏楼层,用户在首页打开
    reserve: 5,              // 保留最近 N 层原文,最少 1
    foldThreshold: 4000,     // 未折叠札记 token 合计超过即折叠
    batchMaxRounds: 12,      // 补建每批轮数上限
    batchBudgetRatio: 0.4,   // 补建每批 token 预算 = maxContext * ratio
    autoMaxRounds: 4,        // 自动记录一次最多处理的积压轮数,更多的交给「补建历史」
    preludeBudget: 5000,     // 前情篇章合计超过它(tokens),折叠后把最早的两篇合并成一篇
    recallMax: 3,            // 每次注入最多召回几条旧记录;0 = 关闭
    injectPosition: 1,       // 0 = IN_PROMPT, 1 = IN_CHAT, 2 = BEFORE_PROMPT
    injectDepth: null,       // null = 跟随保留楼层数
    injectRole: 0,           // 0 system / 1 user / 2 assistant
    injectBudgetRatio: 0.25,
    injectMode: 'auto',      // 'auto' = setExtensionPrompt 自动注入;'macro' = 不自动注入,只由 {{mnemosyne}} 输出
    maxPoints: 5,            // 每则札记的必留点上限
    anchorRecentFloors: 8,   // 非伏笔/约定的锚点,key 出现在最近这几层正文里才注入
    memoryVersions: 5,
    timelineInjectLines: 0,  // 时间线注入条数;0 = 全部(时间线像目录,默认整条带上;存储本身折叠时封顶 30 行)
    injectWarnTokens: 12000, // 上次注入超过它,首页的注入卡片标黄
    excludeTags: '',
    recordLang: 'zh',        // 记录语言:'zh' 简体中文 / 'ja' 日语 / 'en' 英语(正文是日语、英语时用;记录和注入的标签都跟着换)。也是「上次选的语言」,没单独记过的预设沿用它
    inputLang: '',           // 我输入用的语言:'' = 和记录语言相同;'zh' | 'ja' | 'en' 时,新写的札记给关键词多配一个这种语言的叫法
    presetLang: {},          // { <预设名>: 'zh' | 'ja' | 'en' }:记录语言按预设各记一份
    maxOutputTokens: 65500,  // 单次输出上限(max_tokens);模型的思考也算在内,带思考的模型折叠长记忆时需要比较大的额度
    profileId: '',
    customApi: { enabled: false, baseUrl: '', apiKey: '', model: '' },
    showFab: true,
    fabTop: null,
    theme: 'auto',           // auto / day / night
};

export function getSettings(ctx) {
    const store = ctx.extensionSettings;
    let cur = store[SETTINGS_KEY];
    if (!cur) cur = store[SETTINGS_KEY] = {};
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
        if (cur[k] === undefined) {
            const d = DEFAULT_SETTINGS[k];
            cur[k] = (d && typeof d === 'object') ? { ...d } : d;
        }
    }
    if (!cur.customApi || typeof cur.customApi !== 'object') cur.customApi = { ...DEFAULT_SETTINGS.customApi };
    for (const k of Object.keys(DEFAULT_SETTINGS.customApi)) {
        if (cur.customApi[k] === undefined) cur.customApi[k] = DEFAULT_SETTINGS.customApi[k];
    }
    if (!cur.presetLang || typeof cur.presetLang !== 'object' || Array.isArray(cur.presetLang)) cur.presetLang = {};
    // 最少保留 1 层:最后一楼也被隐藏的话,酒馆 1.20 起不能对它点「继续」。旧版本存下的 0 和非法值按 1 处理
    if (!(Number(cur.reserve) >= 1)) cur.reserve = 1;
    return cur;
}

/** 酒馆当前选中的预设名;取不到返回空串。 */
export function currentPresetName(ctx) {
    try { return String(ctx.getPresetManager?.()?.getSelectedPresetName?.() || ''); } catch { return ''; }
}

const RECORD_LANGS = ['zh', 'ja', 'en'];
/** 生效的记录语言:当前预设名下记过就用它,否则用上次选的(s.recordLang)。每次用的时候现取,不监听预设切换。 */
export function effectiveRecordLang(ctx, s) {
    const name = currentPresetName(ctx);
    const own = name && s.presetLang && Object.prototype.hasOwnProperty.call(s.presetLang, name) ? s.presetLang[name] : '';
    return RECORD_LANGS.includes(own) ? own : (s.recordLang || 'zh');
}

/** 生效的输入语言:设置里选了、且和生效的记录语言不同才算;否则空串(不追加别名要求)。 */
export function effectiveInputLang(ctx, s) {
    const lang = RECORD_LANGS.includes(s.inputLang) ? s.inputLang : '';
    return lang && lang !== effectiveRecordLang(ctx, s) ? lang : '';
}

export function saveSettings(ctx) {
    ctx.saveSettingsDebounced?.();
}

export function effectiveDepth(s) {
    return Number.isFinite(Number(s.injectDepth)) && s.injectDepth !== null && s.injectDepth !== ''
        ? Math.max(0, Math.floor(Number(s.injectDepth)))
        : Math.max(0, Math.floor(Number(s.reserve) || 0));
}
