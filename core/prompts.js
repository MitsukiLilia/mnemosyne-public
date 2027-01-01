// 提示词(中文)。只写机制,不写具体作品/角色例子;人名、称呼、专有名词一律照原文。

export const SECTION_KEYS = ['prelude', 'people', 'now', 'timeline', 'open'];
export const SECTION_TITLES = ['前情', '人物与关系', '当前状态', '时间线', '未结事项'];
export const ANCHOR_TITLE = '锚点';
/** 必留点的固定类别;顺序即显示与注入时的分组顺序。 */
export const POINT_KINDS = ['台词', '物品', '数字', '称呼', '约定', '伏笔', '心愿', '推测'];
/**
 * 「线」:约定、伏笔、心愿三类必留点。它们有自己的名额(每则札记最多 THREAD_POINTS_MAX 条,和其余五类分开算),
 * 可以带原话 q;折叠和整理锚点时模型只报「收」「提」,由用户确认后才撤下;注入时单独成「伏笔与约定」一节。
 */
export const THREAD_KINDS = ['约定', '伏笔', '心愿'];
export const isThreadKind = (k) => THREAD_KINDS.includes(k);
export const THREAD_POINTS_MAX = 12;
/** 线的名额:maxPoints 为 0(不收必留点)时线也不收,否则固定 THREAD_POINTS_MAX 条。 */
export const threadCapOf = (maxPoints) => (Math.floor(Number(maxPoints) || 0) > 0 ? THREAD_POINTS_MAX : 0);
/** 原话 q 的字数上限。 */
export const THREAD_QUOTE_MAX = 80;
/** 注入与全文里「线」这一节的标题。 */
export const THREAD_TITLE = '伏笔与约定';
export const THREAD_HEADER = '以下是故事里埋下的线。还没有交代的,供需要时接上,不必急着回收,也不要在一次回复里集中回收;带「原话」或附了当时原文的,直接引用时逐字照原话,只是呼应时也要对准其中的物件、数字和细节;标了「用户打算近期回收」的,只在眼下的场景和时机自然合适时顺势接上,时机没到就不要提它,也不要为它跳过时间;标了「已收」或「可能已在 #」的是已经发生过的事,只用来保持前后一致,不要再写一遍。带约期标签的:天数只供把握时间,别让角色说出口;临近时可以自然惦记,近期提过或情境不合就不提;到了日子也只在情境允许时推进,不硬转场,不替角色做决定;过期没兑现的不编原因;天数只算到上一段记录,最新对话已跳过时间或正在赴约的,以最新对话为准。';
/** 线的行里用到的固定标签(存档与注入都用中文,注入时由 localizeInjection 换成记录语言)。 */
export const THREAD_QUOTE_LABEL = '｜原话:';
export const THREAD_LIT_LABEL = '｜用户打算近期回收';
export const THREAD_ASK_LABEL = (n, t) => `｜可能已在 #${n} 收过:${t}`;
export const THREAD_CLOSED_MARK = '已收';
/**
 * 约期标签(约定的 due 算得出离「现在」还有几天时写在行尾;停自动的不写)。
 * 写得像冷数据,不像舞台指令:模型只拿它把握时间分寸。n 为正整数。
 */
export const THREAD_DUE_LEFT_LABEL = (n) => `｜距约期 ${n} 天`;
export const THREAD_DUE_TODAY_LABEL = '｜今日约期';
export const THREAD_DUE_PAST_LABEL = (n) => `｜约期已过 ${n} 天`;
/** left = 到期日 − 现在(天);null = 不知道,不写。 */
export const threadDueLabel = (left) => (left === null || left === undefined || !Number.isInteger(left) ? ''
    : left > 0 ? THREAD_DUE_LEFT_LABEL(left) : left === 0 ? THREAD_DUE_TODAY_LABEL : THREAD_DUE_PAST_LABEL(-left));
/** 札记的 gap(离前一条记录隔几天)与约定的 due(约在几天后)的上限;超过的当没给。 */
export const GAP_MAX = 36500;
export const DUE_MAX = 3650;

/** 札记提示词。n = 每则札记最多收几条必留点(不含线);线另算,名额见 threadCapOf。 */
export function capsulePrompt(n) {
    const tn = threadCapOf(n);
    return `你是一名剧情记录员。下面按时间顺序给出若干「轮」对话(每轮由用户的发言与角色的回复组成,带轮号),请为它们写剧情记录。
若用户消息开头附有「不会变的事实」「上一段记录结束时」「已记下的固定信息」「没收的线」,它们是供你参照的材料,不是要记录的对话。

记录要求:
1. 如实记录剧情事实:不评判、不删减、不美化、不说教;只写原文中发生过的事,不推测、不补充原文没有的内容。
2. 人名、称呼、地名、专有名词一律照原文写法,不翻译、不替换称谓。
3. 每条记录写清:发生了什么;情绪与关系的变化;新出现的人物、物件、约定;尚未解决的事项。没有的项目不写,不要凑数。好感与关系的变化写进 text,不要放进 points。
4. title 用一句话概括;text 是记录正文,200 字以内为宜,写成连贯的陈述句,不分点、不加小标题。
5. 相邻几轮如果是同一件事的延续,可以合并成一条,在 rounds 里写出它覆盖的全部轮号(连续的整数)。
6. points 是这条记录的「必留点」:只收以后还会用到、概括时最容易丢的细节。
   判断标准是「主线」:跟主要人物之间的关系、他们长期的目标与处境有关,隔很多轮之后还可能被回想、被提起的才收。
   只在某一个独立事件内部起作用、事件结束就用不上的细节不收,写进 text 即可:事件里的目标物、线索、工具,次要人物的交易与数值,次要人物说的话,主要人物就事论事的分析与讨论。
   类别固定为下面八种之一(k 字段):
   - 台词:主要人物之间表露心意、立场或关系的话,以后可能被回想起来的;每个说话人在一条记录里最多 1 句。
     台词的 t 就是那句话本身,格式是:说话人 + 冒号 + 带引号的原句;引号里逐字照抄原文,不改写、不翻译;不要写成「某某说的话」「某某的告白」这样的概括——留下原句,以后才能一字不差地被重提。话太长就截取其中最要紧的连续一段,连说话人和引号一共不超过 300 字。
   - 物品:物品的归属与易手(谁给了谁、谁拿走了、谁弄丢了、谁弄坏了);对主要人物有长期意义的物件(信物、礼物、会一直留在身边的东西)第一次出现时也收。
     物品类可以多一个 d 字段:优先写这件东西固定的外观(颜色、材质、形状、数量、上面的字或图案),其次才是来历和寓意,尽量用原文词句,100 字以内;
     这件东西已经出现过、这一段才写到它的外观时,也可以为它记一条带 d 的物品必留点;
     原文没写的不补、不推测象征意义,没有就不给 d。
   - 数字:跟主要人物长期相关的金额、日期、次数、年龄、编号等具体数值。
   - 称呼:称呼的变化(谁开始改口怎么叫谁)。
   - 约定:双方明确说定、留待日后兑现的约定、承诺、誓言。当场或紧接着就兑现的日常小事不收;已经生效并一直持续的生活安排、规矩、常驻的关系(住在一起、每天做某事、已经结下的契约)不是待兑现的约定,写进 text 或 shifts;两人商量好并已着手执行的当下对策也不算。
     约定可以多一个 due 字段(整数):以这条记录的 date 为基准,约好的那一天在几天之后,约在当天写 0。只在原文给了能定位的时间时才给(「明天」「下周一」「三天后」「月底」「等到 8月26日」);「以后」「总有一天」「有空的时候」不给;这条记录的 date 留空时不给。伏笔、心愿不给 due。
   - 伏笔:被刻意提起却还没有交代的线索:留白未解的异常细节、被隐瞒的真相、暗中埋下的隐患。普通的背景说明、已经讲明因果的铺垫不算。
   - 心愿:某个人自己许下、写下或说出口的愿望和憧憬(想去哪里、想吃什么、想要什么、希望有一天能怎样),没有和别人说定,但以后可能被实现或被提起。日记、便条、清单上写的愿望也算。
     已经决定并着手去做的打算、对策、计划不是心愿,写进 text 或 shifts;敌意、图谋、阴谋也不是心愿,构成悬念的记成伏笔。
   - 推测:角色的怀疑、误会、动摇、还没证实的猜测(t 里写清是谁的、猜的什么);已被原文证实的事实不算。
   t 是一句短条(台词除外,见上);key 是 t 里最能用来匹配的原样词(专名、物品名、称呼),照原文写,拿不准就留空字符串。不要单独拿几乎每轮都出场的主要人物名当 key。
   key 可以用「/」写最多 3 个别名(原文里对同一样东西的不同叫法),照原文写;约定、伏笔、心愿三类优先选日后兑现或重提时最可能出现的词(特有的物件、地点、时机)。
   约定、伏笔、心愿三类尽量带上 q 字段(原话):这条线里以后最容易被引错的原文,逐字照抄(一句台词、一行字、清单上的一条,或埋下伏笔的那句叙述),${THREAD_QUOTE_MAX} 字以内;t 仍是一句短条。
     q 必须是原文里连续出现的原样文字,不改写、不拼接、不翻译;原文里确实没有适合照抄的才不给 q。
   宁缺毋滥:约定、伏笔、心愿三类合计每条记录最多 ${tn} 条;其余五类合计每条记录最多 ${n} 条;两个名额分开算。没有值得留的就输出空数组,不要凑数。
   这一段里角色一口气写下、许下好几条(清单、日记)时,逐条收,不要合并成一条概括。
   若用户消息末尾附有「易漏线索」,那只是本地挑出的参考片段,不是清单,不必逐条采用。

7. shifts:本段里状态发生变化的人物,每人一条 {"who":"人名","t":"从甲到乙,因为什么"},甲乙是变化前后的态度、目标或打算;没有变化就输出空数组,最多 4 条,不要为凑数硬写。
8. now:本段结束时的现场快照,几行文字,约 150 字以内:当前地点、故事内时间、在场人物、正在进行的事、悬而未决的焦点。时间那一行写日期和时刻,日期要与 date 字段一致。
9. keys:3～6 个原样词,用来日后在剧情里重新提到这一段时把它找回来:
   这一段特有的地名、物件名、事件里的专有说法、次要人物名。
   不要写几乎每轮都会出现的主要人物名和常用称呼。照原文写,拿不准就少写。
10. date、dateSaid 与 gap:date 是这条记录结束时的故事内日期,只写日期本身(如「8月19日」「星历300年3月2日」「第三天」),20 字以内;判断不了就给空字符串。按下面几条定:
   - 这一段原文(包括每楼的摘要块)写明了日期:照原文记。
   - 原文没写日期:从用户消息里「上一段记录结束时」的日期接着算。原文写明了间隔(「三天后」「次日早晨」)就加上间隔;原文没有写过夜、换日,就是同一天,照抄上一段的日期。楼层数、轮数不代表天数。
   - 上一段也没有日期、原文也没写:date 留空,不要编。
   - 回忆、梦境、转述里出现的日期是过去的事,不是这一段的日期。
   - 这一段原文写的日期比上一段记录的日期更早(且不是回忆):date 仍然沿用上一段的日期接着算,不要改用更早的那个;同时在 dateSaid 里照原文写出原文的那个日期。没有这种情况时 dateSaid 给空字符串。
   gap:这条记录的 date 比前一条记录的 date 晚几天,整数,同一天写 0。「前一条记录」指这次输出的 capsules 里排在它前面的那一条;capsules 里的第一条,前一条就是用户消息里「上一段记录结束时」那一条(用它的「日期」)。
   - 只有两边的日期都确定、间隔算得出来时才给:这条记录的 date 留空、前一条没有日期(第一条而用户消息里没有「上一段记录结束时」、或其中没有日期一行;或前面那条的 date 留空)、或原文只写了「几天后」「某个春天」这类算不出天数的说法,gap 给 null。
   - 和 date 的规则一致:楼层数、轮数不代表天数;回忆、梦境里的日期不算;有 dateSaid 的情况,gap 按沿用后的 date 算(通常是 0)。
11. looks 与 calls:
   looks:这一段原文里写到了的人物固定外貌,每人一条 {"who":"人名","t":"……"},最多 3 条,t 60 字以内,尽量用原文词句。
   - 只收不会随剧情改变的体貌:瞳色、发色、身高体格、伤疤、残疾、胎记这一类。
   - 不收会变的:穿着、发型的临时打理、沾了泥、受了新伤、表情、情绪。
   - 不限于首次出场:后来才揭露的固定特征(摘下兜帽才看到的旧伤)同样收。
   - 原文没写就给空数组,不要推测。
   - 原文写的外貌与「不会变的事实」矛盾时,这一条不收进 looks(按第 13 条报成不一致即可,收进来等于把错的又记一遍)。
   calls:这一段原文里实际出现的、主要人物之间的称呼,{"who":"说话人","to":"被称呼的人","as":"称呼原文","changed":false},最多 4 条。
   - 只收当面称呼或固定的指称,照原文写。
   - changed:只有原文明确写出改口这件事(约好以后这么叫、被要求改口、叙述里写了「从此改口叫……」)才给 true;偶尔叫了一次、开玩笑学别人叫、口误,都是 false。
   - 没有就给空数组。
12. 核对:若用户消息里附有「不会变的事实(用户确认)」,这些是用户亲自确认的事实。原文里若有与之不一致的写法,记录时照事实写,不要把原文的说法记成事实,也不要在记录里加「已确认」之类的说明;并按第 13 条把这处不一致报出来。
   数字、约定、称呼这类可能变化的内容,写进记录前对照上一段的现场和这一段的前后文核对一遍,原文前后说法不一时以更具体、更靠后的为准。
13. conflicts:对照「不会变的事实」和用户消息里的「已记下的固定信息」,把前后不一致的地方报出来。这是与 capsules 并列的顶层字段:[{"round":轮号,"src":"fact","about":"人或物的名字","was":"已记下的说法","now":"这一段原文的说法"}],最多 5 条,没有就给空数组。
   - src:与「不会变的事实」矛盾写 "fact",与「已记下的固定信息」矛盾写 "record"。
   - 只报固定不变的东西前后不一致:原文对某个人的固定外貌、某件已有物品的固定外观的写法,与「不会变的事实」或「已记下的固定信息」矛盾。
   - 不报:本来就会变的(位置、归属、数量的增减、穿着、称呼、关系、数字、约定);原文写明了改变过程的(被火熏黑了、换了一艘船、故意乔装);只是详略不同、没有矛盾的;另一件同名的东西。
   - 「已记下的固定信息」里某一条若与「不会变的事实」矛盾,那一条是记错了的旧记录,以事实为准:原文与事实一致、只与那条旧记录不一致时,不报。
   - 拿不准不报,宁可漏报。
   - was、now 各 60 字以内,now 尽量用原文词句。

14. threads:若用户消息里附有「没收的线」(此前埋下、还没有了结的约定、伏笔、心愿,每条带方括号 id),它们同样是参照材料。这是与 capsules 并列的顶层字段;没有附这份列表、或这几轮没有涉及其中任何一条,就给空数组。
${threadReportRules('这几轮对话里', '', '- round:发生在哪一轮(轮号)。').split('\n').map(l => '   ' + l).join('\n')}

输出:只输出一个 JSON 对象,不要解释,不要代码围栏。每一轮都必须恰好被一条记录覆盖,不遗漏、不重复:
{"capsules":[{"rounds":[1],"title":"……","text":"……","date":"……","dateSaid":"","gap":0,"points":[{"k":"物品","t":"……","key":"……/……","d":"……"},{"k":"约定","t":"……","key":"……"},{"k":"心愿","t":"……","key":"……","q":"……"}],"shifts":[{"who":"……","t":"……"}],"now":"……","looks":[{"who":"……","t":"……"}],"calls":[{"who":"……","to":"……","as":"……","changed":false}],"keys":["……","……"]}],"conflicts":[{"round":1,"src":"fact","about":"……","was":"……","now":"……"}],"threads":[{"id":"……","state":"收","round":1,"t":"……"}]}`;
}

/**
 * 撤下锚点的判断规则:折叠与「整理锚点」两个提示词共用。itemTail = 物品「不撤」后面的补充说法;proofNote = 推测被证实时额外要做的事(整理锚点时没有)。
 * 约定、伏笔、心愿(线)不在这里:它们只能因「重复」被 resolved 撤下,了结与否走 threadReportRules。
 */
export const anchorRetireRules = (itemTail = '', proofNote = '') => `- 物品:只有「用掉了、以后不会再被提起」的(吃掉的食物、用完的药、花掉的钱)才撤下。
  送出、易手、丢失、损毁都不撤${itemTail};只属于已结束事件的,见下面「随事件结束」。
- 称呼:被新的称呼取代,旧称呼算过期。
- 推测:被后文证实的撤下,result 写「已证实:……」${proofNote};被证伪的撤下,result 写「已证伪:……」;仍未揭晓或拿不准的不撤。
- 数字、台词:后文明确更正或作废时撤下;只属于已结束事件的,见下面「随事件结束」。
- 随事件结束:只属于某个已经结束的独立事件、主要人物以后不会再提的物品、数字、台词,撤下,result 写「随事件结束」;每条锚点末尾括注了它出自哪几楼、哪条记录,对照时间线判断那件事是否已经结束;事件还没结束,或者它已经成了主要人物之间的话题,不撤。
- 重复:同一件事被记了不止一条(例如同一个约定被重申、同一个数字在不同类别里各记一次),保留信息最全或最新的一条,其余撤下,result 写「重复」。
  「没收的线」(约定、伏笔、心愿)里同一条线被记了两次的,也用 resolved 撤下多余的那条,result 写「重复」;除了重复,不要用 resolved 撤下约定、伏笔、心愿。`;

/**
 * 线(约定、伏笔、心愿)的报告规则:折叠与「整理锚点」共用。模型只报「收」「提」,撤不撤由用户确认。
 * where = 去哪里找(这批记录 / 时间线等);atNote = at 写哪一楼的说明。
 */
export const threadReportRules = (where, atNote, atLine = `- at:发生在哪一楼(数字),${atNote}。`) => `线(约定、伏笔、心愿)由用户自己确认收没收好,你不要撤下它们,只通过 threads 报告${where}与它们有关的进展:
- state 只有两种:「收」= 这条线在${where}彻底了结了;「提」= ${where}明确又提到了这条线、为它做了准备或推进了一部分,但还没有彻底了结。拿不准是不是收完了,一律标「提」。没有提到的线不输出;一条线刚埋下的那一处不算「提」,之后再次说起才算。
- 了结的标准:约定已经全部兑现、被明确取消或被明确违背(有好几项、只完成一部分的,或只是在准备、重申的,标「提」);伏笔已经揭晓,而且故事里相关的当事人也已经知道,或那个隐患已经落定(只向读者交代、当事人还不知情的,标「提」);心愿已经真的实现,或本人明确放弃(梦里、想象里、嘴上说说的不算)。
${atLine}
- t:怎么收的或提到了什么,一句话,60 字以内。
- threads 里的 id 必须来自「没收的线」列表。`;

export const PROMPT_FOLD_MERGE = `你是一名剧情记忆整理员。给你若干份材料:①当前长期记忆的各分节(可能为空;前情一节只给已有前情的结尾);②现有「锚点」列表(每条带方括号 id,不含约定、伏笔、心愿);③一批较早的剧情记录(按时间顺序,每条前括注楼层范围,如 #3–8,有日期的再带〔日期〕);④这批记录里的人物变化(shifts,可能没有);⑤个别记录的原文线索(可能没有);⑥这批记录带来的新锚点(同样带 id,同样不含那三类);⑦这批记录里写到的固定外貌与出现的称呼(可能没有);⑧不会变的事实(用户确认,可能没有);⑨所有「没收的线」(约定、伏笔、心愿,同样带 id,含这批记录新埋下的和更晚的记录里的,可能带「原话」)。请把它们合并成新的长期记忆。

长期记忆固定分五节:
- prelude(本篇前情):只为这批新记录写一段连贯的叙事,接在已有前情之后。
  已有前情只读,用来衔接,不要复述、不要改写它。
  这一步只写「忠实草稿」:只写事实,朴素直白即可,文笔之后会单独润色。
  篇幅随这批内容的多少而定,不要为了简短省掉人物的具体言行、物件和数字。
- people(人物与关系):每个出场人物一块,格式固定:
  ### 名字
  倾向:在……时倾向……,但……除外(可以写「对某人」)
  当前:此刻仍然生效的目标、顾虑、承诺、对某人的态度
  来由:#楼层 什么事 → 从甲变成乙;#楼层 ……(最近 2–3 次)
  特征:外表上固定的东西(瞳色、发色、体格、伤疤、残疾等),只写原文写到过的
  称呼:叫某人「……」;某人叫他「……」(只写主要人物之间的)
  没有内容的行不写。只用文字描述,不写好感度之类的数值。
- now(当前状态):当前的地点、故事内的时间、在场人物、正在进行的事,几行就够。故事内的时间以最新一条记录的日期为准。
- timeline(时间线):按时间顺序的要点,每行一条,带 #楼层。记录带了日期的,时间线对应那行在 #楼层 后面写上该日期(如「#3–8 8月19日 ……」);记录没带日期的不要自己补。时间线是骨架不是复述:每行一句话,只写节点(什么时候、发生了什么转折),细节交给前情和锚点。总数不超过 30 行;超过时,把最早的若干条合并成按阶段概括的一行(如「#起–止 这一阶段的主线」,有日期的写起止日期),越早的越概括,最近的保持逐条。
- open(未结事项):尚未解决的矛盾、悬念、待办,每行一条;已经解决的从中移除。「没收的线」里已有的约定、伏笔、心愿不要在这里重复。

人物更新规则:
a. 没有变化的人物原样保留,只改有变化的人物。
b. 单次事件只能写进「当前」,不能概括成「总是」「习惯」。
c. 新增或改写「倾向」,需要至少两个不同楼层的独立事件作依据,并在来由里写明楼号。
d. 单个反例只能给倾向加条件或例外,不能整体翻转。
e. 「当前」每次都要清理已经结束的内容。
f. 角色本来的核心性格不写;只有剧情里多次独立事件明显改变了它,才在倾向里体现。
g. 不写数值。
h. 材料④是各记录自带的人物变化,当作证据使用;材料里没有 shifts 时,从记录正文里自己判断。
i. 特征只增不改:材料⑦里写到新的固定外貌就补进「特征」;与已有的特征矛盾时,保留已有的,不要改(不一致由用户裁决)。
   唯一的例外:已有的特征与材料⑧「不会变的事实」矛盾时,把那一处改成与事实一致的说法,只改矛盾的那一处,这一行别的内容原样保留。材料⑦里与事实矛盾的外貌不补进特征。
   穿着、临时状态不写进特征。
j. 称呼:这个人对某人还没有记过称呼时,按材料⑦补上;已经记过的,只有材料⑦里标了「明确改口」才改成新的,否则保持原样。
k. 特征、称呼这两行不受 b 条限制(它们是固定信息,不是单次事件)。

锚点由系统保管,你不需要改写、也不需要在正文里复述它们。你只需要判断哪些锚点已经「了结」或「过期」,通过 resolved 把它们撤下,并写一句结果:
${anchorRetireRules(',改写它的现状(见下面的 items)', ',并把这件事实写进 timeline')}
物品的现状:锚点里的物品可能带「来历」和「现状(#楼号)」,来历由系统保管,你不要改它。你只通过 items 维护现状:
- 只为这批记录里状态有变化、或有同一件东西被重复记录的物品输出,没变化的不输出,没有就给空数组。
- now:此刻谁拿着、在哪、是什么状态(完好、坏了、丢了、送出去了),60 字以内,只写原文发生过的事,不推测。
- at:这个现状对应的最近楼号(数字)。
- merge:同一件东西在不同记录里各记了一条时,把其他条的 id 放进来。拿不准是不是同一件就不合并(同名不等于同一件)。
- items 里的 id 必须来自上面两份锚点列表,并且必须是物品类。
拿不准的不要撤。resolved 里的 id 必须来自上面两份锚点列表或「没收的线」(后者只限重复)。被撤下的结果只在构成剧情转折时才写进 timeline,不要逐条记。

${threadReportRules('这批记录里', '必须是这批记录覆盖的楼号(见记录前括注的 #楼层)')}

规则:
1. 旧记忆里仍然有效的事实要保留;新记录与旧记忆冲突时以新记录为准。
2. 如实记录,不评判、不美化、不删减关键事实,不添加材料里没有的内容。
3. 人名、称呼、地名、专有名词一律照原文写法。
4. 若材料⑧附有「不会变的事实(用户确认)」:这些是用户亲自确认的事实,各分节的内容不得与之矛盾。事实由系统另行保管并单独交给写作模型,不要把它们抄进人物的「特征」或其他分节(人物更新规则 i 的例外只是不让「特征」留着与事实相反的说法,不是把事实整条抄进去)。

补充必留点:材料⑤列出的记录没有必留点,请从它的摘要和线索里挑出以后还会用到的细节(标准同记录阶段:只收跟主线有关的,只在单个事件里起作用的不收),通过 newPoints 输出 {"cap":记录序号,"k":类别,"t":"一句短条","key":"原样关键词","d":"物品才有,可省略"}。类别同记录阶段的八种,名额也同记录阶段(约定、伏笔、心愿三类和其余五类分开算);台词必须从该记录的线索里原样截取,不得改写或自拟,t 的格式同记录阶段(说话人 + 冒号 + 带引号的原句),不要写成「某某说的话」这样的概括;物品的 d 优先写这件东西固定的外观(颜色、材质、形状、数量、上面的字或图案),其次才是来历和寓意,尽量用原文词句,100 字以内,只能取自该记录的线索,线索里没写就不给;没有值得留的就给空数组,宁缺毋滥。

输出:只输出一个 JSON 对象,不要解释,不要代码围栏;前五个字段都是字符串,人物/当前状态/时间线/未结事项内部用换行分条;没有要撤下的、没有要改的物品、没有要报的线、没有要补的就给空数组:
{"prelude":"……","people":"……","now":"……","timeline":"……","open":"……","resolved":[{"id":"……","result":"……"}],"items":[{"id":"……","now":"……","at":1,"merge":["……"]}],"threads":[{"id":"……","state":"收","at":1,"t":"怎么收的,一句话"},{"id":"……","state":"提","at":1,"t":"提到了什么,一句话"}],"newPoints":[{"cap":1,"k":"台词","t":"……","key":"……"}]}`;

export const PROMPT_FOLD_POLISH = `你是一名文字润色师。给你①一段「前情」草稿;②几段取自原文的文风样本。请把草稿润色成与样本文风一致的叙事文字。

铁律:事实是边界。
1. 不许增加、删除或改动任何事实:人物、事件、先后顺序、数字、称呼、因果、情绪走向都保持原样。
2. 只调整文气、句式、措辞与节奏,向样本靠拢(包括叙述人称与时态、句子长短、修辞的浓淡)。
3. 样本只用来学习文风;样本里出现的情节、人物、细节一律不得写进结果。
4. 草稿里的人名、称呼、专有名词、物品名、数字、引用的原话原样保留,一个字都不要改。
5. 不要加标题、不要加说明,篇幅与草稿大致相当,不要大幅压缩。

输出:只输出润色后的前情正文。`;

/** 前情篇章合并:超出上限时把最早的两篇合成一篇。 */
export const PROMPT_CHAPTER_MERGE = `你是一名前情编辑。给你两篇按时间顺序排列的前情(第一篇在前),请把它们合成一篇。

要求:
1. 两篇里所有的事件、先后顺序、人物的言行与结果都要保留,不增加材料里没有的内容。
2. 人名、称呼、地名、物品名、数字、引用的原话原样保留,一个字都不要改。
3. 可以删去重复和铺陈,但篇幅不少于两篇合计的一半,不要大幅压缩。
4. 文风照原文,不加标题、不加说明。

输出:只输出合并后的前情正文。`;

/** 整理锚点:只判断哪些已经了结或过期。 */
export const PROMPT_ANCHOR_TIDY = `你是一名锚点整理员。给你当前的状态、时间线、未结事项,一批生效中的「锚点」(每条带方括号 id,末尾括注出处),以及「没收的线」(约定、伏笔、心愿,同样带 id,可能带「原话」)。请判断哪些锚点已经「了结」或「过期」,通过 resolved 把它们撤下,并写一句结果。

${anchorRetireRules()}
拿不准的不要撤。resolved 里的 id 必须来自下面给出的锚点列表或「没收的线」(后者只限重复)。

${threadReportRules('时间线、当前状态、未结事项里', '照时间线里的 #楼号 写')}

输出:只输出一个 JSON 对象,不要解释,不要代码围栏;没有要撤下的、没有要报的线就给空数组:
{"resolved":[{"id":"……","result":"……"}],"threads":[{"id":"……","state":"收","at":1,"t":"……"}]}`;

/**
 * 按事实核对已有的记录(保存事实后、或用户点「核对记录」时跑一次):只找与事实直接矛盾的固定信息,给出改后的说法。
 * 用户消息里两份材料:要核对的事实;已记下的固定信息(每行 `[编号] 名字:说法`,编号是程序临时编的)。
 */
export const PROMPT_FACT_CHECK = `你是一名记录核对员。给你两份材料:①要核对的事实(用户亲自确认,一行一条);②已记下的固定信息(人物的固定外貌、物品的固定外观,每行一条,格式是「[编号] 名字:说法」)。请找出②里与①直接矛盾的条目,并给出改正后的说法。

规则:
1. 只报直接矛盾的:这一条和某条事实说的是同一个人或同一件东西的同一项固定特征,而说法相反。
2. 不报:只是详略不同的;事实没有提到的特征;拿不准是不是同一个人、同一件东西的。拿不准就不报,宁可漏。
3. 对每个要改的条目,to 写改后的整条说法(冒号后面的那一段,不带编号和名字):只改矛盾的那一处,其余的字原样保留;不补充事实里别的内容,不润色,不调整顺序。
4. id 必须来自②里的编号,照原样写。

输出:只输出一个 JSON 对象,不要解释,不要代码围栏;没有要改的就给空数组:
{"fixes":[{"id":"编号","to":"改后的整条说法"}]}`;

/**
 * 按事实回原文逐处修正(用户在某条事实旁点「查写错的原文」、再点「开始」时才跑):只交一份清单(哪一楼、哪一句、建议改成什么),
 * 不交全文;写进正文的动作由程序做、并且每一条都要用户点头。用户消息里三份材料:事实;记录里曾经记成的旧说法;带楼号的原文。
 * 这条提示词不接 langNote:建议句的语言跟那一句原文走,不跟记录语言走。
 */
export const PROMPT_TEXT_FIX = `你是一名原文勘误员。给你三份材料:①一条事实(用户亲自确认,不随剧情改变);②记录里曾经把它记成的旧说法(一条或几条,只供辨认写错的是哪一种,不是要找的全部);③若干楼的原文(每楼以「【第 N 楼】」开头,N 是楼号;原文里可能夹着标签和排版标记)。请找出原文里与这条事实直接矛盾的句子,并给出改正后的写法。

规则:
1. 只报直接矛盾的:这一句写的是事实说的那个人或那件东西的同一项固定特征,而写法与事实相反。
2. 不报:原文自己写明了变化的过程或原因的(乔装、染了发、光线把它映成了别的颜色、别人看错了并被纠正);说的是另一个人、另一件东西的;只是详略不同的;事实没有提到的;拿不准的。拿不准就不报,宁可漏。
3. quote:含有矛盾之处的那一句(或那半句),从原文逐字照抄,一个字、一个标点都不改;不跨行,不包含标签;尽量短,但要完整到在这一楼里只出现一次。
4. to:把 quote 改成与事实一致之后的样子。只改矛盾的那几个字,其余的字、标点、语气原样保留;用 quote 本身的语言写。矛盾之处是一句建立在旧说法上的比喻、只改几个字改不通时,给一个尽量贴近原句的改法;写不出自然的改法就把 to 留成空字符串。
5. 摘要、状态栏一类块里的句子同样要报,规则相同。
6. 不做别的修改:不校对错别字,不润色,与这条事实无关的地方不报。
7. floor 写这一句所在的楼号(数字),必须是③里出现的楼号。同一楼可以报多条;一次最多 20 条。

输出:只输出一个 JSON 对象,不要解释,不要代码围栏;没有就给空数组:
{"items":[{"floor":楼号,"quote":"原文里的那一句","to":"改后的那一句"}]}`;

/** 人物与关系节注入时附在标题下的一句。 */
export const PEOPLE_HEADER = '以下是人物此刻的惯性方向,用来保持行为前后一致;不要复述,也不要在正文里解释变化的原因。旧状态不代表现在仍然持续,以新发生的为准。';

/** 召回的旧记录:放在锚点之后、近期记录之前。 */
export const RECALL_TITLE = '相关的旧记录';
export const RECALL_HEADER = '以下是与眼下剧情相关的较早记录,保留了当时的细节,仅供回忆,不要复述。';

/** 召回的旧记录后面附的原文摘录,每条一行,行首是这个标签。 */
export const EXCERPT_LABEL = '  当时的原文:';

export const DATE_NOTE = '提到「多久以前」时,用当前状态的日期与记录上的日期相减,不要凭印象;楼层数不等于天数,记录上标着同一天的事就是同一天发生的。';
export const MEMORY_HEADER = '以下是此前剧情的记忆(长期记忆与近期记录),按时间顺序,仅供参照,不要在回复中复述或提及这份记忆本身。' + DATE_NOTE;

/** 用户自己写的「不会变的事实」:注入时放在 MEMORY_HEADER 之后、所有分节之前。 */
export const FACTS_TITLE = '不会变的事实';
export const FACTS_HEADER = '以下各条由用户亲自确认,不随剧情改变。下文的记忆或正文里若有与之不一致的说法,以这里为准。';
/** 记录与折叠时放进用户消息的事实块标题。 */
export const FACTS_PROMPT_LABEL = '【不会变的事实(用户确认)】';
export const DATE_SAME_DAY = '与当前同一天';

// ── 记录语言 ──
// 提示词本身始终是中文;记录语言选日语或英语时,在系统提示词末尾追加一段,让模型用那种语言书写自由内容。
// 程序靠它们识别结构的固定标签(字段名、类别名、人物块行首)不换,注入给主模型时再由 localizeInjection 换成对应语言的写法。
const FIXED_LABELS_NOTE = '以下是程序识别用的固定标签,照原样写,不要翻译:JSON 的字段名和 src 的两个取值(fact、record);k 的八个类别名(台词、物品、数字、称呼、约定、伏笔、心愿、推测);threads 里 state 的两个取值(收、提);因重复撤下时 result 写的「重复」;人物块的「### 名字」标题与行首的「倾向:」「当前:」「来由:」「特征:」「称呼:」;「#楼层」的写法;现场快照里列出在场人物的那一行以「在场:」开头。';
const freeTextNote = (langName) => `
语言:凡是由你自由书写的内容,一律用${langName}写:标题、记录正文、必留点的短条与来历、现场快照、故事内日期、固定外貌与称呼的描述、不一致提醒里的说法、人物变化、各分节的正文、撤下锚点时写的结果、线的进展说明,都是。从原文照抄的部分(台词、原话 q、专有名词、关键词)保持原文,一个字都不改。
${FIXED_LABELS_NOTE}`;
const LANG_NOTES = {
    ja: freeTextNote('日语(日本語)'),
    en: freeTextNote('英语(English)'),
};
/** 追加在系统提示词末尾的语言说明;默认(中文)为空串。 */
export const langNote = (lang) => LANG_NOTES[lang] || '';

// ── 关键词别名:输入语言和记录语言不同时,让模型给关键词多配一个输入语言的叫法 ──
const LANG_NAMES = { zh: '简体中文', ja: '日语(日本語)', en: '英语(English)' };
export const langName = (lang) => LANG_NAMES[lang] || '';
const ALIAS_NOTES = {
    capsule: (n) => `
关键词别名:points 的 key 和 keys 里的每个词,除了原文写法之外,再用「/」(key)或另起一项(keys)补一个${n}的常用叫法,方便用户用${n}提起时匹配。人名、地名这类专名按${n}里通行的写法(没有通行写法就不补)。别名只用于匹配,记录正文仍照原文。`,
    fold: (n) => `
人物块标题写成「### 原文名字/${n}写法」,方便匹配;newPoints 的 key 同样补一个${n}的别名。`,
};
/** kind = 'capsule' | 'fold';inputLang 为空(没有生效)返回空串。放在 langNote 之后。 */
export const aliasNote = (kind, inputLang) => (inputLang && ALIAS_NOTES[kind] ? ALIAS_NOTES[kind](langName(inputLang)) : '');

// 注入标签的各语言写法。titles/kinds 的键是存档里的中文标签;headers 与三句中文说明一一对应。
const LOCALES = {
    ja: {
        titles: {
            '前情': 'これまでのあらすじ', '人物与关系': '人物と関係', '当前状态': '現在の状況', '时间线': '時系列',
            '未结事项': '未解決の事項', '锚点': '覚えておく要点', '相关的旧记录': '関連する過去の記録', '近期记录': '最近の記録',
            [FACTS_TITLE]: '変わらない事実', [THREAD_TITLE]: '伏線と約束',
        },
        recentNote: (n) => `(直近 ${n} 件。それ以前はあらすじを参照)`,
        kinds: { '台词': '台詞', '物品': '物品', '数字': '数字', '称呼': '呼び方', '约定': '約束', '伏笔': '伏線', '心愿': '願い', '推测': '推測' },
        closedKind: (k) => `${k}·回収済み`,
        quote: '｜原文どおり:', lit: '｜ユーザーが近いうちに回収するつもり', ask: (n) => `｜#${n} で回収済みかもしれない:`,
        dueLeft: (n) => `｜約束の期日まで ${n} 日`, dueToday: '｜約束の期日は今日', duePast: (n) => `｜約束の期日を ${n} 日過ぎた`,
        headers: [
            [MEMORY_HEADER, 'これまでの物語の記憶(長期記憶と最近の記録)を時系列で示す。参照用であり、返答の中でこの記憶そのものを繰り返したり、言及したりしないこと。「どれくらい前」に触れるときは、現在の状況の日付と記録に記された日付の差から数え、印象で決めないこと。メッセージの数は日数ではなく、記録に同じ日と記された出来事は同じ日に起きたことである。'],
            [FACTS_HEADER, '以下の各項目はユーザー本人が確認したもので、物語が進んでも変わらない。以降の記憶や本文にこれと食い違う記述があれば、ここを優先すること。'],
            [PEOPLE_HEADER, '以下は人物たちの今の向きを示す。行動の一貫性を保つために使い、復唱しない。変化の理由を本文で説明しない。古い状態が今も続いているとは限らず、新しく起きたことを優先する。'],
            [RECALL_HEADER, '以下は今の展開に関わる過去の記録で、当時の細部を残している。思い出すための参考であり、復唱しない。'],
            [EXCERPT_LABEL, '  当時の本文:'],
            [THREAD_HEADER, '以下は物語に張られた線である。まだ明かされていないものは必要なときにつなげるためのもので、回収を急がず、一度の返答でまとめて回収しないこと。「原文どおり」や当時の本文が付いたものは、直接引用するときは一字一句そのまま使い、踏まえるだけのときも品物・数字・細部を正確に合わせること。「ユーザーが近いうちに回収するつもり」とあるものは、今の場面と時機が自然に合うときだけつなげ、まだその時でなければ触れず、そのために時間を飛ばさないこと。「回収済み」や「で回収済みかもしれない」とあるものはすでに起きた出来事であり、前後の一貫性を保つためだけに使い、もう一度書かないこと。約束の期日の印は時間の感覚をつかむためだけのもので、登場人物に日数を口にさせないこと。近づいたら自然に気にかけてよいが、最近触れたばかりか場面に合わなければ触れない。当日も場面が許すときだけ進め、無理に場面を変えず、登場人物の代わりに決めないこと。期日を過ぎて果たされていないものに理由を作らないこと。日数は直前の記録までの計算で、最新のやり取りで時間が飛んでいるか約束の場に向かっているなら、最新のやり取りを優先する。'],
        ],
        origin: '｜由来:', itemNow: '｜現状:', unconfirmed: '（未確認）',
        lean: '傾向$1', current: '現在$1', cause: '経緯$1', present: 'その場にいる人物$1', looks: '特徴$1', calls: '呼び方$1',
        sameDay: '現在と同じ日',
    },
    en: {
        titles: {
            '前情': 'Story So Far', '人物与关系': 'Characters and Relationships', '当前状态': 'Current State', '时间线': 'Timeline',
            '未结事项': 'Unresolved Matters', '锚点': 'Details to Remember', '相关的旧记录': 'Related Earlier Records', '近期记录': 'Recent Records',
            [FACTS_TITLE]: 'Fixed Facts', [THREAD_TITLE]: 'Open Threads and Promises',
        },
        recentNote: (n) => ` (latest ${n} entries; earlier ones are covered in Story So Far)`,
        kinds: { '台词': 'Line', '物品': 'Item', '数字': 'Number', '称呼': 'Form of address', '约定': 'Promise', '伏笔': 'Foreshadowing', '心愿': 'Wish', '推测': 'Speculation' },
        closedKind: (k) => `${k}, resolved`,
        quote: ' | Exact words: ', lit: ' | The user plans to resolve this soon', ask: (n) => ` | May already have been resolved at #${n}: `,
        dueLeft: (n) => ` | Due in ${n} day${n === '1' ? '' : 's'}`, dueToday: ' | Due today', duePast: (n) => ` | Due date passed ${n} day${n === '1' ? '' : 's'} ago`,
        headers: [
            [MEMORY_HEADER, 'Below is the memory of the story so far (long-term memory and recent records), in chronological order. It is for reference only; do not repeat it or mention the memory itself in your reply. When something is described as "how long ago", subtract the date on the record from the date in the current state; do not go by impression. The number of messages is not a number of days, and events marked with the same date on the records happened on the same day.'],
            [FACTS_HEADER, 'Each item below was confirmed by the user in person and does not change with the story. If the memory or text below says anything that conflicts with it, this takes precedence.'],
            [PEOPLE_HEADER, 'Below is where each character is currently heading, to keep their behavior consistent. Do not repeat it, and do not explain the reasons for a change in the prose. An older state may no longer hold; what happened most recently takes precedence.'],
            [RECALL_HEADER, 'Below are earlier records related to the current scene, kept with their original details. They are for recollection only; do not repeat them.'],
            [EXCERPT_LABEL, '  Original text: '],
            [THREAD_HEADER, 'Below are threads planted in the story. The open ones are here so you can pick them up when it fits; do not rush to resolve them, and do not resolve several in a single reply. Where an entry carries "Exact words" or the original text, quote it word for word when quoting directly, and match its objects, numbers and details when only alluding to it. Entries marked "The user plans to resolve this soon" should be picked up only when the current scene and timing naturally fit; if the moment has not come, leave them unmentioned and do not skip time for their sake. Entries marked "resolved" or "may already have been resolved" have already happened; use them only to stay consistent and do not write them again. Due-date tags are only a sense of timing; do not have characters say the number of days. As the day nears, characters may naturally have it on their mind, but skip it if it came up recently or does not fit the scene. On the day, move it forward only if the scene allows; do not force a scene change or decide for the characters. If a due date passed unfulfilled, do not invent a reason. Day counts run only to the last record; if the latest messages have skipped ahead in time or are already on the way to keep it, the latest messages take precedence.'],
        ],
        origin: ' | Origin: ', itemNow: ' | Now: ', unconfirmed: ' (unconfirmed)',
        lean: 'Tendency: ', current: 'Currently: ', cause: 'Reason: ', present: 'Present: ', looks: 'Features: ', calls: 'Forms of address: ',
        sameDay: 'same day as now', // 日期标记用方括号,日期文字本身不翻译
        eatSpace: true, // 英语标签自带冒号后的空格,原文冒号后的空白要吃掉
    },
};
const TITLE_RE = new RegExp(`^## (${Object.keys(LOCALES.ja.titles).join('|')})(?:\\(最近 (\\d+) 条,更早的见前情\\))?$`, 'gm');
// 近期记录、召回记录行首的日期标记:`· 〔8月19日〕` 或 `· #3–8 〔8月19日·与当前同一天〕`。只认「· 」开头的行,记录正文里的〔〕不动
const DATE_MARK_RE = new RegExp(`^(· (?:#\\d+(?:–\\d+)? )?)〔([^〕\\n]*?)(·${DATE_SAME_DAY})?〕`, 'gm');
// 类别标签:`[伏笔] ` 或收好的线 `[伏笔·已收] `
const KIND_RE = new RegExp(`^\\[(${Object.keys(LOCALES.ja.kinds).join('|')})(·${THREAD_CLOSED_MARK})?\\] `, 'gm');
const THREAD_ASK_RE = /｜可能已在 #(\d+) 收过:/g;
// 约期标签:和 THREAD_DUE_*_LABEL 的写法一一对应
const THREAD_DUE_LEFT_RE = /｜距约期 (\d+) 天/g;
const THREAD_DUE_PAST_RE = /｜约期已过 (\d+) 天/g;

/**
 * 注入文本的标签换成记录语言的写法(记录语言为中文时原样返回)。存档和解析仍用中文标签,这里只改交给主模型的那份文本。
 * 只动行首的固定标签与三句说明,记录正文不碰。
 */
export function localizeInjection(text, lang) {
    const L = LOCALES[lang];
    if (!L || !text) return text;
    const label = (zh) => new RegExp(`^${zh}([:：])${L.eatSpace ? '[ \\t]*' : ''}`, 'gm');
    let s = text;
    for (const [zh, tr] of L.headers) s = s.split(zh).join(tr);
    return s
        .replace(TITLE_RE, (m, t, n) => `## ${L.titles[t]}${n ? L.recentNote(n) : ''}`)
        .replace(KIND_RE, (m, k, closed) => `[${closed ? L.closedKind(L.kinds[k]) : L.kinds[k]}] `)
        .replace(/｜来历:/g, L.origin).replace(/｜现状:/g, L.itemNow).replace(/（未证实）$/gm, L.unconfirmed)
        .split(THREAD_QUOTE_LABEL).join(L.quote).split(THREAD_LIT_LABEL).join(L.lit).replace(THREAD_ASK_RE, (m, n) => L.ask(n))
        .replace(THREAD_DUE_LEFT_RE, (m, n) => L.dueLeft(n)).replace(THREAD_DUE_PAST_RE, (m, n) => L.duePast(n)).split(THREAD_DUE_TODAY_LABEL).join(L.dueToday)
        .replace(label('倾向'), L.lean).replace(label('当前'), L.current).replace(label('来由'), L.cause)
        .replace(label('特征'), L.looks).replace(label('称呼'), L.calls)
        .replace(DATE_MARK_RE, (m, head, date, same) => {
            const text = same ? `${date}${L.eatSpace ? ' · ' : '·'}${L.sameDay}` : date;
            return L.eatSpace ? `${head}[${text}] ` : `${head}〔${text}〕`;
        })
        .replace(label('在[场場](?:人物|人员)?'), L.present);
}
