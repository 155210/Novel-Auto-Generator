// ============================================================
// novelImporter/core.js - 小说导入改写：纯逻辑层
//
// 不碰 DOM、不碰酒馆，只做：清洗分层、拼提示词、解析回复、应用补丁、
// 称呼替换、世界书合并、表格指令模拟、楼层组装、运行引擎。
// 浏览器里挂到 window.NovelImporterCore，测试里直接 eval 后取 globalThis.NovelImporterCore。
//
// 设计要点：
// - 整本书只让 AI 读一遍，每层一次调用同时返回 标题/摘要/补丁/世界书/表格/称呼
// - 不改的原文由程序拼回，AI 只输出补丁；剧情改写模式下才输出整层正文
// - 表格操作让 AI 按「表名 + 主键 + 列名」给，行号由程序按记忆表格插件的执行规则换算
// - 处理时始终用原名，称呼替换在渲染时统一做，前面的层也能用上后面才发现的称呼
// ============================================================

(function (root) {
    'use strict';

    const VERSION = '1.8.14';

    // ============================================
    // 默认配置
    // ============================================

    const CN_NUM = '0-9０-９一二三四五六七八九十百千万零两';
    const LEGACY_CHAPTER_REGEX_1 = `^(?:第[${CN_NUM}]+[章话話回节節卷篇幕][^\\n]{0,40}|[0-9]{1,5}[.．、 ][^\\n]{1,40}|(?:Chapter|CHAPTER|Ch\\.)\\s*[0-9]+[^\\n]{0,60}|제\\s*[0-9]+\\s*[화장][^\\n]{0,40}|(?:序章|楔子|尾声|尾聲|终章|終章|番外|プロローグ|エピローグ|Prologue|Epilogue|PROLOGUE|EPILOGUE)[^\\n]{0,40})$`;
    // 「36-贤妻的条件」这种「数字-标题」也算章节
    const DEFAULT_CHAPTER_REGEX = `^(?:第[${CN_NUM}]+[章话話回节節卷篇幕][^\\n]{0,40}|[0-9]{1,5}[.．、 \\-－—][^\\n]{1,40}|(?:Chapter|CHAPTER|Ch\\.)\\s*[0-9]+[^\\n]{0,60}|제\\s*[0-9]+\\s*[화장][^\\n]{0,40}|(?:序章|楔子|尾声|尾聲|终章|終章|番外|プロローグ|エピローグ|Prologue|Epilogue|PROLOGUE|EPILOGUE)[^\\n]{0,40})$`;

    const DEFAULT_AD_PATTERNS = [
        '^=+$',
        '^继续阅读$',
        '请收藏[:：]?',
        '(最新章节|全文阅读|免费阅读|手机阅读|无弹窗|笔趣阁|www\\.|\\.com|\\.net)',
    ];

    /** 勾了「保留分隔线」时，去掉会删「=====」这类分隔线的广告规则 */
    function adPatternsFor(settings) {
        const list = (settings && settings.adPatterns) || [];
        if (!settings || !settings.keepSeparatorLines) return list;
        return list.filter((p) => {
            try {
                return !['=====', '＝＝＝＝＝', '-----', '*****', '~~~~~', '—————'].some((x) => new RegExp(p).test(x));
            } catch (e) {
                return true;
            }
        });
    }

    // 行内水印：只删掉命中的那一段，不删整行（如「bg90○ cc」「xunbeiyi8点cc」）
    const DEFAULT_INLINE_AD_PATTERNS = [
        '[A-Za-z0-9]{2,}\\s?(?:[^\\sA-Za-z0-9\\u3400-\\u9fff]|[点點])\\s?(?:cc|com|net|org|cn)(?![A-Za-z])',
    ];

    const DEFAULT_REWRITE_PROMPT = `- 补充内容贴合原文文风，不要改变剧情，不要添加原文没有的事件。`;
    // 1.5.54 以前默认改写要求里的两行（逐句补说话人，思考量很大），旧设置里原样还在的话加载时删掉
    const OLD_SPEAKER_RULE_LINES = [
        '- 对话之后如果看不出是谁说的，用一句简短的动作或神态补上说话人，例如：“……。”裘月寒蹙眉道。',
        '- 已经能看出说话人的对话不要补。',
    ];
    function dropOldSpeakerRule(text) {
        return String(text || '')
            .split('\n')
            .filter((l) => !OLD_SPEAKER_RULE_LINES.includes(l.trim()))
            .join('\n');
    }

    /** 扩写比例：下限 ratio、上限 max（百分比，0 = 不设）。只有上限时不用补的层可以不补 */
    function expansionText(ratio, chars, max = 0) {
        const lo = Math.max(0, Number(ratio) || 0);
        let hi = Math.max(0, Number(max) || 0);
        if (hi && hi < lo) hi = lo;
        const n = (r) => Math.round((chars * r) / 100);
        const tail = '不要为凑字数写空话';
        if (lo && hi) return `本层补充内容约为原文字数的 ${lo}% 到 ${hi}%（原文约 ${chars} 字，补约 ${n(lo)} 到 ${n(hi)} 字）；${tail}`;
        if (lo) return `本层补充内容至少约为原文字数的 ${lo}%（原文约 ${chars} 字，至少补约 ${n(lo)} 字）；这是下限，确实需要可以多补，但${tail}`;
        if (hi) return `本层补充内容最多约为原文字数的 ${hi}%（原文约 ${chars} 字，最多补约 ${n(hi)} 字）；需要补的地方才补，觉得不用补就不补，${tail}`;
        return `本层不要求补充字数：需要补的地方才补，觉得不用补就不补，${tail}`;
    }

    const THINK_BRIEF = '## 思考要求\n- 思考只用来决定哪些地方要改、大概怎么改；不要在思考里逐段逐句过一遍原文，也不要逐条推敲补丁或逐处列出要换的称呼，想好就直接写进输出';

    const DEFAULT_DIVERGENCE_RULES = `- 出现主角把自己的女人送给别人（送女）的情节
- 出现主角的女人被他人染指、背叛主角（NTR、绿帽）的情节`;

    // 送女 / NTR 类规则最容易误判（把主角自己的亲热戏当成 NTR），判断时统一带上这几条
    const TOXIC_JUDGE_NOTES = `判断时注意（宁可漏判，不要误判）：
- 「主角的女人」指主角的妻子、女友、后宫，或已经和主角确定关系的女性
- 主角本人和她亲热、做爱、调情一律不算；必须是主角以外的人和她发生亲密行为或性关系，或者她主动背叛主角投向别人，才算
- 只是被别人搭讪、调戏、意淫、言语骚扰，或者企图未遂、被阻止的，不算
- 拿不准是不是主角、是不是「主角的女人」时，不算`;

    const DEFAULT_DIVERGENCE_DIRECTION = `把相关情节改成没有发生：保持其他角色的性格和动机不变，后续剧情顺着这个改动自然发展，直到能重新接回原文为止。`;

    // 世界书分类：字段和「TXT转世界书」的自定义提取分类一样，可以直接互相导入；constant 是本模块加的「常驻（蓝灯）」
    const wbCat = (name, enabled, isBuiltin, entryExample, keywordsExample, contentGuide) => ({
        name,
        enabled,
        isBuiltin,
        entryExample,
        keywordsExample,
        contentGuide,
        defaultPosition: 0,
        defaultDepth: 4,
        defaultOrder: 100,
        autoIncrementOrder: false,
        constant: false,
    });
    const DEFAULT_WORLDBOOK_CATEGORIES = [
        wbCat('角色', true, true, '角色真实姓名', ['真实姓名', '称呼1', '称呼2', '绰号'], '基于原文的角色描述，包含但不限于**名称**:（必须要）、**性别**:、**年龄**:（原文写明才填）、**身份**:、**外貌**:、**性格**:、**能力/境界**:、**与主角关系**:、**重要经历**:、**话语示例**:等（实际嵌套或者排列方式按合理的逻辑）'),
        wbCat('地点', true, true, '地点真实名称', ['地点名', '别称', '俗称'], '基于原文的地点描述，包含但不限于**名称**:（必须要）、**位置**:、**特征**:、**重要事件**:等（实际嵌套或者排列方式按合理的逻辑）'),
        wbCat('组织', true, true, '组织真实名称', ['组织名', '简称', '代号'], '基于原文的组织描述，包含但不限于**名称**:（必须要）、**性质**:、**成员**:、**目标**:等（实际嵌套或者排列方式按合理的逻辑）'),
        wbCat('设定', true, false, '设定名称', ['设定名', '别称'], '世界规则、修炼体系、境界划分、特殊名词的解释，包含但不限于**名称**:、**说明**:、**相关角色或势力**:等'),
        wbCat('道具', false, false, '道具名称', ['道具名', '别名'], '基于原文的道具描述，包含但不限于**名称**:、**类型**:、**功能**:、**来源**:、**持有者**:等'),
        wbCat('玩法', false, false, '玩法名称', ['玩法名', '规则名'], '基于原文的玩法/规则描述，包含但不限于**名称**:、**规则说明**:、**参与条件**:、**奖惩机制**:等'),
        wbCat('章节剧情', false, false, '第X章', ['章节名', '章节号'], '该章节的剧情概要，包含但不限于**章节标题**:、**主要事件**:、**出场角色**:、**关键转折**:、**伏笔线索**:等'),
        wbCat('角色内心', false, false, '角色名-内心世界', ['角色名', '内心', '心理'], '角色的内心想法和心理活动，包含但不限于**原文内容**:、**内心独白**:、**情感变化**:、**动机分析**:、**心理矛盾**:等'),
    ];

    /** 统一成 TXT转世界书的分类格式；旧版本模块的 {name, enabled, constant, guide} 也认 */
    function normalizeCategory(c) {
        const name = String((c && c.name) || '').trim();
        const kw = Array.isArray(c.keywordsExample) ? c.keywordsExample : String(c.keywordsExample || '').split(/[,，]/);
        const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : d);
        return {
            name,
            enabled: c.enabled !== false,
            isBuiltin: !!c.isBuiltin,
            entryExample: String(c.entryExample || `${name}名称`),
            keywordsExample: kw.map((k) => String(k).trim()).filter(Boolean).length ? kw.map((k) => String(k).trim()).filter(Boolean) : [`${name}名`],
            contentGuide: String(c.contentGuide ?? c.guide ?? `基于原文的${name}描述`),
            defaultPosition: num(c.defaultPosition, 0),
            defaultDepth: num(c.defaultDepth, 4),
            defaultOrder: num(c.defaultOrder, 100),
            autoIncrementOrder: !!c.autoIncrementOrder,
            constant: !!c.constant,
        };
    }

    function normalizeCategories(list) {
        const seen = new Set();
        return (Array.isArray(list) ? list : []).map(normalizeCategory).filter((c) => c.name && !seen.has(c.name) && seen.add(c.name));
    }

    // 整理条目（和 TXT转世界书 的「整理条目」同一个默认提示词，{CONTENT} 换成条目内容）
    const DEFAULT_CONSOLIDATE_PROMPT = `你是世界书条目整理专家。请整理以下条目内容，去除重复信息，合并相似描述，保留所有独特细节。

## 整理规则
1. 合并重复的属性描述（如多个"性别"只保留一个）
2. 整合相似的段落，去除冗余
3. 保留所有独特信息，不要丢失细节
4. 使用清晰的markdown格式输出
5. 关键信息放在前面

## 原始内容
{CONTENT}

请直接输出整理后的内容（纯文本，不要JSON包装）：`;

    // 主角和女主的角色条目按人设格式写，导入后可直接当用户人设 / 角色人设用
    const PERSONA_GUIDE = `- 角色条目多给一个 "定位" 字段：主角 / 女主 / 配角。女主指和主角有感情线或明显暧昧的女性角色
- 定位为主角或女主的条目，"内容" 按人设格式写完整：**名称**、**性别**、**年龄**（原文写明才填）、**身份**、**外貌**、**性格**、**说话风格**、**背景经历**、**能力/境界**、**与主角关系**、**话语示例**（从原文摘 1 到 3 句）
- 配角条目写简要信息即可`;

    const DEFAULT_TABLE_ROLES = {
        singleRow: ['时空表格'],
        appendOnly: ['事件历史', '重要事件历史表格'],
        // 同一个人可以占多行的表：「表名」或「表名：用来区分各行的列名」（一个人的几件物品靠物品名分开）
        multiRow: ['重要物品表格：物品名'],
        eventTable: '事件历史',
        summaryTable: '大总结',
        summaryThreshold: 20,
        eventsPerLayer: '3到5',
    };

    // 每层回复的输出格式（设置里可以改，清空或点「恢复默认」回到这里）
    const OUTPUT_FORMAT = `## 输出格式（严格遵守，按顺序输出这些标签，不要输出其他内容）
<bt>本层标题，10 字以内，概括本层主要剧情</bt>
<摘要>本层剧情摘要，100 到 200 字，写清楚谁做了什么</摘要>
<补丁>
每行一条补丁，没有就留空。格式：
P段号 | 锚点 | +补充内容      在锚点文字之后插入补充内容
P段号 | 锚点 | =替换内容      把锚点文字整体替换成替换内容
P段号 |  | +补充内容         在该段末尾追加
P段号 |  | ++新段落          在该段之后另起一段
</补丁>
<改写判定>{"触发": false, "规则": "", "说明": "", "回归原文": false, "事实": [], "作废": []}</改写判定>
<称呼>本层新出现的、指代主角的称呼，用 / 分隔；没有就留空</称呼>
<世界书>JSON，没有新内容就输出 {}</世界书>
<表格>JSON，没有变化就输出 {}</表格>`;

    // 色情判定：只回「是」或「否」，程序按这个在楼层标题末尾加标记（不让 AI 自己改标题，免得顺手把标题也改了）
    const NSFW_FORMAT = '<色情>本层正文里有性爱或露骨的色情描写就写「是」，没有就写「否」</色情>';
    /** <色情> 的内容 → true / false；没写或看不懂 → null */
    function parseNsfw(text) {
        const t = String(text || '').replace(/[\s「」"'。.]/g, '');
        if (!t) return null;
        if (/^(否|无|没有|不是|no|false)/i.test(t)) return false;
        if (/^(是|有|yes|true)/i.test(t)) return true;
        return null;
    }

    // 放在输出格式后面的 JSON 写法提醒
    const JSON_REMINDER = `<改写判定>、<世界书>、<表格> 里必须是能被 JSON.parse 解析的合法 JSON：键和字符串一律用英文双引号 "，字符串里要用引号就写成 \\" 或改用「」，字符串里不要直接回车（换行写 \\n），不要注释、尾逗号、代码块标记。`;

    const DEFAULT_SETTINGS = {
        // 分层
        layerChars: 15000,
        alignToChapter: true,
        // 对照原文校对：小说是中文译文、另选了外文原文时用
        compareRegex: '', // 原文的章节标题规则，空 = 默认（第1話、プロローグ……）
        compareFluency: true, // 也改读不通的句子
        compareDoubt: true, // 重点核对（）括起来的存疑句
        chapterRegex: DEFAULT_CHAPTER_REGEX,
        adPatterns: DEFAULT_AD_PATTERNS.slice(),
        keepSeparatorLines: false, // 保留「=====」这类分隔线（不按广告行删）
        adRemovePrevLine: true,
        inlineAdPatterns: DEFAULT_INLINE_AD_PATTERNS.slice(),
        // 全书出现这么多次以上的长段落当作盗版站塞的垃圾段删掉，0 为不删
        repeatParaLimit: 3,
        repeatParaMinChars: 12,
        // 用户在「清掉的内容」里点了保留的段落，分层时不删
        cleanKeep: [],

        // 改写
        expansionRatio: 0,
        expansionMax: 10,
        rewritePrompt: DEFAULT_REWRITE_PROMPT,
        outputFormat: OUTPUT_FORMAT,
        jsonReminder: JSON_REMINDER,
        maxPatchChars: 120,
        extraRules: '',
        // 酒馆里开着的世界书当作输出要求发给 AI；stWorldExclude 是取消勾选的书名
        stWorldEnabled: false,
        stWorldExclude: [],
        stWorldEntryExclude: [], // 单独关掉的条目：「书名::uid」

        // 剧情改写（送女/NTR 等）
        divergenceEnabled: true,
        divergenceRules: DEFAULT_DIVERGENCE_RULES,
        divergenceDirection: DEFAULT_DIVERGENCE_DIRECTION,
        recapLayers: 2, // 前情提要带最近几层的摘要；剧情改写中额外带上从改写起点开始的（最多 10 层）

        // 称呼
        protagonistName: '',
        protagonistAliases: [],
        aliasBlacklist: [],
        aliasMode: 'user', // user：{{user}}；persona：酒馆当前 user 名字；custom：自定义
        aliasTarget: '',
        // mixed：主角全名导出时由程序直接换，昵称、外号、尊称和下面列出的易混称呼交给 AI 按语境换
        // ai：全部交给 AI；text：全部由程序按称呼直接换
        aliasReplaceBy: 'mixed',
        aliasAmbiguous: '', // 交给 AI 按语境判断的称呼，每行一个（别的角色也用的昵称等）；单字称呼自动算在内
        personaName: '',
        useUserMacro: false,

        // 标签与标题
        titleTag: 'bt',
        floorTags: '',
        floorTagsBefore: '', // 额外放在标题和正文之间的标签，逗号分隔
        bodyInlineTags: 'TimeFormat', // 夹在正文中间时留在原位置的标签（不挪到正文前后），逗号分隔
        wordReplace: '', // 词语替换：每行「原词 → 新词」
        wordReplaceMode: 'ai', // ai：写进提示词让 AI 输出时按语境换；text：导出和导入酒馆时按文字直接换 // 额外放进楼层的标签：从 AI 原始回复里取，放在正文后面，逗号分隔
        bodyTag: '正文',
        titleMode: 'ai', // ai：AI 起标题；original：用原文章节标题
        titleFormat: '#第{n}{unit}：{title}',
        nsfwMarkEnabled: true, // 每层让 AI 顺带判断有没有色情内容，有就在楼层标题末尾加 nsfwMark
        nsfwMark: '🔞',
        bodyTitleFormat: '', // 正文里章节标题的格式；空着跟楼层标题格式一样（楼层标题格式里没有 {unit}，比如「第{n}层」时用默认的第X章/话）
        chapterUnit: 'auto', // auto：按原文判断；章；话

        // 翻译：auto 时原文大部分不是中文就整层翻译成简体中文
        translateMode: 'auto',
        importHighlight: 'off', // 导入酒馆时标出 AI 补充/改写的字（聊天记录导出成 EPUB 时带上）：off；mark：黄底；color：彩色字
        imageMode: 'bbi', // bbi：柏宝绘格式（聊天记录导出能打进 EPUB）；img：直接 <img>；off：不导入插图
        tableMessageTemplate: '', // 记忆插件设置里的「消息模板」，从插件读取或手填
        useMessageTemplate: true,
        glossaryEnabled: true, // 翻译时用术语表统一人名地名（只发给 AI，不进正文）
        glossaryMax: 300, // 每层最多带多少条（只带本层原文里出现的）
        writeTableEdit: true,
        // 楼层里正文标签前后各空一行：酒馆的 Markdown 会把夹在 <正文>…</正文> 里的换行吞掉，没有美化正则时整层挤成一坨
        bodyBlankLines: true,
        // 每层楼在 </正文> 后面写一段摘要（总结类插件读这个），{{摘要}} 换成本层摘要
        floorSummaryEnabled: false,
        floorSummaryTemplate: '<Plotline>\n<details><summary>摘要</summary>\n{{摘要}}\n</details>\n</Plotline>',

        // 世界书
        worldbookEnabled: true,
        worldbookCategories: DEFAULT_WORLDBOOK_CATEGORIES.map((c) => ({ ...c, keywordsExample: c.keywordsExample.slice() })),
        worldbookPrompt: '',
        worldbookContextChars: 6000,
        // 已有条目又被输出时：replace 一律整条替换；auto 看 AI 回的像不像只写了追加的一段，像就接在旧内容后面
        wbUpdateMode: 'replace',
        plotSummaryEntries: true,
        wbDefaultEntries: [],
        wbConsolidatePrompt: '', // 整理条目的提示词，空的用默认 // 默认世界书条目：[{category, name, keys, content, constant, position, depth, order}]，导出时固定加进去
        // 每层 <摘要> 的写法；摘要导出为「剧情」条目，也用作前情提要和角色卡简介
        summaryGuide: '本层剧情摘要，100 到 200 字，写清楚谁做了什么',
        // 承接上一层：带上一层正文最后多少字（0 不带），以及上一层回复里哪些标签原样一起发（逗号分隔）
        prevTailChars: 300,
        carryTags: '',
        customTags: '',
        feedbackEditMode: 'smart', // 按意见改这层：smart 先让 AI 只改相关段落（需要时自己要求整层重做）；full 整层重新输出 // 自定义标签：每行「标签名：要AI写什么」，AI 写在正文后面，自动放进楼层、带给下一层
        plotPosition: 0,
        plotDepth: 4,
        plotOrder: 50,
        plotAutoIncrement: true, // 剧情条目顺序按层递增
        userMacroToName: true, // 导入酒馆时楼层里的 {{user}} 换成酒馆当前用户名（酒馆显示楼层时不替换宏）

        // 表格
        tablesEnabled: true,
        tableRoles: { ...DEFAULT_TABLE_ROLES },
        tablePrompt: '',
        tableContextRows: 30,
        tableContextAll: false, // 每层把表格的行全部发给 AI（不只发本层提到的）

        // 审阅
        reviewMode: 'divergence', // off | every | divergence

        // 运行
        concurrency: 1,
        retries: 2,
        netRetries: 3, // 请求失败（断网、超时、传到一半断了）最多再试几次，0 = 不重试
        layerDelayMin: 0, // 每层之间随机等几秒：最少
        layerDelayMax: 0, // 最多；都是 0 就不等
    };

    // ============================================
    // 小工具
    // ============================================

    function clone(v) {
        return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
    }

    function escapeRegExp(s) {
        return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    /** 粗估 token：中日韩字符按 1.1，其余按 4 个字符 1 个 */
    const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    const CN_UNIT = { 十: 10, 百: 100, 千: 1000, 万: 10000 };

    /** 「十二」「一百零三」「１２」「12」转成数字，转不了返回 NaN */
    function cnToInt(str) {
        const t = String(str || '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
        if (/^\d+$/.test(t)) return Number(t);
        let total = 0;
        let section = 0;
        let num = 0;
        for (const ch of t) {
            if (ch in CN_DIGIT) num = CN_DIGIT[ch];
            else if (ch in CN_UNIT) {
                const u = CN_UNIT[ch];
                if (u === 10000) {
                    total += (section + num) * u;
                    section = 0;
                } else section += (num || 1) * u;
                num = 0;
            } else return NaN;
        }
        return total + section + num;
    }

    /** 拆章节标题：{num, unit, title}。认不出来返回 null */
    function parseChapterTitle(line) {
        const t = String(line || '').trim();
        let m = new RegExp(`^第\\s*([${CN_NUM}]+)\\s*([章话話回节節])\\s*[：:、.．\\-—\\s]*(.*)$`).exec(t);
        if (m) return { num: cnToInt(m[1]), unit: /[话話]/.test(m[2]) ? '话' : '章', title: m[3].trim() };
        // 「36-贤妻的条件」「76——春天的风」：横线可以连着两三个
        m = /^([0-9]{1,5})\s*(?:[.．、 ]|[\-－—–]+)\s*(.*)$/.exec(t);
        if (m) return { num: Number(m[1]), unit: '', title: m[2].trim() };
        m = /^(?:Chapter|CHAPTER|Ch\.)\s*([0-9]+)\s*[:：.\-—\s]*(.*)$/.exec(t);
        if (m) return { num: Number(m[1]), unit: '', title: m[2].trim() };
        m = /^제\s*([0-9]+)\s*([화장])\s*[:：.\-—\s]*(.*)$/.exec(t);
        if (m) return { num: Number(m[1]), unit: m[2] === '화' ? '话' : '章', title: m[3].trim() };
        return null;
    }

    /** 全书按「话」还是按「章」：数章节标题里哪个多 */
    function detectChapterUnit(lines) {
        let hua = 0;
        let zhang = 0;
        for (const l of lines || []) {
            const p = parseChapterTitle(l);
            if (p && p.unit === '话') hua++;
            else if (p && p.unit === '章') zhang++;
        }
        return hua > zhang ? '话' : '章';
    }

    /**
     * 楼层标题行，默认「#第X章：标题」。
     * AI 标题：X 是层号；原文标题：X 和标题取本层第一个章节标题（翻译时标题用 AI 给的译名）。
     */
    /** 正文里章节标题用的格式 */
    function bodyTitleFormatOf(s) {
        const own = String(s.bodyTitleFormat || '').trim();
        if (own) return own;
        const fl = s.titleFormat || '#第{n}{unit}：{title}';
        return fl.includes('{unit}') ? fl : '#第{n}{unit}：{title}';
    }

    function formatHeading(layer, aiTitle, settings, bookUnit) {
        const s = { ...DEFAULT_SETTINGS, ...settings };
        const fmt = s.titleFormat || '#第{n}{unit}：{title}';
        let n = layer.index + 1;
        let title = String(aiTitle || '').trim();
        let unit = s.chapterUnit === '章' || s.chapterUnit === '话' ? s.chapterUnit : bookUnit || '章';
        if (s.titleMode === 'original' && layer.chapters && layer.chapters.length) {
            const first = layer.chapters[0];
            const p = parseChapterTitle(first);
            if (!p) return fmt.replace(/^(#*).*$/s, `$1${layer.translate && title ? title : first}`);
            n = p.num;
            if (s.chapterUnit === 'auto' && p.unit) unit = p.unit;
            if (!layer.translate || !title) title = p.title;
        }
        // AI 有时把「第X章」也写进标题，去掉免得重复
        title = title.replace(new RegExp(`^第\\s*[${CN_NUM}]+\\s*[章话話回节節]\\s*[：:、.．\\-—\\s]*`), '').trim();
        let out = fmt.replace(/\{n\}/g, String(n)).replace(/\{unit\}/g, unit).replace(/\{title\}/g, title);
        if (!title) out = out.replace(/[：:]\s*$/, '');
        return out;
    }

    /** 高亮标记换成 HTML（每行单独闭合，免得跨段的标签被酒馆拆坏） */
    function marksToHtml(text, mode) {
        const [open, close] = mode === 'color' ? ['<span style="color:#e67e22">', '</span>'] : ['<mark>', '</mark>'];
        let on = false;
        return String(text || '')
            .split('\n')
            .map((line) => {
                let out = on ? open : '';
                for (const ch of line) {
                    if (ch === MARK_OPEN) {
                        if (!on) out += open;
                        on = true;
                    } else if (ch === MARK_CLOSE) {
                        if (on) out += close;
                        on = false;
                    } else out += ch;
                }
                if (on) out += close;
                return out.replace(new RegExp(escapeRegExp(open) + escapeRegExp(close), 'g'), '');
            })
            .join('\n');
    }

    // 正文里常见的排版标签，不算「别的标签」
    // 也包括 HTML 的块标签：AI 在正文中间写的 <details> 折叠块（心理特写之类）、<div>、<blockquote> 是正文排版，留在原位置，不当成别的标签挪走
    const INLINE_TAGS = new Set(['b', 'i', 'u', 's', 'em', 'strong', 'span', 'font', 'ruby', 'rt', 'rp', 'sup', 'sub', 'small', 'big', 'center', 'p', 'br', 'mark', 'q', 'details', 'summary', 'div', 'blockquote', 'section', 'article', 'aside', 'figure', 'figcaption', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'img', 'hr', 'del', 'ins', 'kbd', 'abbr', 'cite']);
    // 插件自己的协议标签：夹在正文里的直接丢掉（表格由程序按 <表格> 生成 tableEdit，留着会重复插入）
    const PROTOCOL_TAGS = new Set(['bt', '色情', '摘要', '补丁', '改写判定', '称呼', '世界书', '表格', '新术语', '主角', '大总结', '改写正文', '正文', 'tableedit', '上一层结尾', '原文']);

    /**
     * AI 有时把别的标签（状态栏、Calculated_data 之类）写进 <正文> 里。
     * 独占行的 <X>…</X> 整块拿出来：协议标签丢掉，其余放到正文后面（extras）。
     */
    /** 「其他标签」编辑框的文本拆回一个个 <X>…</X> 块；标签外面有字就报错，免得悄悄丢掉 */
    function parseTagBlocks(text) {
        const src = String(text || '').replace(/\r\n?/g, '\n');
        const re = /<([^<>\/\s][^<>\/]{0,40}?)>[\s\S]*?<\/\1>/g;
        const blocks = [];
        let last = 0;
        let m;
        const stray = (a, b) => {
            const t = src.slice(a, b).trim();
            if (t) throw new Error(`「其他标签」里有写在标签外面的字：${t.slice(0, 30)}${t.length > 30 ? '…' : ''}（每段要用 <标签名>…</标签名> 包起来）`);
        };
        while ((m = re.exec(src))) {
            stray(last, m.index);
            blocks.push(m[0].trim());
            last = re.lastIndex;
        }
        stray(last, src.length);
        return blocks;
    }

    function splitBodyBlocks(text, bodyTag, keepTags) {
        const extras = [];
        const kept = [];
        // keepTags：留在正文原位置的标签（比如分散在每个场景开头的 TimeFormat）。只有夹在正文中间的留下（并成一行，免得被拆成几段），
        // 在正文最前面、前面还没有正文的那块照旧拿出来，放到「正文前面的标签」那里
        const keep = new Set((keepTags || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean));
        const src = String(text || '');
        const re = /^[ \t\uE000\uE001]*<([^<>\/\s][^<>\/]{0,40}?)>([\s\S]*?)<\/\1>[ \t\uE000\uE001]*$/gm;
        const body = src.replace(re, (m, tag, inner, at) => {
            const name = String(tag).trim().toLowerCase();
            if (INLINE_TAGS.has(name)) return m;
            // AI 把正文本身包在 <正文>…</正文> 里（比如 <改写正文> 里又套了一层）：去掉标签、留下里面的正文，不能连正文一起删
            if (name === String(bodyTag || '').toLowerCase()) return String(inner).replace(/^\n+|\n+$/g, '');
            if (keep.has(name) && !PROTOCOL_TAGS.has(name)) {
                const before = src.slice(0, at).replace(new RegExp(re.source, 'gm'), '').replace(new RegExp(`</?${String(bodyTag || '正文').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}>`, 'g'), '').replace(/[\s\uE000\uE001]/g, '');
                if (before) {
                    // 高亮标记去掉再并成一行；这块里有标过的，整行标上
                    const one = String(inner).replace(/[\uE000\uE001]/g, '').split('\n').map((l) => l.trim()).filter(Boolean).join(' ');
                    const block = `<${tag}>${one}</${tag}>`;
                    kept.push(block);
                    return /[\uE000\uE001]/.test(m) ? `\uE000${block}\uE001` : block;
                }
            }
            if (!PROTOCOL_TAGS.has(name)) extras.push(m.trim());
            return '';
        });
        return { body: body.replace(/\n{3,}/g, '\n\n'), extras, kept };
    }

    /** 设置里「留在正文原位置的标签」 */
    function inlineTagList(s) {
        return splitTagList(s && s.bodyInlineTags !== undefined ? s.bodyInlineTags : DEFAULT_SETTINGS.bodyInlineTags);
    }

    // 只有符号的分隔线（---、***、=====）
    const SEPARATOR_RE = /^(?:[-=*_~—－＝]\s*){3,}$/;

    /**
     * 分隔线在 Markdown 里紧跟在文字下面会把上一行变成大标题（---、=== 是标题下划线），
     * 前面空一行就成了普通分隔线；紧挨着章节标题或在开头结尾的分隔线没用，去掉。
     */
    function fixSeparators(lines, titleTag) {
        const isSep = (l) => SEPARATOR_RE.test(stripMarks(l).trim());
        const out = [];
        for (let k = 0; k < lines.length; k++) {
            if (!isSep(lines[k])) {
                out.push(lines[k]);
                continue;
            }
            let n = k + 1;
            while (n < lines.length && isSep(lines[n])) n++;
            const next = n < lines.length ? stripMarks(lines[n]).trim() : '';
            if (!out.length || !next || next.startsWith(`<${titleTag || 'bt'}>`)) continue;
            if (out[out.length - 1] !== '') out.push('');
            out.push(lines[k]);
        }
        return out;
    }

    /**
     * 正文里独占一行的章节标题（第X章/第X话 标题）改成和楼层标题一样的 <bt>#第X章：标题</bt>。
     * opts.dropFirst：楼层标题就是取的本层第一个章节标题时，正文开头那行重复了，去掉。
     * 行里可以带高亮标记，判断时忽略。
     */
    function formatBodyHeadings(paras, settings, bookUnit, opts = {}) {
        const s = { ...DEFAULT_SETTINGS, ...settings };
        const fmt = bodyTitleFormatOf(s);
        const re = new RegExp(`^第\\s*[${CN_NUM}]+\\s*[章话話回节節]`);
        // 去掉 Markdown 记号（AI 有时把标题写成 **第二话 xxx** 或 ## 第二话），再去掉转码留在章号前面的符号（「,./第64话」）
        const plain = (line) =>
            stripMarks(line)
                .trim()
                .replace(/^(?:#+\s*|[*_]{1,3})|[*_]{1,3}$/g, '')
                .trim()
                .replace(/^[\s,，.。、/\\|>»·•~\-—_=+]+(?=第)/, '');
        // 「64-标题」「76——标题」「64」这种只有数字的标题行
        const numbered = (t) => {
            const m = t && t.length <= 45 ? /^([0-9０-９]{1,5})(?:\s*[\-－—–]+\s*(\S.*))?$/.exec(t) : null;
            return m ? { num: cnToInt(m[1]), title: (m[2] || '').trim() } : null;
        };
        // 分层时认成章节标题的行（按用户的章节规则）：这些行即使只是「36-标题」也当标题排
        const known = new Set((opts.chapters || []).map((x) => String(x).trim()));
        const out = [];
        let first = true;
        for (let k = 0; k < paras.length; k++) {
            const line = paras[k];
            const t = plain(line);
            // 「第3话说的是……」这种句子不算：章号后面要有空格/冒号，或者整行很短又没有句读
            const m = t && t.length <= 40 ? re.exec(t) : null;
            const rest = m ? t.slice(m[0].length) : '';
            const ok = m && (!rest || /^[\s：:、.．\-—]/.test(rest) || (t.length <= 20 && !/[。，！？…“”「」,!?]/.test(rest)));
            let p = ok ? parseChapterTitle(t) : null;
            if (p && !p.title && k + 1 < paras.length) {
                // 有的书章号和章名分两行：「第64话」下面一行才是「64-用一根橡皮筋就能原谅的恋情」，合成一个标题
                const nx = numbered(plain(paras[k + 1]));
                if (nx && nx.num === p.num) {
                    p = { ...p, title: nx.title };
                    k++;
                }
            } else if (!p && known.has(stripMarks(line).trim())) {
                const nx = numbered(t);
                if (nx && nx.title) p = { num: nx.num, unit: '', title: nx.title };
            }
            const wasFirst = first;
            if (t && !SEPARATOR_RE.test(t)) first = false;
            if (!p) {
                out.push(line);
                continue;
            }
            if (wasFirst && opts.dropFirst) continue;
            const unit = s.chapterUnit === '章' || s.chapterUnit === '话' ? s.chapterUnit : p.unit || bookUnit || '章';
            let h = fmt.replace(/\{n\}/g, String(p.num)).replace(/\{unit\}/g, unit).replace(/\{title\}/g, p.title);
            if (!p.title) h = h.replace(/[：:]\s*$/, '');
            out.push(`<${s.titleTag}>\n${h}\n</${s.titleTag}>`);
        }
        return out;
    }

    /** 判断正文是不是外文：有一定量假名，或汉字只占字母类字符的一小半 */
    function detectForeign(text) {
        const s = String(text || '').slice(0, 200000);
        const han = (s.match(/[\u4e00-\u9fff]/g) || []).length;
        const kana = (s.match(/[\u3040-\u30ff]/g) || []).length;
        const other = (s.match(/[A-Za-z\u0400-\u04ff\uac00-\ud7af\u00c0-\u024f]/g) || []).length;
        const letters = han + kana + other;
        if (letters < 50) return false;
        if (kana / letters > 0.05) return true;
        return han / letters < 0.5;
    }

    // EPUB 插图在正文里的占位行，导入酒馆时换成插图
    const IMAGE_MARKER_RE = /〔插图(\d+)〕/g;

    /** 整层重写（翻译 / 剧情改写）后，AI 漏掉的插图占位行按原来的相对位置补回去 */
    function ensureImageMarkers(srcParas, outParas) {
        const want = [];
        srcParas.forEach((p, i) => {
            for (const m of String(p.text).matchAll(IMAGE_MARKER_RE)) want.push({ marker: m[0], ratio: srcParas.length > 1 ? i / (srcParas.length - 1) : 0 });
        });
        if (!want.length) return outParas;
        const out = outParas.slice();
        const have = new Set(out.join('\n').match(IMAGE_MARKER_RE) || []);
        for (const w of want) {
            if (have.has(w.marker)) continue;
            out.splice(Math.min(out.length, Math.round(w.ratio * out.length)), 0, w.marker);
        }
        return out;
    }

    function estimateTokens(text) {
        if (!text) return 0;
        const s = String(text);
        const cjk = (s.match(/[　-鿿가-힯＀-￯]/g) || []).length;
        return Math.ceil(cjk * 1.1 + (s.length - cjk) / 4);
    }

    function uniq(arr) {
        return [...new Set(arr.filter((x) => x !== undefined && x !== null && String(x).trim() !== '').map((x) => String(x).trim()))];
    }

    function safeRegex(src, flags) {
        try {
            return new RegExp(src, flags);
        } catch (e) {
            return null;
        }
    }

    // ============================================
    // 清洗与分层
    // ============================================

    function normalizeText(text) {
        return String(text || '')
            .replace(/\r\n?/g, '\n')
            .replace(/^﻿/, '')
            .split('\n')
            .map((l) => l.replace(/^[\s　]+|[\s　]+$/g, ''))
            // EPUB 转出来的章节标题前面常带一个「null」（目录取不到值），去掉
            .map((l) => l.replace(/^null[\s　]+(?=\S)/, ''))
            .join('\n');
    }

    /** 这些开头的行是对话，正文里同一句台词重复很正常，不当垃圾段 */
    const REPEAT_EXEMPT = /^[「『“"‘]/;

    const SENTENCE_END = /[。！？!?…」』”"）)~～—]$/;

    /**
     * 去掉广告行。命中的行删掉；adRemovePrevLine 时，紧挨着的上一行如果很短又没有句末标点，
     * 多半是广告标题（例如「XXX狂XX」+「请收藏：」），一起删。章节标题（protectRegex）不删。
     */
    function cleanText(text, patterns, removePrev, protectRegex, opts = {}) {
        const regs = (patterns || []).map((p) => safeRegex(p)).filter(Boolean);
        const inline = (opts.inlinePatterns || []).map((p) => safeRegex(p, 'g')).filter(Boolean);
        const protect = protectRegex ? safeRegex(protectRegex) : null;
        let lines = normalizeText(text).split('\n');
        let removed = 0;
        let inlineRemoved = 0;
        // 清掉了什么都记下来，方便用户核对有没有删错（每类最多记 LOG_MAX 条）
        const LOG_MAX = 3000;
        const log = { ads: [], inline: [], repeated: [] };
        const push = (list, item) => list.length < LOG_MAX && list.push(item);
        // 用户点了「保留」的段落：不当广告、不当垃圾段
        const keepKey = (l) => String(l || '').replace(/[\s\u3000]/g, '');
        const keep = new Set((opts.keepLines || []).map(keepKey).filter(Boolean));
        const isKept = (l) => keep.size > 0 && keep.has(keepKey(l));
        let chap = '';
        const track = (l) => {
            if (protect && l && isChapterTitle(l, protect)) chap = l;
        };
        if (inline.length) {
            lines = lines.map((line) => {
                track(line);
                let l = line;
                for (const r of inline) {
                    r.lastIndex = 0;
                    l = l.replace(r, (m) => (inlineRemoved++, push(log.inline, { chapter: chap, text: m, line }), ''));
                }
                return l === line ? line : l.trim();
            });
        }

        // 盗版源常把整章换成同一段垃圾文字反复出现，按全书重复次数删掉
        let repeated = 0;
        const limit = Number(opts.repeatLimit) || 0;
        if (limit > 0) {
            const minChars = Math.max(4, Number(opts.repeatMinChars) || 12);
            const key = keepKey;
            // 对话（「」“”开头）、分隔线这类没有文字的行在正文里本来就会重复，不算垃圾段
            const candidate = (l) => {
                const k = key(l);
                return k.length >= minChars && !(protect && protect.test(l)) && !isKept(l) && !REPEAT_EXEMPT.test(k) && /[\p{L}\p{N}]/u.test(k);
            };
            const count = new Map();
            for (const l of lines) {
                if (candidate(l)) count.set(key(l), (count.get(key(l)) || 0) + 1);
            }
            // 按章统计：一章里大半都是垃圾段时，剩下的零星几行也一并删掉
            const isJunk = (l) => candidate(l) && (count.get(key(l)) || 0) >= limit;
            const kept = [];
            let chapter = [];
            let title = '';
            const seen = new Map();
            const flush = () => {
                const total = chapter.reduce((n, l) => n + l.length, 0);
                const junk = chapter.reduce((n, l) => n + (isJunk(l) ? l.length : 0), 0);
                const dropAll = total > 0 && junk / total >= 0.6;
                for (const l of chapter) {
                    if (l && !isKept(l) && (dropAll || isJunk(l))) {
                        repeated++;
                        // 同一段只记一次，记下出现的次数和第一次所在的章
                        const k = key(l);
                        const hit = seen.get(k);
                        if (hit) hit.count++;
                        else if (log.repeated.length < LOG_MAX) {
                            const item = { chapter: title, text: l, count: 1, reason: isJunk(l) ? 'repeat' : 'chapter' };
                            seen.set(k, item);
                            log.repeated.push(item);
                        }
                    } else kept.push(l);
                }
                chapter = [];
            };
            for (const l of lines) {
                if (protect && isChapterTitle(l, protect)) {
                    flush();
                    title = l;
                    kept.push(l);
                } else chapter.push(l);
            }
            flush();
            lines = kept;
        }

        const out = [];
        chap = '';
        for (const line of lines) {
            track(line);
            if (line && !isKept(line) && regs.some((r) => r.test(line))) {
                removed++;
                let prev = '';
                if (removePrev) {
                    // 回退到上一条非空行
                    let k = out.length - 1;
                    while (k >= 0 && !out[k]) k--;
                    if (k >= 0 && out[k].length <= 40 && !isKept(out[k]) && !SENTENCE_END.test(out[k]) && !regs.some((r) => r.test(out[k])) && !(protect && protect.test(out[k]))) {
                        prev = out[k];
                        out.splice(k, 1);
                        removed++;
                    }
                }
                push(log.ads, { chapter: chap, text: line, prev });
                continue;
            }
            out.push(line);
        }

        // 只剩标题、没有正文的章节：删掉标题并记下来，提醒用户换源
        const emptyChapters = [];
        let result = out;
        if (protect) {
            const nonEmpty = out.filter((l) => l.length > 0);
            const drop = new Set();
            for (let i = 0; i < nonEmpty.length; i++) {
                // 卷名后面紧跟章节标题是正常的
                if (!isChapterTitle(nonEmpty[i], protect) || /^第[^\n]{1,12}[卷部篇]/.test(nonEmpty[i])) continue;
                let body = 0;
                for (let j = i + 1; j < nonEmpty.length && !isChapterTitle(nonEmpty[j], protect); j++) body += nonEmpty[j].length;
                if (body < (Number(opts.emptyChapterChars) || 5)) {
                    emptyChapters.push(nonEmpty[i]);
                    drop.add(i);
                }
            }
            if (drop.size) {
                let n = -1;
                result = out.filter((l) => (l.length > 0 ? !drop.has(++n) : true));
            }
        }
        return { text: result.join('\n'), removed, repeated, inlineRemoved, emptyChapters, log };
    }

    function splitParagraphs(text) {
        return normalizeText(text)
            .split('\n')
            .filter((l) => l.length > 0);
    }

    // 「1、xxx」「2. xxx」这种数字开头的，带句末标点的多半是正文里的列表，不当章节标题
    const NUMBERED_LINE = /^[0-9０-９]{1,5}[.．、 \-－—]/;
    const SENTENCE_TAIL = /[。！？!?；;…]["”’」』]?$/;

    function isChapterTitle(line, regex) {
        if (!regex || !line || line.length > 45) return false;
        if (NUMBERED_LINE.test(line) && SENTENCE_TAIL.test(line)) return false;
        return regex.test(line);
    }

    /**
     * 按字数切层。alignToChapter 时到字数后继续读到下一个章节标题再切，
     * 但不超过 1.5 倍字数，免得一章特别长的书切不开。
     */
    function splitLayers(paragraphs, opts = {}) {
        const target = Math.max(500, Number(opts.layerChars) || DEFAULT_SETTINGS.layerChars);
        const regex = opts.chapterRegex ? safeRegex(opts.chapterRegex) : null;
        const align = opts.alignToChapter !== false && !!regex;
        const layers = [];
        let cur = [];
        let chars = 0;
        // wholeChapters（对照原文校对时）：只在章节标题处切，一章不拆；到字数附近时看下一章有多长，
        // 加上它会超出太多就提前切，所以每层字数上下浮动
        const whole = !!opts.wholeChapters && !!regex;
        const chapLen = [];
        if (whole) {
            let start = -1;
            paragraphs.forEach((text, i) => {
                if (isChapterTitle(text, regex)) start = i;
                if (start >= 0) chapLen[start] = (chapLen[start] || 0) + text.length;
            });
        }
        const push = () => {
            if (!cur.length) return;
            const chapters = cur.filter((p) => isChapterTitle(p.text, regex)).map((p) => p.text);
            layers.push({ index: layers.length, paras: cur, chars, chapters });
            cur = [];
            chars = 0;
        };
        paragraphs.forEach((text, i) => {
            const para = { id: i + 1, text };
            const title = isChapterTitle(text, regex);
            if (whole) {
                if (title && (chars >= target || (chars >= target * 0.6 && chars + (chapLen[i] || 0) > target * 1.25))) push();
                // 到 3 倍字数还没遇到章节标题：多半是章节标题没认出来，不能让一层几十万字，按段切开
                else if (!title && chars >= target * 3) push();
            } else if (chars >= target) {
                if (!align || title || chars >= target * 1.5) push();
            }
            cur.push(para);
            chars += text.length;
        });
        push();
        // 结尾剩下太短的一截并进上一层，免得最后一层只有几百字
        if (layers.length > 1 && layers[layers.length - 1].chars < target * 0.3 && (!whole || layers[layers.length - 2].chars + layers[layers.length - 1].chars <= target * 1.5)) {
            const tail = layers.pop();
            const last = layers[layers.length - 1];
            last.paras = last.paras.concat(tail.paras);
            last.chars += tail.chars;
            last.chapters = last.chapters.concat(tail.chapters);
        }
        return layers;
    }

    // ============================================
    // 提示词
    // ============================================


    const PATCH_RULES = `## 补丁规则
- 锚点必须从该段原文中**原样复制**一小段（5 到 15 个字），并且在该段里只出现一次
- 单条补丁的补充内容不超过 {MAX_PATCH} 字
- 只写需要改动的地方，没有列出的段落一律保持原文
- 不要输出整段原文，不要重复原文
- 原文里单独一行的 〔插图N〕 是插图位置，不要改动或删除`;

    function buildWorldbookSection(settings) {
        const cats = normalizeCategories(settings.worldbookCategories).filter((c) => c.enabled);
        if (!cats.length) return '';
        const guide = cats.map((c) => `- ${c.name}（条目名如「${c.entryExample}」，关键词如 ${JSON.stringify(c.keywordsExample)}）：${c.contentGuide}`).join('\n');
        const custom = (settings.worldbookPrompt || '').trim();
        return `## 世界书任务
从本层正文提取或更新世界书条目，只允许这些分类：${cats.map((c) => c.name).join('、')}
${guide}
- 条目名用原文里的正式名称；关键词是原文里实际出现的名称、别称
- 已有条目要改名（比如知道了真名）：条目名写新名字，关键词里写上旧条目名，内容照下一条写完整版，程序会把旧条目改成新名字；不改名就照抄旧条目名
- 已有条目（见下方「相关世界书条目」）如有新信息，输出**更新后的完整一整条**：旧内容全部保留（可以改写整合），再加上新信息，"写法" 写 "完整"，程序会用它整条替换旧内容；没有新信息就不要输出
- 每条都要写 "写法"："完整"（这条从头到尾写全了，新条目也写这个）或 "新信息"（只写了本层新得到的信息，程序会另外和旧内容合并）。拿不准就写 "新信息"，旧内容不会丢
- 只写原文明确写出的信息，不要编造
${cats.some((c) => c.name === '角色') ? PERSONA_GUIDE + '\n' : ''}${custom ? custom + '\n' : ''}格式：{"角色": {"条目名": {"关键词": ["名称", "别称"], "定位": "女主", "写法": "完整", "内容": "markdown 文本"}}, "地点": {"条目名": {"关键词": [], "写法": "完整", "内容": "markdown 文本"}}}`;
    }

    /**
     * 记忆插件的「消息模板」是写给聊天里的 AI 的：里面的填写规则要照做，
     * 但 insertRow 这套写法和行号在这里用不上（这里按主键输出，程序换算行号），去掉免得 AI 混着写。
     */
    function condenseMessageTemplate(tpl) {
        let t = String(tpl || '');
        if (!t.trim()) return '';
        t = t.replace(/\{\{tableData\}\}/g, '（表格数据见下面的「当前表格」）');
        t = t.replace(/^[ \t]*<OperateRule>[\s\S]*?<\/OperateRule>[ \t]*$/gim, '');
        // <tableEdit> 示例里只留 // 开头的注释（大多是规则），函数调用示例去掉
        // 只认单独成行的标签，正文里顺嘴提到的「<tableEdit>标签内……」不算
        t = t.replace(/^[ \t]*<tableEdit>[ \t]*$([\s\S]*?)^[ \t]*<\/tableEdit>[ \t]*$/gim, (m, inner) =>
            inner
                .split('\n')
                .filter((l) => /^\s*\/\//.test(l))
                .map((l) => l.replace(/^\s*\/\/\s*/, '- '))
                .join('\n'),
        );
        t = t
            .split('\n')
            .filter((l) => !/^\s*(insertRow|updateRow|deleteRow)\s*\(/.test(l) && !/^\s*例如[：:]\s*(insertRow|updateRow|deleteRow)/.test(l))
            .join('\n');
        t = t.replace(/<\/?tableThink>|<!--|-->/gi, '');
        return t.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
    }

    function buildTableSection(settings, state, layerText) {
        if (!settings.tablesEnabled || !state.tables) return '';
        const t = state.tables;
        const roles = { ...DEFAULT_TABLE_ROLES, ...(settings.tableRoles || {}) };
        const defs = t.template.tables
            .map((tb) => {
                const notes = [tb.note, tb.insertNode && `插入：${tb.insertNode}`, tb.updateNode && `更新：${tb.updateNode}`]
                    .filter(Boolean)
                    .join('；')
                    .replace(/\s+/g, ' ')
                    .slice(0, 600);
                let kind = '主键为第一列，同主键的行会被更新';
                const idCol = multiRowIdCol(tb, roles);
                if (roles.singleRow.includes(tb.name)) kind = '只保留一行，输出当前最新状态即可';
                else if (roles.appendOnly.includes(tb.name)) kind = '只能插入，不能更新或删除';
                else if (idCol > 0) kind = `同一个「${tb.columns[0]}」可以有多行，靠「${tb.columns[idCol]}」区分：两样都相同的行会被更新，否则新增一行；更新、删除某一行时数据里要写上「${tb.columns[idCol]}」`;
                if (tb.name === roles.summaryTable) kind = '由程序在需要时单独要求填写，平时不要输出';
                return `- [${tb.index}:${tb.name}]（列：${tb.columns.join('、')}）：${kind}。${notes}`;
            })
            .join('\n');
        const custom = (settings.tablePrompt || '').trim();
        const mt = settings.useMessageTemplate !== false ? condenseMessageTemplate(settings.tableMessageTemplate) : '';
        const mtBlock = mt
            ? `\n### 记忆插件「消息模板」里的规则\n其中的填写要求照做；但修改方式以本节最后的 JSON 格式为准，不要输出 insertRow / updateRow / deleteRow 或 <tableEdit>。提到的 tableIndex 就是表名前的编号。\n<消息模板>\n${mt}\n</消息模板>\n`
            : '';
        return `## 记忆表格任务
根据本层正文更新下列表格。这是导入原著，不是聊天：
- 只填原文明确写出的信息；原文没写的列留空字符串，不要编造，不要随机生成数值
- 更新已有的行时，留空的列会保持原来的内容；确实要清掉某一格就写「无」
- 「${roles.eventTable}」本层插入 ${roles.eventsPerLayer} 行，按时间顺序概括本层的重要事件，每行 30 到 50 字，必须有主语
- 单元格里不要用逗号和双引号，语义分隔用 /
${custom ? custom + '\n' : ''}${mtBlock}表格定义：
${defs}

当前表格中与本层相关的行：
${tablesForPrompt(state, layerText, settings)}

格式：{"表名": [{"操作": "更新或插入", "主键": "第一列的值", "数据": {"列名": "值"}}, {"操作": "插入", "数据": {"列名": "值"}}, {"操作": "删除", "主键": "第一列的值"}]}`;
    }

    /** <改写判定> 里的事实列表：数组或换行分隔的字符串都收 */
    function factList(v) {
        const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\n+/) : [];
        return arr.map((x) => String(x ?? '').replace(/^[-•\s]+/, '').trim()).filter(Boolean);
    }

    /** 把一层的事实增删合进账本。removed：用户删掉的原句，AI 再报也不收 */
    function mergeFacts(facts, { add = [], drop = [], layer = -1, removed = null, manual = false } = {}) {
        const norm = (t) => String(t).replace(/\s+/g, '');
        const dropSet = new Set(drop.map(norm));
        const out = (facts || []).filter((f) => !dropSet.has(norm(f.text)));
        for (const text of add) {
            if (removed && removed.has(text)) continue;
            // 已经有了就留着原来的（记下它的层号不变）
            if (out.some((f) => norm(f.text) === norm(text))) continue;
            out.push({ text, layer, manual });
        }
        return out;
    }

    function buildDivergenceSection(settings, state, translate = false) {
        if (!settings.divergenceEnabled) return '';
        // 没填主角、也还没认出来时，用剧情地图预扫描投票出来的
        const hero = protagonistOf(settings, state) || String(settings.protagonistGuess || '').trim();
        const div = state.divergence || {};
        const how = translate
            ? `- 触发时：在 <改写判定> 里写 "触发": true、命中的规则和改写说明，<${settings.bodyTag || '正文'}> 里直接输出按改写方向改好的译文
- 未触发时：<改写判定> 写 "触发": false，照常完整翻译`
            : `- 触发时：在 <改写判定> 里写 "触发": true、命中的规则和改写说明，并且**不输出 <补丁>，改为输出 <改写正文>…</改写正文>（标签里写本层从第一段到最后一段的全部正文，不能写占位文字、不能省略，也不能用补丁行或「同原文」代替）**；<改写正文> 里和原文不同的部分（新写的、改动的）用 ⟪ 和 ⟫ 包起来，照抄原文的不包
- 触发了但改动只在少数几段、其余照原文就行时，可以不输出 <改写正文>，继续用 <补丁> 改那几段（<改写判定> 照样写触发），省篇幅；要大面积改才输出整层 <改写正文>
- 未触发时：<改写判定> 写 "触发": false，照常输出 <补丁>`;
        const base = `## 剧情改写规则（强规则）
当本层原文出现下列情节时，触发剧情改写：
${settings.divergenceRules || DEFAULT_DIVERGENCE_RULES}
${TOXIC_JUDGE_NOTES}${hero ? `\n- 本书主角是「${hero}」` : ''}
改写方向：${settings.divergenceDirection || DEFAULT_DIVERGENCE_DIRECTION}
${how}
- 改写只改情节；文风、格式、字数这些照用户的改写要求和输出要求写，不因为改写而放松`;
        const factLine = `- 触发或处于改写状态时，在 <改写判定> 里写 "事实": [本层改写后新成立、和原文不一样、后面剧情要一直遵守的事实，一条一句，写清人物和结果，比如 "林晚没有被送走，仍留在宗门"]；之前的事实不再成立时，把原句写进 "作废": [...]；没有就写空数组`;
        // 账本全部带上，不截断；AI 没报事实（旧任务、自定义输出格式）时退回用每层的改动说明
        const facts = (div.facts || []).length ? div.facts : (div.notes || []).map((n) => ({ text: `第 ${n.layer + 1} 层的改动：${n.note}` }));
        const ledger = facts.length
            ? `\n\n## 和原文不同的既成事实（长期有效，接回原文后也要遵守）\n${facts.map((f) => `- ${f.text}`).join('\n')}\n- 这些是之前改写后已经成立的事实，和原文不一样。本层原文如果和其中任何一条冲突（写到已经被改掉的事件、人物去向、关系），也算触发剧情改写，"规则" 写「与既成事实冲突」，只改冲突的部分，让剧情和这些事实一致`
            : '';
        if (!div.active) return `${base}\n${factLine}${ledger}`;
        const notes = (div.notes || []).slice(-8).map((n) => `- 第 ${n.layer + 1} 层：${n.note}`).join('\n');
        return `${base}
${factLine}${ledger}

## 当前处于剧情改写状态（从第 ${div.startLayer + 1} 层开始）
之前的改动记录：
${notes || '- （无）'}
- 本层必须和上面的改动保持一致：原文中与改动冲突的内容要一起改
${translate ? '- 本层译文同样要按上面的改动改写' : '- 本层要大面积改时输出整层 <改写正文>（从第一段写到最后一段，不输出 <补丁>）；只有少数几段和改动冲突、其余照原文就行时，用 <补丁> 改那几段就够了'}
- 如果本层原文已经和改动不冲突、可以直接接回原文，在 <改写判定> 里写 "回归原文": true（本层仍输出${translate ? '完整译文' : '改写正文'}）
- <改写判定> 的 "说明" 写本层又改了什么，供后续层参考`;
    }

    /** 主角原名：用户填的优先，没填就用 AI 在前面的层认出来的 */
    function protagonistOf(settings, state) {
        return String(settings.protagonistName || (state && state.protagonist) || '').trim();
    }

    function buildAliasSection(settings, state) {
        const name = protagonistOf(settings, state);
        if (!name) {
            return `## 主角
还不知道主角是谁。请根据本层判断主角（故事的主人公、叙述视角所跟随的人物），把主角的名字写进 <主角>：写正文里实际出现的名字（翻译时写中文译名），只写一个；本层还看不出主角名字就留空。
- 第一人称叙述里的「我」不算称呼，不要写进 <称呼>`;
        }
        const aliases = uniq([name, ...(state.aliases || []).filter((a) => !isGenericTitle(a, settings.protagonistAliases))]);
        return `## 主角
主角是「${name}」，已知称呼：${aliases.join('、')}
- 正文中出现其他指代主角的称呼（外号、昵称、尊称）时，写进 <称呼>
- 只写专指主角的称呼；像「主人」「师兄」「少爷」「大人」这种身份称谓也可能指别人的，不要写进 <称呼>`;
    }

    const TRANSLATE_RULES = `## 翻译要求
- **完整翻译**：不得省略、概括或跳过原文的任何内容，逐句翻译成简体中文
- **只输出译文**：<正文> 里直接写中文译文，不要复述原文，不要写段号（P1、[P1]）、「→」或原文对照，否则输出量翻倍
- **保持格式**：原文的分段、换行、对话格式全部保留，一个原文段落对应一个译文段落
- **自然流畅**：符合中文小说的表达习惯，不要生硬直译
- **章节标题也要翻译**成中文
- 人名、地名、招式等专有名词的译名全书统一：「相关世界书条目」里已有译名的必须沿用
- 原文中单独一行的 〔插图N〕 是插图位置，原样保留在对应位置
- 不要添加解释、注释或原文
- 按改写要求补充的话、因剧情改写而和原文意思不同的内容，用 ⟪ 和 ⟫ 包起来（只包新增或改动的部分，照原文翻的不包；程序会去掉这两个符号，只用来给用户标出改动）`;

    const FULL_OUTPUT_RULES = `## 整层输出要求
- **完整输出**：<正文> 里从本层第一段写到最后一段，按改写要求改好的地方直接写进去，没改的照原文写；不得省略、概括或跳过，不能用「同原文」「略」代替
- 不要写段号（P1、[P1]），不要写补丁格式，不要复述原文对照
- 原文的分段、换行、对话格式保留
- 原文中单独一行的 〔插图N〕 原样保留在对应位置
- 新增或改动的内容用 ⟪ 和 ⟫ 包起来（照原文的不包；程序会去掉这两个符号，只用来给用户标出改动）`;

    // ============================================
    // 术语表（翻译模式）
    // ============================================

    /** 统一成 [{source, target, note}]，去掉空的和重复原文（先出现的为准） */
    function normalizeGlossary(list) {
        const out = [];
        const seen = new Set();
        for (const it of Array.isArray(list) ? list : []) {
            if (!it) continue;
            const source = String(it.source || it['原文'] || '').trim();
            const target = String(it.target || it['译名'] || '').trim();
            if (!source || !target || seen.has(source)) continue;
            seen.add(source);
            out.push({ source, target, note: String(it.note || it['说明'] || '').trim() });
        }
        return out;
    }

    /** 已有的原文不覆盖，免得后面的层把前面定好的译名改掉 */
    function mergeGlossary(list, items) {
        const base = list || [];
        const known = new Set(base.map((it) => it.source));
        const added = normalizeGlossary(items).filter((it) => !known.has(it.source));
        return added.length ? base.concat(added) : base;
    }

    /** 「原文 → 译名（说明）」一行一条，和小说翻译模块同一格式 */
    function parseGlossaryLines(text) {
        const out = [];
        for (const line of String(text || '').split('\n')) {
            const t = line.trim();
            if (!t || t === '无') continue;
            const m = t.match(/^[-*·]?\s*(.+?)\s*(?:→|->|=>)\s*(.+?)\s*(?:（(.*)）|\((.*)\))?\s*$/);
            if (m) out.push({ source: m[1].trim(), target: m[2].trim(), note: (m[3] || m[4] || '').trim() });
        }
        return out;
    }

    /** 只带本层原文里出现过的术语，表长到上千条也不会撑爆提示词 */
    function selectGlossary(list, layerText, max) {
        const hits = (list || []).filter((it) => layerText.includes(it.source));
        return hits.slice(0, Math.max(1, Number(max) || 300));
    }

    /**
     * 酒馆里已开的世界书当作输出要求：books = [{name, entries}]，entries 是世界书文件里的 entries（对象或数组）。
     * 关掉的、没内容的条目不要；按条目的顺序值排。
     */
    /** 一本世界书里能当输出要求的条目（没关、有内容），按顺序排好；key 是条目的 uid */
    function outputRuleItems(entries) {
        const list = Array.isArray(entries) ? entries.map((e, i) => [String(i), e]) : Object.entries(entries || {});
        return list
            .filter(([, e]) => e && !e.disable && typeof e.content === 'string' && e.content.trim())
            .map(([k, e], i) => ({ e, i, key: String(e.uid ?? k), order: Number.isFinite(Number(e.order)) ? Number(e.order) : 100 }))
            .sort((a, b2) => a.order - b2.order || a.i - b2.i)
            .map(({ e, key }) => ({
                key,
                title: String(e.comment || '').trim() || (Array.isArray(e.key) ? e.key.join('、') : ''),
                content: e.content.trim(),
            }));
    }

    /** opts.skip：不发的条目，Set 里放「书名::uid」 */
    function buildOutputRules(books, opts = {}) {
        const skip = opts.skip instanceof Set ? opts.skip : new Set(opts.skip || []);
        const out = [];
        for (const b of Array.isArray(books) ? books : []) {
            if (!b) continue;
            const items = outputRuleItems(b.entries)
                .filter((it) => !skip.has(`${b.name}::${it.key}`))
                .map((it) => (it.title ? `【${it.title}】\n` : '') + it.content);
            if (items.length) out.push(`### 《${b.name}》\n${items.join('\n\n')}`);
        }
        return out.join('\n\n');
    }

    function buildGlossarySection(s, state, layerText) {
        const hits = selectGlossary(state.glossary, layerText, s.glossaryMax);
        const table = hits.length
            ? `## 专有名词对照表（必须严格遵守，不得改译${aiReplaceLines(s).length ? '；和「名称和称呼替换」冲突时以替换为准' : ''}）\n${hits.map((it) => `- ${it.source} → ${it.target}${it.note ? `（${it.note}）` : ''}`).join('\n')}\n\n`
            : '';
        return `${table}## 新术语
本层出现了上表没有的人名、地名、组织名、招式、特殊称谓时，定一个中文译名，写进 <新术语>，一行一条：原文 → 译名（可选说明）。没有就写「无」。`;
    }

    function titleInstruction(s, layer) {
        if (s.titleMode === 'original' && layer.translate && layer.chapters && layer.chapters.length) {
            return `<bt>本层第一个章节标题「${layer.chapters[0]}」的中文译名，只写标题文字，不要写章节号</bt>`;
        }
        return '<bt>本层标题，10 字以内，概括本层主要剧情</bt>';
    }

    /** 取最后 n 字左右，从一段的开头切，不把句子切半 */
    function tailText(text, n) {
        const t = String(text || '').trim();
        if (t.length <= n) return t;
        const cut = t.slice(-n);
        const nl = cut.indexOf('\n');
        return (nl >= 0 && nl < cut.length / 2 ? cut.slice(nl + 1) : cut).trim();
    }

    /** 「Plotline, <摘要>，Calculated data」→ ['Plotline','摘要','Calculated data']（标签名里可以有空格） */
    /** 层与层之间等多久（毫秒）：在设置的最少、最多秒数之间随机取 */
    function layerDelayMs(settings, rand = Math.random) {
        let lo = Math.max(0, Number(settings.layerDelayMin) || 0);
        let hi = Math.max(0, Number(settings.layerDelayMax) || 0);
        if (hi < lo) [lo, hi] = [hi, lo];
        if (!hi) return 0;
        return Math.round((lo + (hi - lo) * rand()) * 1000);
    }

    /**
     * 解析「只改这几处」的回复：
     * <修改>
     * [E3] 替换：新段落（下一行不是 [E..] 开头就接着算新段落）
     * [E5] 后面插入：新段落
     * [E2] 前面插入：新段落
     * [E8] 删除
     * </修改>
     * @returns {{ops: {n:number, op:string, lines:string[]}[], full: string|null, summary: string|null}}
     */
    /**
     * 按意见修改时 AI 给的 <表格>：默认合并进这一层原来的表格操作（同一张表的操作接在后面，
     * 同主键的插入/更新在计划时会合并成一条）；只能插入的表跳过和原来完全一样的行，免得 AI 照抄一遍变重复。
     * JSON 里写 "整份替换": true 时才整份换掉。
     */
    function mergeTableOps(oldOps, newOps, appendOnly = DEFAULT_TABLE_ROLES.appendOnly) {
        const add = { ...(newOps || {}) };
        const replace = add['整份替换'] === true || add.replace === true;
        delete add['整份替换'];
        delete add.replace;
        if (replace) return add;
        const out = {};
        const asList = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : []);
        for (const [k, v] of Object.entries(oldOps || {})) out[k] = asList(v).slice();
        const sig = (op) => JSON.stringify(op && (op.数据 || op.data || {}));
        for (const [k, v] of Object.entries(add)) {
            const list = (out[k] = out[k] || []);
            const isAppend = appendOnly.some((n) => n === k || n.includes(k) || k.includes(n));
            const seen = new Set(isAppend ? list.map(sig) : []);
            for (const op of asList(v)) {
                if (isAppend && seen.has(sig(op))) continue;
                list.push(op);
            }
        }
        return out;
    }

    function parseEditResponse(reply) {
        const text = dropThinking(String(reply || ''), /<(?:修改|整层重做)>/);
        const full = extractTag(text, '整层重做');
        const sum = extractTag(text, '摘要');
        const nf = extractTag(text, '新事实');
        const facts = nf.closed ? nf.content.split('\n').map((l) => l.replace(/^\s*(?:[-*•·]|\d+[.、)])\s*/, '').trim()).filter((l) => l && !/^(无|没有|none)$/i.test(l)) : [];
        const res = { ops: [], full: full.closed ? full.content.trim() || '需要整层重做' : null, summary: sum.closed && sum.content.trim() ? sum.content.trim() : null, facts };
        const block = extractTag(text, '修改');
        if (!block.closed) return res;
        let cur = null;
        for (const raw of block.content.split('\n')) {
            const line = stripChangeMarks(raw).replace(/\s+$/, '');
            const m = line.match(/^\s*\[?E(\d+)\]?\s*(替换|改成|后面插入|之后插入|前面插入|之前插入|删除|删掉)\s*[:：]?\s*(.*)$/);
            if (m) {
                const op = /替换|改成/.test(m[2]) ? 'replace' : /后|之后/.test(m[2]) ? 'after' : /前|之前/.test(m[2]) ? 'before' : 'delete';
                cur = { n: Number(m[1]), op, lines: m[3].trim() ? [m[3].trim()] : [] };
                res.ops.push(cur);
            } else if (cur && cur.op !== 'delete' && line.trim()) cur.lines.push(line.trim());
        }
        res.ops = res.ops.filter((o) => o.op === 'delete' || o.lines.length);
        return res;
    }

    /** 把修改用到段落上（段号从 1 开始；E0 后面插入 = 插在最前面）。返回新段落和用上/没用上的条数 */
    function applyEditOps(paras, ops) {
        const n = paras.length;
        const by = new Map();
        const bad = [];
        for (const o of ops) {
            if (o.n < (o.op === 'after' ? 0 : 1) || o.n > n) {
                bad.push(o);
                continue;
            }
            const k = by.get(o.n) || {};
            if (o.op === 'replace' || o.op === 'delete') {
                if (k.main) {
                    bad.push(o);
                    continue;
                }
                k.main = o;
            } else (k[o.op] = k[o.op] || []).push(...o.lines);
            by.set(o.n, k);
        }
        const out = [];
        if (by.has(0)) out.push(...(by.get(0).after || []));
        for (let i = 1; i <= n; i++) {
            const k = by.get(i) || {};
            if (k.before) out.push(...k.before);
            if (!k.main) out.push(paras[i - 1]);
            else if (k.main.op === 'replace') out.push(...k.main.lines);
            if (k.after) out.push(...k.after);
        }
        return { paras: out, applied: ops.length - bad.length, bad };
    }

    /**
     * 这些修改具体改了什么（给界面的「改动」页看）：每条 { op, n, before:[原来的段落], after:[改成的段落], near }。
     * 插入的 before 是空的，near 是它挨着的那一段；删除的 after 是空的。没用上的（bad）不算。
     */
    function describeEditOps(paras, ops, bad = []) {
        const skip = new Set(bad);
        return (ops || [])
            .filter((o) => !skip.has(o))
            .map((o) => {
                const cur = o.n >= 1 ? String(paras[o.n - 1] ?? '') : '';
                if (o.op === 'replace') return { op: 'replace', n: o.n, before: [cur], after: o.lines.slice() };
                if (o.op === 'delete') return { op: 'delete', n: o.n, before: [cur], after: [] };
                return { op: o.op, n: o.n, before: [], after: o.lines.slice(), near: cur };
            })
            .filter((c) => c.before.join('\n') !== c.after.join('\n'));
    }

    /**
     * 自定义标签：每行「标签名：要 AI 往里写什么」，下一行不是「标签名：」开头就接在上一条要求后面。
     * @returns {{tag:string, rule:string}[]}
     */
    function parseCustomTags(v) {
        const out = [];
        for (const raw of String(v || '').split('\n')) {
            const line = raw.trim();
            if (!line) continue;
            const m = line.match(/^<?\s*([A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff.-]{0,40})\s*>?\s*[:：]\s*(.*)$/);
            if (m) out.push({ tag: m[1], rule: m[2].trim() });
            else if (out.length) out[out.length - 1].rule += (out[out.length - 1].rule ? '\n' : '') + line;
        }
        const seen = new Set();
        return out.filter((x) => !seen.has(x.tag) && seen.add(x.tag));
    }

    function splitTagList(v) {
        return uniq(
            String(v || '')
                .split(/[,，、;；\n]+/)
                .map((x) => x.trim().replace(/^<\/?|>$/g, '').trim())
                .filter(Boolean),
        );
    }

    /** 前情提要：最近 recapLayers 层；剧情改写中把改写起点以来的层也带上（最多 10 层），新剧情接得上 */
    function recapOf(state, s) {
        const all = state.summaries || [];
        const n = Math.max(0, Number(s.recapLayers ?? 2));
        const div = state.divergence || {};
        const from = div.active && div.startLayer >= 0 ? all.findIndex((x) => x.layer >= div.startLayer) : -1;
        const start = Math.max(0, Math.min(all.length - n, from >= 0 ? Math.max(from, all.length - 10) : all.length));
        return all.slice(start).filter((x) => x.summary);
    }

    /** 用户在剧情地图里给这一层定的改写安排（指令、新大纲、插入、压缩、接回） */
    function buildUserPlanSection(up, translate = false) {
        const lines = [];
        if (up.instruction) lines.push(`- 改写指令：${up.instruction}`);
        if (up.outline) lines.push(`- 按这份新大纲写本层（大纲是用户定的，情节以它为准，细节和文风贴合原文）：\n${up.outline}`);
        if (up.condense) lines.push('- 这层是水章：把本层压缩到原来三成左右的篇幅，只保留推动剧情和后文要用到的信息');
        if (up.insert) lines.push(`- 在本层原有剧情之后，续写一段新剧情（写进本层正文的结尾，用 ⟪ ⟫ 包起来）：${up.insert}`);
        if (up.resume) lines.push('- 本层要接回原文：本层结束时剧情要和原文对齐，<改写判定> 里写 "回归原文": true');
        if (!lines.length) return '';
        const how = translate
            ? `- 这些要求在译文里直接做到；<改写判定> 写 "触发": true，"规则" 写「用户指令」`
            : `- 本层按触发剧情改写处理：<改写判定> 写 "触发": true，"规则" 写「用户指令」，不输出 <补丁>，改为输出 <改写正文>…</改写正文>（标签里写本层从第一段到最后一段的全部正文，不能写占位文字、不能省略，也不能用补丁行或「同原文」代替），和原文不同的部分用 ⟪ 和 ⟫ 包起来`;
        return `## 用户给这一层的改写安排（最优先，必须做到）\n${lines.join('\n')}\n${how}\n- 改的是情节；文风、格式、字数这些照用户的改写要求和输出要求写，不因为改写而放松\n- 改写后新成立、和原文不一样的事实写进 <改写判定> 的 "事实"`;
    }

    // 译者用来标「拿不准」的括号：全角（）和半角 ()，里面至少两个字
    const DOUBT_RE = /[（(][^（）()\n]{2,}?[）)]/g;
    function findDoubtsIn(paras) {
        const out = [];
        for (const p of paras || []) {
            const hits = String(p.text || '').match(DOUBT_RE);
            if (hits) for (const h of hits) out.push({ id: p.id, text: h });
        }
        return out;
    }

    const FIX_TYPES = ['误译', '漏译', '多译', '术语', '不通顺', '存疑句'];

    /** 对照原文校对的要求：补丁模式写进 <校对>，整层输出（翻译、整层改写）时直接在正文里改 */
    function buildCompareRules(s, layer, cmp, tr) {
        const lines = [
            `## 对照原文校对（本层正文是外文小说的中文译文，机翻后人工润色过）`,
            `后面附了这层对应的外文原文（${cmp.titles.length ? cmp.titles.join('、') : '对应章节'}）。处理这层时先逐句对照原文校对译文，找出：`,
            '- 误译：意思和原文不符（主语、人称弄错，谁对谁做了什么弄反，否定肯定弄反，语气、时态、因果错了）',
            '- 漏译：原文有、译文里漏掉的句子或关键信息',
            '- 多译：译文里有、原文没有的内容（译者明显有意加的说明除外）',
            '- 术语：人名、地名、招式、称呼前后译法不一致',
        ];
        if (s.compareFluency !== false) lines.push('- 不通顺：中文读不懂、意思含糊、明显翻译腔的句子，按原文意思改通顺（只改确实别扭的，意思对、只是风格不同的不要改）');
        if (s.compareDoubt !== false) lines.push('- 存疑句：译者把拿不准的句子用（）括了起来。每一处都对照原文核对：译对了就只去掉括号，译错了改对并去掉括号；括号里是正常注释（读音、译注、动作描写）的不用管');
        if (cmp.partial) lines.push('- 本层正文只是某一章的一部分，原文给的是整章：只核对本层正文里有的部分');
        if (tr || layer.fullZh) lines.push('- 整层输出正文时，直接在正文里改对');
        else {
            lines.push(
                '- 改法写在 <校对> 里，一行一条，格式和替换补丁一样：`P段号 | 要改的那一句 | =改好的这一句 // 问题类型：说明`',
                '  - 「要改的那一句」从本层正文那一段原样复制（一字不差，包括标点和括号），可以超过 15 字，要能在那一段里唯一找到',
                '  - 漏译：写成 `P段号 | 漏掉内容前面紧挨着的那句 | +补译的内容 // 漏译：说明`',
                `  - 问题类型只能是：${FIX_TYPES.join('、')}；同一句有几个问题合成一条`,
                '  - 校对的改动不算扩写字数；这层要整层输出 <改写正文> 时，直接在改写正文里改对，<校对> 写「无」',
                '- 其他要求（主角称呼替换、世界书、表格、扩写补丁、剧情改写）照常做，校对不影响它们',
            );
        }
        return lines.join('\n');
    }

    /** <校对> 的每一行：和补丁一样的写法，后面多一段「 // 类型：说明」。返回带 fix 信息的补丁 */
    function parseFixLines(text) {
        const out = [];
        const bad = [];
        for (const rawLine of String(text || '').split('\n')) {
            const line = rawLine.trim();
            if (!line || /^(无|没有|无问题)[。.]?$/.test(line)) continue;
            const cut = line.lastIndexOf('//');
            const body = cut > 0 ? line.slice(0, cut).trim() : line;
            const tail = cut > 0 ? line.slice(cut + 2).trim() : '';
            const r = parsePatchLines(body);
            if (!r.patches.length) {
                bad.push(line);
                continue;
            }
            const m = /^([^:：]{1,6})[:：]\s*([\s\S]*)$/.exec(tail);
            let type = m ? m[1].trim() : '';
            if (!FIX_TYPES.includes(type)) type = FIX_TYPES.find((t) => tail.includes(t)) || (r.patches[0].op === 'after' ? '漏译' : '误译');
            const pt = r.patches[0];
            // 校对的改动整句替换，不受「单条补丁不超过 N 字」限制
            out.push({ ...pt, force: true, fix: { type, note: m ? m[2].trim() : tail } });
        }
        return { patches: out, bad };
    }

    function buildLayerPrompt(layer, settings, state, extra = {}) {
        const s = { ...DEFAULT_SETTINGS, ...settings };
        const layerText = layer.paras.map((p) => p.text).join('\n');
        const tr = !!layer.translate;
        const parts = [];
        const ratioText = expansionText(s.expansionRatio, layer.chars, s.expansionMax);
        if (tr && layer.fullZh) {
            parts.push(`你是小说改编助手。任务：把下面这一层小说按用户的改写要求改好，整层完整输出改写后的正文，导入角色扮演聊天，同时提取世界书和记忆表格。`);
            parts.push(FULL_OUTPUT_RULES);
            parts.push(`## 用户的改写要求\n${(s.rewritePrompt || '').trim()}\n- ${ratioText}`);
        } else if (tr) {
            parts.push(`你是专业的小说翻译兼改编助手。任务：把下面这一层外文小说完整翻译成简体中文，导入角色扮演聊天，同时提取世界书和记忆表格（世界书、表格一律用中文写）。`);
            parts.push(TRANSLATE_RULES);
            parts.push(`## 用户的改写要求（翻译时一并做到）\n${(s.rewritePrompt || '').trim()}\n- ${ratioText}`);
        } else {
            parts.push(`你是小说改编助手。任务：把下面这一层小说正文导入角色扮演聊天。按用户的改写要求只输出补丁，同时提取世界书和记忆表格。`);
            parts.push(`## 用户的改写要求\n${(s.rewritePrompt || '').trim()}\n- ${ratioText}`);
        }
        const cmp = extra.compare && extra.compare.text ? extra.compare : null;
        if (cmp) parts.push(buildCompareRules(s, layer, cmp, tr));
        if ((s.extraRules || '').trim()) parts.push(`## 其他规则\n${s.extraRules.trim()}`);
        if (!tr) parts.push(PATCH_RULES.replace('{MAX_PATCH}', String(s.maxPatchChars)));
        if ((extra.outputRules || '').trim()) parts.push(`## 输出要求（来自酒馆里开着的世界书，写正文时必须遵守；补丁的补充内容、<改写正文>、译文都算正文）\n${extra.outputRules.trim()}`);
        // 中文整层输出：沿用翻译的整层流程，只把「译文、翻译」的说法换成正文
        const zhWords = (t) => (layer.fullZh ? String(t).replace(/照常完整翻译/g, '照常完整输出').replace(/译文/g, '正文') : t);
        const div = zhWords(buildDivergenceSection(s, state, tr));
        if (div) parts.push(div);
        const alias = buildAliasSection(s, state);
        if (alias) parts.push(alias);
        if (tr && !layer.fullZh && s.glossaryEnabled) parts.push(buildGlossarySection(s, state, layerText));
        if (s.worldbookEnabled) {
            parts.push(buildWorldbookSection(s) + (tr && !layer.fullZh ? '\n- 条目名和内容用中文译名；"关键词" 里同时写中文译名和原文写法（方便后面的层按原文找到这个条目）' : ''));
            const ctx = worldbookContext(state.worldbook, layerText, s);
            if (ctx.text) parts.push(ctx.text);
        }
        const table = buildTableSection(s, state, layerText);
        if (table) parts.push(table);
        if (extra.needBigSummary && extra.eventRows && extra.eventRows.length) {
            parts.push(
                `## 大总结任务\n「${s.tableRoles.eventTable}」已满 ${extra.eventRows.length} 条，请把下面这些事件整合成一段客观总结（100 到 180 字，格式：日期/地点/总结内容），输出在 <大总结></大总结> 里：\n` +
                    extra.eventRows.map((r, i) => `${i + 1}. ${r.join(' / ')}`).join('\n'),
            );
        }
        if (extra.userPlan) parts.push(zhWords(buildUserPlanSection(extra.userPlan, tr)));
        const prevSummary = recapOf(state, s)
            .map((x) => `- 第 ${x.layer + 1} 层 ${x.title}：${x.summary}`)
            .join('\n');
        if (prevSummary) parts.push(`## 前情提要（改写后的新剧情，接着这个写）\n${prevSummary}`);
        if (extra.prevTail) parts.push(`## 上一层正文的结尾（只用来承接，让本层开头衔接自然；不要重复输出这段）\n<上一层结尾>\n${extra.prevTail}\n</上一层结尾>`);
        if (extra.prevTail && extra.prevSourceTail && !layer.fullZh)
            parts.push(
                `## 上一层原文的结尾（和上面的译文结尾对照）\n<上一层原文结尾>\n${extra.prevSourceTail}\n</上一层原文结尾>\n- 对照看上一层译文是不是翻到了原文最后：如果原文最后几句在译文里漏掉了，本层译文开头先把漏掉的那几句译出来，再接着译本层；已经译过的不要重复`,
            );
        for (const t of extra.carryTags || [])
            parts.push(`## 目前最新的 <${t.tag}>（来自第 ${t.layer + 1} 层，在这个基础上更新；本层照常输出完整的 <${t.tag}>）\n<${t.tag}>\n${t.content}\n</${t.tag}>`);
        let format = (String(s.outputFormat || '').trim() || OUTPUT_FORMAT).replace('<bt>本层标题，10 字以内，概括本层主要剧情</bt>', titleInstruction(s, layer));
        const guide = String(s.summaryGuide || '').trim();
        if (guide) format = format.replace('<摘要>本层剧情摘要，100 到 200 字，写清楚谁做了什么</摘要>', () => `<摘要>${guide}</摘要>`);
        if (tr) format = format.replace(/<补丁>[\s\S]*?<\/补丁>/, () => (layer.fullZh ? `<${s.bodyTag}>\n（这里写本层改写后的全部正文）\n</${s.bodyTag}>` : `<${s.bodyTag}>\n本层完整的简体中文译文\n</${s.bodyTag}>`));
        if (tr && !layer.fullZh && s.glossaryEnabled) format += '\n<新术语>\n原文 → 译名\n</新术语>';
        if (cmp && !tr) format += '\n<校对>\nP段号 | 要改的那一句（从本层正文原样复制）| =改好的这一句 // 问题类型：一句话说明\n</校对>';
        if (!protagonistOf(s, state)) format += '\n<主角>主角的名字，看不出就留空</主角>';
        if (s.nsfwMarkEnabled) format += `\n${NSFW_FORMAT}`;
        const custom = parseCustomTags(s.customTags).filter((t) => t.tag !== s.titleTag && t.tag !== s.bodyTag);
        for (const t of custom) format += `\n<${t.tag}>${t.rule || '按用户要求写'}</${t.tag}>`;
        // 放在世界书、术语表、前情后面，免得被前面的旧写法盖过去
        // 放在世界书、术语表、前情后面，免得被前面的旧写法盖过去
        const un = buildUserNameSection(s, state, tr);
        if (un) parts.push(un);
        const wr = buildWordReplaceSection(s, tr);
        if (wr) parts.push(wr);
        // 酒馆世界书的输出要求放在原文前面、剧情改写规则后面：放太前面会被后面的「强规则」「最优先」压过去，改写正文时就不照着写了
        if (extra.feedback && extra.previousRaw) parts.push(`## 你上一次的输出（用户不满意，要按最后的修改要求重做）\n<上一次输出>\n${extra.previousRaw}\n</上一次输出>`);
        // 翻译不用补丁，原文不带段号，免得 AI 照着段号逐段「原文 → 译文」对照着输出
        const src = tr ? layer.paras.map((p) => p.text) : layer.paras.map((p) => `[P${p.id}]${p.text}`);
        if (cmp) {
            parts.push(`## 对照用的外文原文（本层正文是它的中文译文；只用来校对，不要输出、不要翻译）\n<对照原文>\n${cmp.text}\n</对照原文>`);
            const doubts = s.compareDoubt !== false ? findDoubtsIn(layer.paras) : [];
            if (doubts.length) parts.push(`## 本层译文里括号括起来的地方（共 ${doubts.length} 处，逐一对照原文核对；正常的注释不用管）\n${doubts.map((d) => `P${d.id}：${d.text}`).join('\n')}`);
        }
        parts.push(`## 本层正文（第 ${layer.index + 1} 层）\n<原文>\n${src.join('\n')}\n</原文>`);
        // 思考要求放在原文后面：原文几万字，放前面的规则 AI 读到最后就淡了
        parts.push(THINK_BRIEF);
        // 输出格式放在原文后面：原文很长时，放前面 AI 读到最后就忘了格式，JSON 容易写坏
        parts.push(format + (extra.needBigSummary ? '\n<大总结>总结内容</大总结>' : '') + '\n\n' + (tr ? `<${s.bodyTag}> 里只写正文；其他标签一律写在 </${s.bodyTag}> 后面，不要夹在正文里。\n` : '') + String(s.jsonReminder ?? JSON_REMINDER).trim());
        const wrLines = aiReplaceLines(s);
        const target = aliasTargetOf(s);
        const reminders = [];
        if (aiUserName(s, state, tr)) reminders.push((s.aliasReplaceBy || 'mixed') === 'mixed' && !tr ? `主角的易混称呼（${aiAliasesOf(s, state).join('、')}）确实指主角时写成 ${target}，全名不用管；本层出现新的昵称也照这个办法判断；带「君」「酱」「同学」等后缀的只换名字部分，后缀保留（「${target}君」）` : `指主角的名字和称呼一律写成 ${target}；带「君」「酱」「同学」等后缀的只换名字部分，后缀保留（「${target}君」）`);
        if (wrLines.length) reminders.push(`按「名称和称呼替换」换掉：${wrLines.join('；')}`);
        if (tr) reminders.push(`<${s.bodyTag}> 要从第一段写到最后一段，每段都写出实际正文，不能写「（此段已被改写补丁替换）」「（略）」「（同原文）」这类占位说明`);
        if (cmp) reminders.push(tr ? '对照外文原文把误译、漏译直接在正文里改对' : '先对照外文原文校对：误译、漏译、括号里的存疑句写进 <校对>，没有就写「无」；<校对> 只管翻译对不对，扩写照常写在 <补丁> 里');
        if (custom.length) reminders.push(`每层都要输出 ${custom.map((t) => `<${t.tag}>`).join('、')}，写在正文后面（不要夹在正文里），按上一份的内容和本层剧情更新，没变化也照抄完整的一份`);
        if ((extra.outputRules || '').trim()) reminders.push('正文（补丁的补充内容、<改写正文>、译文）照「输出要求（来自酒馆里开着的世界书）」里的每一条写，剧情改写时也一样');
        if (reminders.length) parts.push(`再次提醒（硬性要求，按语境做，即使原文、术语表、世界书还是旧写法也要换）：${reminders.join('。')}`);
        // 修改要求放在最后：前面有上一次的输出和整层原文，放中间 AI 很容易看漏
        if ((layer.note || '').trim()) parts.push(`## 这一层的额外要求（用户提前为第 ${layer.index + 1} 层写的，必须做到；其他照上面的要求和格式）\n${layer.note.trim()}`);
        if (extra.feedback) parts.push(`## 这次重做的修改要求（最优先，必须做到；其他照上面的要求和格式）\n${extra.feedback}`);
        return parts.join('\n\n');
    }

    /** 把提示词按消息链展开（与小说翻译模块同一规则） */
    function applyMessageChain(prompt, chain) {
        if (!Array.isArray(chain) || chain.length === 0) return [{ role: 'user', content: prompt }];
        const enabled = chain.filter((m) => m && m.enabled !== false);
        if (!enabled.length) return [{ role: 'user', content: prompt }];
        const hasSlot = enabled.some((m) => String(m.content || '').includes('{PROMPT}'));
        const msgs = enabled
            .map((m) => ({ role: m.role || 'user', content: String(m.content || '').replace(/\{PROMPT\}/g, prompt) }))
            .filter((m) => m.content.trim().length > 0);
        if (!hasSlot) msgs.push({ role: 'user', content: prompt });
        return msgs;
    }

    // ============================================
    // 解析回复
    // ============================================

    /**
     * 取标签内容。模型常在正式输出前先「想」一遍，想的时候会提到 <bt>标题</bt>、<正文>译文</正文> 这样的格式，
     * 所以取最后一个完整闭合的；都没闭合就取最后一个开头（被截断）。
     */
    function extractTag(raw, tag) {
        const s = String(raw || '');
        const open = new RegExp(`<${escapeRegExp(tag)}>`, 'gi');
        const closeTag = `</${tag}>`;
        const starts = [];
        let m;
        while ((m = open.exec(s))) starts.push(m.index + m[0].length);
        if (!starts.length) return { found: false, closed: false, content: '' };
        for (let k = starts.length - 1; k >= 0; k--) {
            const end = s.indexOf(closeTag, starts[k]);
            if (end >= 0) return { found: true, closed: true, content: s.slice(starts[k], end).trim() };
        }
        return { found: true, closed: false, content: s.slice(starts[starts.length - 1]).trim() };
    }

    /**
     * 字符串里的裸换行、制表符转义掉；字符串外当分隔符用的中文引号换成英文引号。
     * 模型常见的写法：“键”: “值”，或者值里直接回车换行。
     */
    function normalizeJsonText(t) {
        let out = '';
        let inStr = false;
        let closer = '"';
        for (let i = 0; i < t.length; i++) {
            const c = t[i];
            if (inStr) {
                if (c === '\\') {
                    out += c + (t[i + 1] || '');
                    i++;
                } else if (c === closer && /^[ \t]*(\r?\n|[,}\]:，：]|$)/.test(t.slice(i + 1, i + 40))) {
                    // 后面紧跟逗号、括号、冒号才算字符串结束，否则是正文里的引号
                    out += '"';
                    inStr = false;
                } else if (c === '"') out += '\\"';
                else if (c === '\n') out += '\\n';
                else if (c === '\r') out += '';
                else if (c === '\t') out += '\\t';
                else out += c;
            } else if (c === '"' || c === '“' || c === '”') {
                out += '"';
                inStr = true;
                closer = c === '"' ? '"' : '”';
            } else if (c === '，') out += ',';
            else if (c === '：') out += ':';
            else out += c;
        }
        return out;
    }

    /** 宽松 JSON：去代码块、中文引号、尾逗号、注释、字符串里的裸换行；「无」当空对象 */
    function parseLooseJson(text) {
        let t = String(text || '').trim();
        if (!t) return {};
        t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
        if (/^(无|没有|空|暂无|none|null|n\/a|-)?[。.]?$/i.test(t)) return {};
        try {
            return JSON.parse(t);
        } catch (e) {
            /* 继续修 */
        }
        const first = t.search(/[{[]/);
        const lastObj = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
        if (first < 0 || lastObj < first) throw new Error('JSON 解析失败');
        const body = t.slice(first, lastObj + 1);
        const tries = [];
        const trailing = (x) => x.replace(/,\s*([}\]])/g, '$1');
        tries.push(trailing(body));
        let n = normalizeJsonText(body);
        n = n.replace(/^\s*\/\/.*$/gm, '');
        n = n.replace(/\bTrue\b/g, 'true').replace(/\bFalse\b/g, 'false').replace(/\bNone\b/g, 'null');
        n = trailing(n);
        tries.push(n);
        // 键没加引号：{触发: false}
        tries.push(n.replace(/([{,]\s*)([^\s"{}\[\],:]+)\s*:/g, '$1"$2":'));
        // 缺了相邻两项之间的逗号："a"\n"b"、}\n"b"
        tries.push(tries[tries.length - 1].replace(/(["}\]0-9]|true|false|null)(\s*\n\s*)(["{[])/g, '$1,$2$3'));
        for (const x of tries) {
            try {
                return JSON.parse(x);
            } catch (e) {
                /* 下一种 */
            }
        }
        throw new Error('JSON 解析失败');
    }

    /** 只是 JSON 块坏了（正文、摘要都好好的）的错误 */
    const JSON_TAGS = ['改写判定', '世界书', '表格'];
    function isJsonError(msg) {
        return JSON_TAGS.some((t) => msg === `<${t}> 不是合法 JSON`);
    }

    /** 把回复里某个标签的内容换掉 */
    /**
     * 换掉标签里的内容。和 extractTag 认同一段：从后往前第一个有闭合的，
     * 否则回复里同一个标签出现两次时（AI 写了两遍、正文里提到），换的是前一段、读的是后一段，换了等于没换。
     */
    function replaceTag(raw, tag, content) {
        const s = String(raw || '');
        const open = new RegExp(`<${escapeRegExp(tag)}>`, 'gi');
        const starts = [];
        let m;
        while ((m = open.exec(s))) starts.push(m.index + m[0].length);
        for (let k = starts.length - 1; k >= 0; k--) {
            const end = s.indexOf(`</${tag}>`, starts[k]);
            if (end >= 0) return s.slice(0, starts[k]) + content + s.slice(end);
        }
        return s;
    }

    function parsePatchLines(text) {
        const patches = [];
        const bad = [];
        for (const rawLine of String(text || '').split('\n')) {
            const line = rawLine.trim();
            if (!line || line === '无') continue;
            const m = /^\[?P(\d+)\]?\s*[|｜]\s*(.*?)\s*[|｜]\s*(\+\+|\+|=)([\s\S]*)$/.exec(line);
            if (!m) {
                bad.push(line);
                continue;
            }
            const op = m[3] === '++' ? 'para' : m[3] === '+' ? 'after' : 'replace';
            // ⟪⟫ 是改写正文里的改动标记，补丁里写了也不能进正文
            patches.push({ pid: Number(m[1]), anchor: stripChangeMarks(m[2]).replace(/^[\[［【]P\d+[\]］】]\s*/, '').trim(), op, text: stripChangeMarks(m[4]).trim().replace(/^[\[［【]P\d+[\]］】]\s*/, '') });
        }
        return { patches, bad };
    }

    /**
     * AI 有时把译文写成「P29: 原文 → 译文」逐段对照，或者每段带 [P29] 段号。
     * 对照格式只留箭头后面的译文，段号去掉；正常的译文原样返回。
     */
    /** AI 用 ⟪ ⟫ 标出的改动；正文里去掉，界面高亮时换成 MARK_OPEN/MARK_CLOSE */
    function stripChangeMarks(t) {
        return String(t || '').replace(/[⟪⟫]/g, '');
    }

    /**
     * 正文里漏进了 ⟪⟫（旧版本补丁、按要求改时没去掉）：从正文里去掉，换成界面高亮的标记，
     * 不然楼层里带着这两个符号、这层的高亮也对不上。返回新结果，没有就原样返回。
     */
    function settleChangeMarks(r) {
        if (!r || !Array.isArray(r.finalParas) || !r.finalParas.some((p) => /[⟪⟫]/.test(p))) return r;
        const finalParas = r.finalParas.map(stripChangeMarks);
        const toMark = (p) => String(p).replace(/⟪/g, MARK_OPEN).replace(/⟫/g, MARK_CLOSE);
        const old = Array.isArray(r.markedParas) && r.markedParas.length === r.finalParas.length ? r.markedParas : r.finalParas;
        const markedParas = old.map(toMark);
        const ok = markedParas.length === finalParas.length && markedParas.every((p, k) => stripMarks(p) === finalParas[k]);
        return { ...r, finalParas, markedParas: ok ? markedParas : null };
    }

    /** AI 把原文里的 [P段号] 抄进了整层正文：两行以上行首带 [P数字] 就全去掉 */
    function stripParaLabels(text) {
        const lines = String(text || '').split('\n');
        const LABEL = /^(\s*)[\[［【]P\d+[\]］】]\s*/;
        if (lines.filter((l) => LABEL.test(l)).length < 2) return text;
        return lines.map((l) => l.replace(LABEL, '$1')).join('\n');
    }

    /** 旧版存下的结果里，楼层每段开头还带着抄进来的 [P段号]：读档时去掉 */
    function dropParaLabels(r) {
        if (!r || !Array.isArray(r.finalParas)) return r;
        const LABEL = /^[\[［【]P\d+[\]］】]\s*/;
        const lab = (p) => LABEL.test(String(p).replace(/^[\uE000\uE001]+/, ''));
        if (r.finalParas.filter(lab).length < 2) return r;
        const cut = (p) => String(p).replace(/^([\uE000\uE001]*)[\[［【]P\d+[\]］】]\s*/, '$1');
        return { ...r, finalParas: r.finalParas.map(cut), markedParas: Array.isArray(r.markedParas) ? r.markedParas.map(cut) : r.markedParas };
    }

    function stripEchoedSource(text) {
        const lines = String(text || '').split('\n');
        const NUM = /^\s*\[?P\d+\]?\s*[:：]?\s*/;
        const ARROW = /^\s*(?:→|->|=>)\s*/;
        const numbered = lines.filter((l) => NUM.test(l) && /^\s*\[?P\d+/.test(l)).length;
        if (numbered < 2) return text;
        const arrows = lines.filter((l) => ARROW.test(l) || /\s(?:→|->)\s/.test(l)).length;
        if (arrows < 2) return lines.map((l) => (/^\s*\[?P\d+/.test(l) ? l.replace(NUM, '') : l)).join('\n');
        const out = [];
        let inTarget = false;
        for (const l of lines) {
            if (/^\s*\[?P\d+/.test(l)) {
                // 同一行里「原文 → 译文」
                const m = l.match(/\s(?:→|->)\s(.*)$/);
                inTarget = !!m;
                if (m && m[1].trim()) out.push(m[1].trim());
            } else if (ARROW.test(l)) {
                inTarget = true;
                const t = l.replace(ARROW, '').trim();
                if (t) out.push(t);
            } else if (!l.trim()) {
                inTarget = false;
            } else if (inTarget || /^〔插图\d+〕$/.test(l.trim())) out.push(l.trim());
        }
        return out.join('\n');
    }

    /**
     * 正文里单独一行、整行被括号包着的占位说明：
     * 「（此段已被改写补丁替换）」「【此处省略】」「（同原文，略）」「(见补丁)」……
     * 只认括号里带「替换 / 省略 / 略 / 同原文 / 补丁 / 不变」这类说明的，正常的括号旁白不算。
     */
    const PLACEHOLDER_LINE_RE = /^[（(【\[［〔]\s*(?:此段|本段|该段|这段|此处|这里|以下|以上|下略|后略|中略|P\d+)?[^）)】\]］〕\n]{0,24}?(?:已被|已经被|被)?[^）)】\]］〕\n]{0,12}?(?:替换|省略|略去|略过|从略|同原文|与原文相同|原文不变|见补丁|改写补丁|补丁|内容不变|不变)[^）)】\]］〕\n]{0,16}[）)】\]］〕]$/;
    function findPlaceholderLines(text) {
        return String(text || '')
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l && l.length <= 60 && PLACEHOLDER_LINE_RE.test(l));
    }

    /**
     * 回复里有思考段（<thinking>…</thinking>、<think>…</think>）时，只看最后一个结束标签后面的部分：
     * AI 在思考里提到 <改写正文>、写了半截标签，不能当成正式输出。
     * 后面连 <bt> 都没有（比如思考标签没闭合、正文写在思考里）就还用整段。
     */
    function dropThinking(raw, need = /<bt>/i) {
        const s = String(raw || '');
        const re = /<\/(?:thinking|think)>/gi;
        let last = -1;
        let m;
        while ((m = re.exec(s))) last = m.index + m[0].length;
        if (last < 0) return s;
        const rest = s.slice(last);
        return need.test(rest) ? rest : s;
    }

    function parseLayerResponse(raw0, opts = {}) {
        const raw = dropThinking(raw0);
        const errors = [];
        const warnings = [];
        const title = extractTag(raw, 'bt');
        const summary = extractTag(raw, '摘要');
        const patch = extractTag(raw, '补丁');
        const bodyTag = opts.bodyTag || '正文';
        const rewritten = extractTag(raw, opts.translate ? bodyTag : '改写正文');
        const judge = extractTag(raw, '改写判定');
        const alias = extractTag(raw, '称呼');
        const wb = extractTag(raw, '世界书');
        const tb = extractTag(raw, '表格');
        const big = extractTag(raw, '大总结');
        const terms = extractTag(raw, '新术语');
        const hero = extractTag(raw, '主角');
        const nsfw = extractTag(raw, '色情');

        if (!title.closed) errors.push('缺少 <bt> 标题');
        if (!summary.closed) errors.push('缺少 <摘要>');
        // 正文太短多半是把格式说明抄了一遍（比如只写了「译文」两个字），不能当成功
        const tooShort = (t) => opts.sourceChars > 200 && t.replace(/\s+/g, '').length < opts.sourceChars * 0.1;
        if (opts.translate) {
            if (!rewritten.closed || !rewritten.content) errors.push(`缺少完整的 <${bodyTag}> 译文（或被截断）`);
            else if (tooShort(rewritten.content)) errors.push(`<${bodyTag}> 只有 ${rewritten.content.length} 字，原文 ${opts.sourceChars} 字，译文不完整`);
        } else {
            // AI 常在说明、思考里提一句「<改写正文>」却实际用补丁写：补丁完整就按补丁处理，不算截断
            if (rewritten.found && !rewritten.closed) {
                if (patch.closed) warnings.push('回复里有个没配对的 <改写正文>（多半是 AI 在说明里提到了这个标签），这层按 <补丁> 处理');
                else errors.push('<改写正文> 被截断');
            }
            if (!rewritten.found && !patch.closed) errors.push('缺少 <补丁>（或被截断）');
        }

        let divergence = { triggered: false, rule: '', note: '', resume: false, facts: [], dropFacts: [] };
        // 写到一半就断了：不能当成「没触发」往下走（触发了的话写好的改写正文会被丢掉）
        if (judge.found && !judge.closed) {
            if (opts.lenient) {
                warnings.push('<改写判定> 没写完（回复被截断），已按有没有 <改写正文> 判断');
                divergence.triggered = !opts.translate && rewritten.closed && !!rewritten.content;
            } else errors.push('<改写判定> 被截断');
        }
        if (judge.closed && judge.content) {
            try {
                const j = parseLooseJson(judge.content);
                divergence = {
                    triggered: j.触发 === true || j.triggered === true,
                    rule: String(j.规则 || j.rule || ''),
                    note: String(j.说明 || j.note || ''),
                    resume: j.回归原文 === true || j.resume === true,
                    facts: factList(j.事实 ?? j.facts),
                    dropFacts: factList(j.作废 ?? j.dropFacts),
                };
            } catch (e) {
                if (opts.lenient) {
                    warnings.push('<改写判定> 格式坏了，已按有没有 <改写正文> 判断');
                    divergence.triggered = !opts.translate && rewritten.closed && !!rewritten.content;
                } else errors.push('<改写判定> 不是合法 JSON');
            }
        }
        // 触发了但只改几段：允许用 <补丁>
        if (!opts.translate && divergence.triggered && !rewritten.closed && !patch.closed) errors.push('触发了剧情改写但没有完整的 <改写正文>');
        if (!opts.translate && rewritten.closed) {
            const t = stripChangeMarks(rewritten.content).trim();
            // 把格式说明里的占位文字抄了一遍
            if (/^[（(【\[]?\s*(本层)?(完整的?)?(改写后的?)?(全部)?正文\s*[）)】\]]?$|^(…|\.{3})+$/.test(t)) errors.push(`<改写正文> 只写了「${t}」，是占位文字，不是正文`);
        }

        let worldbook = {};
        if (wb.found) {
            if (!wb.closed) errors.push('<世界书> 被截断');
            else {
                try {
                    worldbook = parseLooseJson(wb.content) || {};
                } catch (e) {
                    if (opts.lenient) warnings.push('<世界书> 格式坏了，本层的世界书更新跳过');
                    else errors.push('<世界书> 不是合法 JSON');
                }
            }
        }
        let tableOps = {};
        if (tb.found) {
            if (!tb.closed) errors.push('<表格> 被截断');
            else {
                try {
                    tableOps = parseLooseJson(tb.content) || {};
                } catch (e) {
                    if (opts.lenient) warnings.push('<表格> 格式坏了，本层的表格更新跳过');
                    else errors.push('<表格> 不是合法 JSON');
                }
            }
        }
        let { patches, bad } = parsePatchLines(patch.content);
        // 对照原文校对的改动：放在扩写补丁前面，同一处有冲突时先保证改对
        const fixTag = extractTag(raw, '校对');
        if (fixTag.found && !opts.translate) {
            const fx = parseFixLines(fixTag.content);
            if (fx.patches.length) patches = fx.patches.concat(patches);
            if (fx.bad.length) warnings.push(`<校对> 有 ${fx.bad.length} 行格式不对，没用上`);
            if (!fixTag.closed) warnings.push('<校对> 没写完（回复可能被截断），只用了写完的几行');
        }
        // AI 有时把补丁行（P12 | 锚点 | +…）或「[P3-P5 同原文]」写进 <改写正文>，原样当正文就把这些行放进楼层了
        let rewriteAsPatch = false;
        if (!opts.translate && rewritten.closed && rewritten.content) {
            const lines = rewritten.content.split('\n').map((l) => l.trim()).filter(Boolean);
            const isPatch = (l) => /^\[?P\d+\]?\s*[|｜]/.test(l);
            const isSame = (l) => /^[\[［【(（]?\s*P\d+(\s*[-—~～至到]\s*P?\d+)?\s*(同原文|与原文相同|原文不变|不变|略)\s*[\]］】)）]?$/.test(l);
            const nPatch = lines.filter(isPatch).length;
            const nSame = lines.filter(isSame).length;
            if (nPatch + nSame > 0 && (nSame > 0 || nPatch >= 2)) {
                if (lines.every((l) => isPatch(l) || isSame(l)) && nPatch > 0) {
                    const conv = parsePatchLines(lines.filter(isPatch).join('\n'));
                    patches = patches.concat(conv.patches);
                    bad = bad.concat(conv.bad);
                    rewriteAsPatch = true;
                    warnings.push(`<改写正文> 写成了补丁格式，已按 ${conv.patches.length} 条补丁处理`);
                } else errors.push('<改写正文> 里混进了补丁行（P段号 | 锚点 | …）或「同原文」省略，改写正文要写完整');
            }
        }
        // 整层输出的正文里夹了「（此段已被改写补丁替换）」「（同上，略）」这类占位行：这段正文就丢了，要重写
        if (rewritten.closed && rewritten.content && !rewriteAsPatch && !errors.some((e) => e.includes('混进了补丁行'))) {
            const ph = findPlaceholderLines(stripChangeMarks(rewritten.content));
            if (ph.length) errors.push(`<${opts.translate ? bodyTag : '改写正文'}> 里有 ${ph.length} 处占位文字（如「${ph[0].slice(0, 30)}」），那几段正文没写出来，要整层写完整`);
        }
        const aliases = alias.closed
            ? uniq(alias.content.split(/[/／、,，\n]/).map((x) => x.trim()).filter((x) => x && x !== '无'))
            : [];

        return {
            ok: errors.length === 0,
            errors,
            // 只有 JSON 块坏了：正文能用，修格式就行，不用整层重写
            jsonOnly: errors.length > 0 && errors.every(isJsonError),
            warnings,
            title: title.content.replace(/\s+/g, ' ').trim(),
            summary: summary.content,
            patches,
            badPatchLines: bad,
            rewrittenText: rewritten.closed && !rewriteAsPatch ? stripChangeMarks(opts.translate ? stripEchoedSource(rewritten.content) : stripParaLabels(rewritten.content)) : null,
            // 带 ⟪⟫ 改动标记的版本，只给界面高亮用
            markedText: rewritten.closed && !rewriteAsPatch && /[⟪⟫]/.test(rewritten.content) ? (opts.translate ? stripEchoedSource(rewritten.content) : stripParaLabels(rewritten.content)) : null,
            divergence,
            aliases,
            worldbook,
            tableOps,
            bigSummary: big.closed ? big.content : '',
            nsfw: nsfw.closed ? parseNsfw(nsfw.content) : null,
            terms: terms.closed ? parseGlossaryLines(terms.content) : [],
            // 只认一个短名字；「无」「未知」之类当没认出来
            protagonist: (() => {
                const n = hero.closed ? hero.content.split(/[/／、,，\n]/)[0].trim() : '';
                // 「看不出」「不确定」「留空」这类说法当没认出来；只按整句认，名字里带这些字的（楚留香、岳不群）照常认
                return n && n.length <= 12 && !/^(无|未知|不明|不详|不确定|不清楚|不知道|空|留空|暂无|没有|看不出(来)?|认不出(来)?)[。.]?$/.test(n) && !/看不出|认不出|不确定|无法(判断|确定)|未(提及|出现|知)/.test(n) ? n : '';
            })(),
        };
    }

    // ============================================
    // 应用补丁
    // ============================================

    // 只做一对一的字符替换，保证归一化前后下标一致
    const CHAR_FOLD = {
        '“': '"', '”': '"', '「': '"', '」': '"', '『': '"', '』': '"', '＂': '"',
        '‘': "'", '’': "'",
        '，': ',', '。': '.', '！': '!', '？': '?', '：': ':', '；': ';', '（': '(', '）': ')',
        '　': ' ',
    };
    function fold(s) {
        let out = '';
        for (const ch of s) out += CHAR_FOLD[ch] || ch;
        return out;
    }

    function findUnique(hay, needle) {
        const first = hay.indexOf(needle);
        if (first < 0) return { pos: -1, reason: '锚点不在该段' };
        if (hay.indexOf(needle, first + 1) >= 0) return { pos: -1, reason: '锚点在该段出现多次' };
        return { pos: first };
    }

    function locateAnchor(text, anchor) {
        let r = findUnique(text, anchor);
        if (r.pos >= 0 || r.reason === '锚点在该段出现多次') return r;
        // 引号、全半角标点不一致是最常见的失败原因
        if (fold(text).length === text.length && fold(anchor).length === anchor.length) {
            r = findUnique(fold(text), fold(anchor));
        }
        return r;
    }

    // 宽松比对时不算数的字符：空白、零宽字符、标点符号（AI 引用原句时常把这些写得和原文不一样）
    const LOOSE_SKIP = /[\s\u200b-\u200f\u2028-\u202f\u2060\ufeff\u00ad\p{P}\p{S}]/u;
    function squeeze(text) {
        let out = '';
        const map = [];
        let i = 0;
        for (const ch of String(text || '')) {
            if (!LOOSE_SKIP.test(ch)) {
                out += ch.toLowerCase();
                for (let k = 0; k < ch.toLowerCase().length; k++) map.push(i);
            }
            i += ch.length;
        }
        return { out, map };
    }

    /**
     * 原样对不上时的宽松找法，texts 是本层各段文字。依次试：
     * 1. 不看标点、空格、零宽字符；2. 锚点里的主角名换成另一种写法（AI 常把原名写成 {{user}} 或用户名）；
     * 3. 只对锚点的结尾十几个字（只用于「接在后面」：AI 引了一大段、中间差了几个字，但句尾对得上）。
     * 每一步都要求全层只有一处能对上（段号那一段里有就优先用那一段）。
     * @returns {{k:number,pos:number,len:number,how:string}|null}
     */
    function looseFind(texts, idx, anchor, opts = {}) {
        const sq = looseFind.cache && looseFind.cache.texts === texts ? looseFind.cache.sq : texts.map(squeeze);
        looseFind.cache = { texts, sq };
        const occurrences = (needle) => {
            const hits = [];
            for (let k = 0; k < sq.length && hits.length < 3; k++) {
                let from = 0;
                for (;;) {
                    const at = sq[k].out.indexOf(needle, from);
                    if (at < 0) break;
                    hits.push({ k, at });
                    if (hits.length >= 3) break;
                    from = at + 1;
                }
            }
            return hits;
        };
        const pick = (needle) => {
            const hits = occurrences(needle);
            if (!hits.length) return null;
            const mine = hits.filter((h) => h.k === idx);
            const h = mine.length === 1 ? mine[0] : hits.length === 1 ? hits[0] : null;
            if (!h) return { multi: true };
            const m = sq[h.k].map;
            const text = texts[h.k];
            const pos = m[h.at];
            let end = m[h.at + needle.length - 1];
            end += String.fromCodePoint(text.codePointAt(end)).length;
            return { k: h.k, pos, end };
        };
        // 锚点以标点结尾时，插入点放到原文这句的标点后面
        const closeOut = (r, raw) => {
            const text = texts[r.k];
            let end = r.end;
            if (/[\p{P}\p{S}]$/u.test(raw.trim())) while (end < text.length && /[\p{P}]/u.test(text[end]) && !/[「『“‘（(【《]/.test(text[end])) end++;
            return { k: r.k, pos: r.pos, len: end - r.pos };
        };
        const forms = [anchor];
        const names = (opts.nameForms || []).filter((n) => n && String(n).length >= 2);
        for (const a of names) {
            if (!anchor.includes(a)) continue;
            for (const b of names) if (b !== a) forms.push(anchor.split(a).join(b));
        }
        for (let n = 0; n < forms.length; n++) {
            const needle = squeeze(forms[n]).out;
            if (needle.length < 4) continue;
            const r = pick(needle);
            if (r && r.multi) return null;
            if (r) return { ...closeOut(r, forms[n]), how: n ? '主角名换了写法' : '不看标点' };
        }
        if (opts.op === 'replace') return null;
        for (const form of forms) {
            const needle = squeeze(form).out;
            for (const n of [16, 10, 7]) {
                if (needle.length <= n) continue;
                const r = pick(needle.slice(-n));
                if (r && r.multi) continue;
                if (r) return { ...closeOut(r, form), how: '只对上句尾' };
            }
        }
        return null;
    }

    /**
     * 把补丁应用到一层段落上。
     * @returns {{paras: string[], applied: number, failed: Array, addedChars: number}}
     */
    // 界面里高亮 AI 补充的内容用的标记（私用区字符，正文里不会出现；只在界面显示时用，楼层和导出不带）
    const MARK_OPEN = '\uE000';
    const MARK_CLOSE = '\uE001';
    const stripMarks = (t) => String(t || '').replace(/[\uE000\uE001]/g, '');

    /** opts.mark：补充的内容前后加上高亮标记 */
    function applyPatches(paras, patches, opts = {}) {
        patches = (patches || []).map((pt) => (/[⟪⟫]/.test(`${pt.text}${pt.anchor}`) ? { ...pt, text: stripChangeMarks(pt.text), anchor: stripChangeMarks(pt.anchor) } : pt));
        const wrap = (t) => (opts.mark && t ? MARK_OPEN + t + MARK_CLOSE : t);
        const maxChars = Number(opts.maxPatchChars) || DEFAULT_SETTINGS.maxPatchChars;
        const byId = new Map(paras.map((p, i) => [p.id, i]));
        const failed = [];
        const edits = paras.map(() => []); // 每段：[{pos, len, insert}]
        const extraParas = paras.map(() => []);
        let addedChars = 0;
        let applied = 0;

        let moved = 0;
        let loose = 0;
        const texts = paras.map((p) => p.text);
        const looseOpts = (pt) => ({ nameForms: opts.nameForms, op: pt.op === 'replace' ? 'replace' : 'after' });
        for (const pt of patches) {
            let idx = byId.get(pt.pid);
            // 段号是全书连着编的，数字大了 AI 容易写错：段号不在本层时，锚点在本层只有一处能对上就用那一处
            let preHit = null;
            if (idx === undefined) {
                const hits = [];
                if (pt.anchor) {
                    for (let k = 0; k < paras.length && hits.length < 2; k++) {
                        const h = locateAnchor(paras[k].text, pt.anchor);
                        if (h.pos >= 0 || h.reason === '锚点在该段出现多次') hits.push({ k, h });
                    }
                }
                if (hits.length === 1 && hits[0].h.pos >= 0) {
                    idx = hits[0].k;
                    preHit = hits[0].h;
                } else {
                    const lf = !hits.length && pt.anchor ? looseFind(texts, -1, pt.anchor, looseOpts(pt)) : null;
                    if (!lf) {
                        failed.push({ patch: pt, reason: hits.length ? '段号不在本层，锚点在本层也对不上唯一一处' : '段号不在本层' });
                        continue;
                    }
                    idx = lf.k;
                    preHit = { pos: lf.pos, len: lf.len };
                    loose++;
                }
                moved++;
            }
            if (!pt.text && pt.op !== 'replace') {
                failed.push({ patch: pt, reason: '补充内容为空' });
                continue;
            }
            // force：用户在审阅页手动确认过的超长补丁，不再卡字数
            if (pt.text.length > maxChars && !pt.force) {
                failed.push({ patch: pt, reason: `补充内容超过 ${maxChars} 字` });
                continue;
            }
            let src = paras[idx].text;
            if (pt.op === 'para') {
                extraParas[idx].push(wrap(pt.text));
                addedChars += pt.text.length;
                applied++;
                continue;
            }
            let pos;
            let len = 0;
            if (!pt.anchor) {
                if (pt.op === 'replace') {
                    failed.push({ patch: pt, reason: '替换补丁缺少锚点' });
                    continue;
                }
                pos = src.length;
            } else {
                let r = preHit || locateAnchor(src, pt.anchor);
                if (r.pos < 0 && r.reason === '锚点不在该段') {
                    // AI 常把段号标错一两段：本层其他段里只有一处能对上，就用那一处
                    const hits = [];
                    for (let k = 0; k < paras.length && hits.length < 2; k++) {
                        if (k === idx) continue;
                        const h = locateAnchor(paras[k].text, pt.anchor);
                        if (h.pos >= 0 || h.reason === '锚点在该段出现多次') hits.push({ k, h });
                    }
                    if (hits.length === 1 && hits[0].h.pos >= 0) {
                        idx = hits[0].k;
                        src = paras[idx].text;
                        r = hits[0].h;
                        moved++;
                    } else if (hits.length) r = { pos: -1, reason: '锚点不在该段，其他段里也对不上唯一一处' };
                    else {
                        const lf = looseFind(texts, idx, pt.anchor, looseOpts(pt));
                        if (lf) {
                            if (lf.k !== idx) moved++;
                            idx = lf.k;
                            src = paras[idx].text;
                            r = { pos: lf.pos, len: lf.len };
                            loose++;
                        }
                    }
                }
                if (r.pos < 0) {
                    failed.push({ patch: pt, reason: r.reason });
                    continue;
                }
                const alen = r.len === undefined ? pt.anchor.length : r.len;
                if (pt.op === 'after') pos = r.pos + alen;
                else {
                    pos = r.pos;
                    len = alen;
                }
            }
            const overlap = edits[idx].some((e) => (len > 0 ? pos < e.pos + e.len && e.pos < pos + len : e.len > 0 && pos > e.pos && pos < e.pos + e.len));
            if (overlap) {
                failed.push({ patch: pt, reason: '与同段另一条补丁重叠' });
                continue;
            }
            edits[idx].push({ pos, len, insert: wrap(pt.text) });
            addedChars += pt.text.length - len;
            applied++;
        }

        const out = [];
        paras.forEach((p, i) => {
            let t = p.text;
            // 从后往前改，前面的下标不受影响；同一位置按出现顺序
            const list = edits[i].map((e, k) => ({ ...e, k })).sort((a, b) => b.pos - a.pos || b.k - a.k);
            for (const e of list) t = t.slice(0, e.pos) + e.insert + t.slice(e.pos + e.len);
            out.push(t);
            out.push(...extraParas[i]);
        });
        return { paras: out, applied, failed, addedChars, moved, loose };
    }

    // ============================================
    // 称呼
    // ============================================

    /** 主人、少爷、师兄这类身份称谓：谁都可以被这么叫，不是名字，不换成 {{user}}（用户自己在「主角称呼」里填了的除外） */
    const GENERIC_TITLES = new Set(
        ('主人 主人様 主人大人 ご主人様 ご主人 ご主人さま 旦那 旦那様 マスター master 少爷 少主 少东家 公子 小姐 大小姐 老爷 夫人 太太 先生 女士 大人 阁下 殿下 陛下 主上 主公 主君 主子 王爷 将军 ' +
            '皇上 圣上 皇帝 国王 女王 大王 王上 王子 公主 太子 世子 父皇 母后 皇兄 皇弟 王兄 领主 城主 ' +
            '哥 哥哥 大哥 姐 姐姐 大姐 弟 弟弟 妹 妹妹 兄长 兄上 姐上 兄貴 お兄ちゃん お兄様 お姉ちゃん お姉様 兄さん 姉さん 欧尼酱 尼桑 表哥 表姐 表弟 表妹 堂哥 堂姐 堂弟 堂妹 ' +
            '爸 妈 爸爸 妈妈 父亲 母亲 爹 娘 爹爹 娘亲 儿子 女儿 孩子 叔叔 阿姨 伯伯 伯父 伯母 舅舅 姑姑 爷爷 奶奶 外公 外婆 ' +
            '老公 老婆 亲爱的 宝贝 宝宝 相公 夫君 郎君 官人 娘子 爱人 达令 darling あなた 貴方 ' +
            '师父 师傅 师尊 师兄 师姐 师弟 师妹 老师 学长 学姐 前辈 先辈 先輩 学弟 学妹 同学 senpai sensei ' +
            '队长 团长 会长 社长 老板 店长 掌柜 指挥官 提督 博士 医生 教授 教练 校长 班长 部长 组长 课长 主任 经理 总裁 老大 头儿 长官 司令 元帅 警官 同志 ' +
            '宗主 掌门 教主 盟主 族长 村长 道友 施主 恩公 恩人 少侠 大侠 兄台 贤弟 兄弟 哥们 客人 客官 ' +
            '少年 少女 姑娘 小哥 小子 小伙子 年轻人 大叔 大爷 大娘 那人 那家伙 这家伙 他 她 你 您 我 君 お前 主角 男主 女主').split(/\s+/).filter(Boolean)
    );
    // 「小少爷」「我的主人」「主人大人」「好哥哥」：前后加了修饰的身份称谓，还是身份称谓
    const TITLE_PREFIXES = ['我的', '我家', '咱家', '亲爱的', '尊敬的', '这位', '那位', '小', '老', '大', '好', '臭', '傻', '笨'];
    const TITLE_SUFFIXES = ['大人', '殿下', '阁下', '様', '样', 'さま', 'さん', '们', '啊', '呀'];
    function isGenericTitle(a, keep = []) {
        const t = String(a || '').trim();
        if (!t || (keep || []).map((x) => String(x).trim()).includes(t)) return false;
        const has = (x) => !!x && (GENERIC_TITLES.has(x) || GENERIC_TITLES.has(x.toLowerCase()));
        if (has(t)) return true;
        const heads = [t, ...TITLE_PREFIXES.filter((p) => t.startsWith(p) && t.length > p.length).map((p) => t.slice(p.length))];
        for (const h of heads) {
            if (has(h)) return true;
            for (const suf of TITLE_SUFFIXES) if (h.endsWith(suf) && has(h.slice(0, -suf.length))) return true;
        }
        return false;
    }

    function mergeAliases(current, incoming, opts = {}) {
        const black = new Set((opts.blacklist || []).map((x) => String(x).trim()));
        const name = opts.protagonistName || '';
        const out = uniq([...(current || []), ...(incoming || [])]).filter(
            (a) => a && !black.has(a) && a.length <= 12 && a !== opts.target && (a === name || !isGenericTitle(a, opts.keep))
        );
        if (name && !out.includes(name)) out.unshift(name);
        return out;
    }

    /**
     * 名字后面的敬称、昵称后缀：「文雄君」换成「{{user}}君」，不是整个换成 {{user}}。
     * 只认名字 + 这些后缀的写法；「路公子」这种本身就是称呼的不拆。
     */
    const NAME_SUFFIXES = ['君', '酱', '桑', 'さん', 'くん', 'ちゃん', 'たん', '様', '样', '殿', '氏', '同学', '同學', '前辈', '学长', '学姐', '欧尼酱', '哥哥', '姐姐', '哥', '姐'];
    function aliasReplacement(alias, target, aliases = []) {
        const a = String(alias || '');
        for (const suf of NAME_SUFFIXES.slice().sort((x, y) => y.length - x.length)) {
            if (a.length > suf.length && a.endsWith(suf)) {
                const base = a.slice(0, -suf.length);
                // 「哥」「姐」这种只在前面确实是主角名字（或称呼）时才拆，免得「大哥」「表姐」被拆成「{{user}}哥」
                if ((suf === '哥' || suf === '姐') && base !== target && !(aliases || []).includes(base)) continue;
                return target + suf;
            }
        }
        return target;
    }

    /**
     * 换主角称呼的函数：称呼清单、要保护的名字只整理一次，正则只编一次。
     * 表格几千个格子、世界书几百条要逐个换的地方用它；每个格子都重新整理一遍的话，几十层后光换称呼就要卡上一两秒。
     * 长的先换，避免「阿诺斯·沃勒迪戈」被「阿诺斯」先截掉一半
     */
    function aliasApplier(aliases, target, protect = []) {
        // 本身已经含着替换目标的称呼（「{{user}}哥」）不用再换：换了会把后面的字吞掉（「{{user}}哥哥」变「{{user}}哥」）
        const list = uniq(aliases || []).filter((a) => a && a !== target && !a.includes(target)).sort((a, b) => b.length - a.length);
        if (!list.length || !target) return (text) => text;
        // 别人的名字里正好含着主角的称呼（「张三丰」里有「张三」）：先把别人的名字整个保护起来，换完再放回去
        const guard = uniq(protect || [])
            .filter((n) => n && !list.includes(n) && list.some((a) => n.length > a.length && n.includes(a)))
            .sort((a, b) => b.length - a.length);
        const guardRe = guard.length ? new RegExp(guard.map(escapeRegExp).join('|'), 'g') : null;
        const re = new RegExp(list.map(escapeRegExp).join('|'), 'g');
        return (text) => {
            if (!text) return text;
            let out = String(text);
            const held = [];
            if (guardRe) {
                out = out.replace(guardRe, (m) => {
                    held.push(m);
                    return `\uE010${held.length - 1}\uE011`;
                });
            }
            out = out.replace(re, (m) => aliasReplacement(m, target, list));
            return held.length ? out.replace(/\uE010(\d+)\uE011/g, (_, k) => held[Number(k)]) : out;
        };
    }

    function applyAliases(text, aliases, target, protect = []) {
        return aliasApplier(aliases, target, protect)(text);
    }

    /** 世界书「角色」里别人的名字和别称：程序换主角称呼时用来防误换 */
    function otherCharacterNames(state, aliases, hero) {
        const mine = new Set(aliases || []);
        // 主角是谁：手填的原名优先，没填才用 AI 认出来的
        const me = String(hero || '').trim() || protagonistOfState(state);
        const out = [];
        for (const [cat, items] of Object.entries((state && state.worldbook) || {})) {
            if (!/角色|人物/.test(cat)) continue;
            for (const [name, e] of Object.entries(items || {})) {
                const ks = [name, ...((e && e.关键词) || [])].map((k) => String(k || '').trim()).filter(Boolean);
                // 主角自己的条目跳过
                if (me && ks.some((k) => mine.has(k)) && ks.some((k) => k === me)) continue;
                out.push(...ks.filter((k) => !mine.has(k)));
            }
        }
        return uniq(out);
    }
    function protagonistOfState(state) {
        return String((state && state.protagonist) || '').trim();
    }

    function aliasTargetOf(settings) {
        if (settings.useUserMacro) return '{{user}}';
        if (settings.aliasMode === 'custom') return settings.aliasTarget || '{{user}}';
        if (settings.aliasMode === 'persona') return settings.personaName || '{{user}}';
        return '{{user}}';
    }

    // ============================================
    // 世界书
    // ============================================

    function selectRelevantEntries(wb, text, budgetChars) {
        const hits = [];
        for (const [category, items] of Object.entries(wb || {})) {
            for (const [name, entry] of Object.entries(items || {})) {
                const keys = uniq([name, ...(entry.关键词 || [])]);
                let count = 0;
                for (const k of keys) {
                    if (k.length < 2) continue;
                    let pos = text.indexOf(k);
                    while (pos >= 0 && count < 50) {
                        count++;
                        pos = text.indexOf(k, pos + k.length);
                    }
                }
                if (count > 0) hits.push({ category, name, entry, count });
            }
        }
        hits.sort((a, b) => b.count - a.count);
        const out = [];
        let used = 0;
        const budget = Number(budgetChars) || DEFAULT_SETTINGS.worldbookContextChars;
        for (const h of hits) {
            const size = String(h.entry.内容 || '').length + 40;
            if (used + size > budget && out.length) continue;
            out.push(h);
            used += size;
        }
        return out;
    }

    /**
     * 发给 AI 的「相关世界书条目」：按正文挑出来的条目带全文；整条替换模式下再列出其他已有条目的名字，
     * 告诉 AI 这些没给旧内容的条目这次不要输出（输出了也不会用，免得只写一部分把旧内容冲掉）。
     * 返回 { text, names }，names 是带了全文的条目（"分类/名称"），合并时只有这些可以整条替换。
     */
    function worldbookContext(wb, text, settings) {
        const rel = selectRelevantEntries(wb || {}, text, settings.worldbookContextChars);
        const names = rel.map((x) => `${x.category}/${x.name}`);
        const parts = [];
        if (rel.length) parts.push(`## 相关世界书条目（已有内容）\n` + rel.map((x) => `### ${x.category} / ${x.name}\n关键词：${(x.entry.关键词 || []).join('、')}\n${x.entry.内容}`).join('\n\n'));
        if (settings.wbUpdateMode !== 'auto') {
            const shown = new Set(names);
            const others = [];
            for (const [cat, items] of Object.entries(wb || {})) for (const n of Object.keys(items || {})) if (!shown.has(`${cat}/${n}`)) others.push(`${cat}/${n}`);
            if (others.length)
                parts.push(
                    `## 其他已有条目（这次没给内容）\n${others.slice(0, 300).join('、')}${others.length > 300 ? ` 等 ${others.length} 条` : ''}\n- 这些条目只给了名字，没给旧内容。本层没有它们的新信息就不要输出。\n- 本层有某一条的新信息（比如知道了真名、身份或关系变了）时，可以输出这一条："写法" 写 "新信息"，"内容" 只写本层得到的新信息，不用写完整，程序会另外把它和旧内容合并成完整的一条。条目名照抄；要改名（比如知道了真名）就写新名字，并在 "关键词" 里写上旧条目名。\n- 不要换个名字或关键词重新建一条同样的。`,
                );
        }
        return { text: parts.join('\n\n'), names };
    }

    /**
     * 找同一个条目：名字一样，或者一边的名字在另一边的关键词里（别称、译名）。
     * 只是共用一个关键词不算：「XX（粉发）」「XX（白发）」都带「XX」这种泛称，合起来就串了。
     */
    function findEntryByKey(wb, category, name, keys) {
        const items = wb[category] || {};
        if (items[name]) return name;
        const want = new Set([name, ...(keys || [])].map((k) => String(k).trim()).filter(Boolean));
        for (const [n, e] of Object.entries(items)) {
            if (want.has(n)) return n;
            if ((e.关键词 || []).some((k) => String(k).trim() === name)) return n;
        }
        return null;
    }

    /**
     * 合并 AI 给的世界书增量。
     * providedNames：本次请求里提供给 AI 的条目（"分类/名称"），这些条目 AI 已经看过全文，
     * 输出的是完整新内容，直接替换；没看过的条目只能追加，免得覆盖掉旧信息。
     */
    /**
     * 提示词构成：本模块拼的部分按「## 小节」分开计字，预设部分 = 完整消息总字数 - 本模块部分。
     * 另外找出完整消息里重复出现的大段（200 字以上的段落出现两次以上），看是不是重复发了。
     * 返回 { total, parts: [{name, chars}]（按字数从多到少）, promptCopies, repeats: [{text, count}] }
     */
    function promptBreakdown(prompt, request) {
        const msgs = Array.isArray(request) ? request : [];
        const full = msgs.map((m) => String(m.content || '')).join('\n\n');
        const p = String(prompt || '');
        const total = msgs.length ? msgs.reduce((n, m) => n + String(m.content || '').length, 0) : p.length;
        const parts = [];
        if (p) {
            const sections = p.split(/\n\n(?=## )/);
            for (const sec of sections) {
                const head = /^## ([^\n（(]+)/.exec(sec);
                const name = head ? head[1].trim() : '任务说明';
                const hit = parts.find((x) => x.name === name);
                if (hit) hit.chars += sec.length;
                else parts.push({ name, chars: sec.length });
            }
        }
        const promptCopies = p && msgs.length ? full.split(p).length - 1 : p ? 1 : 0;
        const moduleChars = p.length * Math.max(promptCopies, 1);
        if (msgs.length && total > moduleChars) parts.push({ name: '酒馆预设和其他消息', chars: total - moduleChars });
        parts.sort((a, b) => b.chars - a.chars);
        const counts = new Map();
        for (const para of full.split(/\n\s*\n/)) {
            const t = para.trim();
            if (t.length >= 200) counts.set(t, (counts.get(t) || 0) + 1);
        }
        const repeats = [...counts.entries()].filter(([, n]) => n > 1).map(([text, count]) => ({ text, count })).sort((a, b) => b.text.length * b.count - a.text.length * a.count);
        return { total, parts, promptCopies, repeats };
    }

    // 开头写了这些字的，当成 AI 只写了新信息（「本层新信息：」「新增：」……）
    const ONLY_NEW_RE = /^#*\s*[^\n]{0,12}(追加|补充|新增|新信息|新内容)/;

    /** 整条替换模式下判「AI 只写了新信息」：写法标了新信息、开头写了追加/新增/新信息，或者不到旧内容一半长 */
    function looksLikeOnlyNew(content, oldContent, item) {
        const c = String(content || '').trim();
        if (item && String(item.写法 || '').includes('新信息')) return true;
        return ONLY_NEW_RE.test(c) || c.length < String(oldContent || '').length * 0.5;
    }

    /** AI 只回了「追加」那一段：比旧内容短一大截，或者以追加、补充、新增开头 */
    function isPartialWbUpdate(content, oldContent) {
        const c = String(content || '').trim();
        return c.length < String(oldContent || '').length * 0.6 || /^#*\s*[^\n]{0,12}(追加|补充|新增)/.test(c);
    }

    function mergeWorldbook(wb, delta, opts = {}) {
        // 不整本深拷贝：只拷贝这次动到的分类和条目，没动的和传进来的共用同一份（传进来的那本不会被改）。
        // 以前每层整本拷贝一次，几百层的书光世界书的历史状态就要占几百 MB 内存。
        // 所以拿到结果的人不能原地改它，要改先自己 clone 一份
        const out = { ...(wb || {}) };
        const ownCats = new Set();
        const ownEntries = new Set();
        const catOf = (category) => {
            if (!ownCats.has(category)) {
                out[category] = { ...(out[category] || {}) };
                ownCats.add(category);
            }
            return out[category];
        };
        const provided = opts.providedNames || new Set();
        const allowed = opts.categories ? new Set(opts.categories) : null;
        const log = [];
        for (const [category, items] of Object.entries(delta || {})) {
            if (!items || typeof items !== 'object' || Array.isArray(items)) continue;
            if (allowed && !allowed.has(category)) {
                log.push({ type: 'skip', category, reason: '分类未启用' });
                continue;
            }
            catOf(category);
            for (const [rawName, item] of Object.entries(items)) {
                if (!item || typeof item !== 'object') continue;
                const name = String(rawName).trim();
                const keys = uniq(Array.isArray(item.关键词) ? item.关键词 : item.关键词 ? [item.关键词] : []);
                const content = String(item.内容 || '').trim();
                if (!name || !content) continue;
                const existing = findEntryByKey(out, category, name, keys);
                const role = String(item.定位 || '').trim();
                if (!existing) {
                    const fresh = { 关键词: uniq([name, ...keys]), 内容: content };
                    if (role) fresh.定位 = role;
                    out[category][name] = fresh;
                    ownEntries.add(fresh);
                    log.push({ type: 'add', category, name });
                    continue;
                }
                let e = out[category][existing];
                if (!ownEntries.has(e)) {
                    e = { ...e };
                    out[category][existing] = e;
                    ownEntries.add(e);
                }
                e.关键词 = uniq([...(e.关键词 || []), name, ...keys]);
                if (role) e.定位 = role;
                // 旧内容发给过 AI，按理回的是改好的完整版，整条替换；
                // 但 AI 常常只写「追加」那一段，比旧内容短一大截时当补充接在后面，免得旧信息丢掉
                // replaceOnly：一律整条替换，不接在后面（用户要求世界书不能一段段叠）
                const shown = provided.has(`${category}/${existing}`);
                let replaced = false;
                if (opts.replaceOnly) {
                    // 合并旧条目的小请求失败了：先把新信息接在后面，之后哪一层把全文发给 AI、它回完整一条时再整条替换
                    // 合并过的直接整条替换；看过全文却开头写了「本层新增」、又没合并过的（比如 1.5.60 以前跑的层），接在后面，免得把旧内容冲掉
                    // 这里只认开头明写了追加/补充/新增的：短的完整版照样整条替换（用户要求世界书不能一段段叠）
                    if (item._append || (shown && !item._merged && (String(item.写法 || '').includes('新信息') || ONLY_NEW_RE.test(content)))) {
                        if (!e.内容.includes(content)) {
                            e.内容 = `${e.内容}\n\n${content}`;
                            log.push({ type: 'append', category, name: existing });
                        }
                    } else if (!shown) log.push({ type: 'skip', category, name: existing, reason: '没给 AI 旧内容' });
                    else {
                        replaced = true;
                        if (e.内容 !== content) {
                            e.内容 = content;
                            log.push({ type: 'replace', category, name: existing });
                        }
                    }
                } else if (shown && !isPartialWbUpdate(content, e.内容)) {
                    replaced = true;
                    e.内容 = content;
                    log.push({ type: 'replace', category, name: existing });
                } else if (!e.内容.includes(content)) {
                    e.内容 = `${e.内容}\n\n${content}`;
                    log.push({ type: 'append', category, name: existing });
                }
                // AI 看过旧条目、回了完整新版，换了条目名并把旧条目名写进关键词（比如知道了真名）：改名，旧名留在关键词里，条目位置不变
                // 只用别称当条目名、关键词里没写旧名的，当成同一条，不改名
                // 没给 AI 旧内容的条目也允许改名（内容不动）：改名后关键词里有新名字，后面的层能按新名字把它挑出来带全文
                if ((replaced || (opts.replaceOnly && !shown)) && existing !== name && keys.includes(existing) && !out[category][name]) {
                    out[category] = Object.fromEntries(Object.entries(out[category]).map(([n, v]) => [n === existing ? name : n, v]));
                    log.push({ type: 'rename', category, from: existing, name });
                }
            }
        }
        return { worldbook: out, log };
    }

    /** 关键词：数组，或者用逗号、顿号、换行隔开的一串 */
    function splitKeys(v) {
        const list = Array.isArray(v) ? v : String(v || '').split(/[\n,，、;；]/);
        return uniq(list.map((x) => String(x || '').trim()).filter(Boolean));
    }

    /** 删掉条目里的标签段：<thinking>…</thinking> 整段删，落单的 <tag> </tag> 也删 */
    function stripTagBlocks(text, tags) {
        let out = String(text || '');
        for (const t of tags || []) {
            const n = escapeRegExp(String(t).trim());
            if (!n) continue;
            out = out.replace(new RegExp(`<${n}(?:\\s[^>]*)?>[\\s\\S]*?</${n}>`, 'gi'), '').replace(new RegExp(`</?${n}(?:\\s[^>]*)?>`, 'gi'), '');
        }
        return out.replace(/\n{3,}/g, '\n\n').trim();
    }

    function makeWorldEntry(uid, fields) {
        return {
            uid,
            key: fields.key || [],
            keysecondary: [],
            comment: fields.comment || '',
            content: fields.content || '',
            constant: !!fields.constant,
            vectorized: false,
            selective: !fields.constant,
            selectiveLogic: 0,
            addMemo: true,
            order: fields.order ?? 100,
            position: fields.position ?? 0,
            disable: false,
            ignoreBudget: false,
            excludeRecursion: true,
            preventRecursion: true,
            matchPersonaDescription: false,
            matchCharacterDescription: false,
            matchCharacterPersonality: false,
            matchCharacterDepthPrompt: false,
            matchScenario: false,
            matchCreatorNotes: false,
            delayUntilRecursion: false,
            probability: 100,
            useProbability: true,
            depth: fields.depth ?? 4,
            outletName: '',
            group: fields.group || '',
            groupOverride: false,
            groupWeight: 100,
            scanDepth: null,
            caseSensitive: null,
            matchWholeWords: null,
            useGroupScoring: null,
            automationId: '',
            role: null,
            sticky: 0,
            cooldown: 0,
            delay: 0,
            triggers: [],
            displayIndex: uid,
        };
    }

    /**
     * 词语替换规则：每行「原词 → 新词」（也可以写 ->），新词留空就是删掉；原词写成 /正则/flags 按正则替换。
     */
    function parseWordReplace(text) {
        const rules = [];
        for (const line of String(text || '').split('\n')) {
            const m = /^(.*?)\s*(?:→|->)\s*(.*)$/.exec(line.trim());
            if (!m || !m[1]) continue;
            const from = m[1].trim();
            const re = /^\/(.+)\/([a-z]*)$/.exec(from);
            try {
                rules.push({ re: re ? new RegExp(re[1], re[2].includes('g') ? re[2] : re[2] + 'g') : new RegExp(escapeRegExp(from), 'g'), to: m[2] });
            } catch (e) {
                /* 正则写错的跳过 */
            }
        }
        return rules;
    }

    /** 「立即应用」能分开选的几处 */
    const REPLACE_SCOPES = ['标题', '正文', '摘要', '世界书', '表格'];

    function applyWordReplace(text, rules) {
        let t = String(text ?? '');
        for (const r of rules || []) t = t.replace(r.re, r.to);
        return t;
    }

    /** 导出时按文字直接替换的规则；交给 AI 替换时导出不再换，免得单字称呼之类被误换 */
    function textReplaceRules(settings) {
        return (settings.wordReplaceMode || 'ai') === 'text' ? parseWordReplace(settings.wordReplace) : [];
    }

    /** 交给 AI 替换时写进提示词的规则行 */
    function aiReplaceLines(s) {
        if ((s.wordReplaceMode || 'ai') !== 'ai') return [];
        return String(s.wordReplace || '')
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => parseWordReplace(l).length)
            .map((l) => {
                const m = /^(.*?)\s*(?:→|->)\s*(.*)$/.exec(l);
                return `${m[1].trim()} → ${m[2].trim() || '（删掉）'}`;
            });
    }

    /** 易混称呼：单字的，或者用户列出来的（别的角色也会这么叫的） */
    function ambiguousAliasList(s) {
        return String(s.aliasAmbiguous || '')
            .split(/[\n,，、]/)
            .map((x) => x.trim())
            .filter(Boolean);
    }
    /**
     * 程序只直接换主角的全名（以及包含全名的写法，如「张三君」）；昵称、外号、尊称一律算易混，交给 AI 看语境。
     * 「张哥」这种称呼今天指主角，明天可能来个新人物也叫「张哥」，程序分不出来。
     * 单字的、用户列出来的也算易混（全名本身被列进去时同样交给 AI）。
     */
    function isAmbiguousAlias(a, s, state) {
        const t = String(a || '').trim();
        if ([...t].length <= 1 || ambiguousAliasList(s).includes(t)) return true;
        const name = protagonistOf(s, state);
        if (!name || [...name].length <= 1) return true;
        return !t.includes(name);
    }
    /** mixed 模式下交给 AI 判断的那几个称呼 */
    function aiAliasesOf(s, state) {
        const target = aliasTargetOf(s);
        const name = protagonistOf(s, state);
        const black = new Set((s.aliasBlacklist || []).map((x) => String(x).trim()));
        const all = uniq([name, ...((state && state.aliases) || []).filter((a) => a === name || !isGenericTitle(a, s.protagonistAliases)), ...ambiguousAliasList(s)]).filter(
            (a) => a && a !== target && !black.has(a)
        );
        return all.filter((a) => isAmbiguousAlias(a, s, state));
    }
    /** 这一层要不要让 AI 把主角写成 {{user}}：ai 一律要；mixed 只有存在易混称呼时才要 */
    function aiUserName(s, state, tr) {
        const mode = s.aliasReplaceBy || 'mixed';
        if (mode === 'ai') return true;
        if (mode === 'text') return false;
        // 翻译层整篇都是 AI 写的，让它按语境全换不多花钱，还比程序硬换准
        if (tr) return true;
        return aiAliasesOf(s, state).length > 0;
    }

    /** 告诉 AI 哪些称呼照原样留着：身份称谓 + 用户的「不要替换的称呼」 */
    function keepTitlesLine(s) {
        const black = uniq((s.aliasBlacklist || []).map((x) => String(x).trim()).filter(Boolean));
        return `- 「主人」「少爷」「大人」「师兄」「哥哥」「老师」「殿下」这类身份称谓、亲属称呼不是名字，即使指的是主角也照原样保留，不要换成 ${aliasTargetOf(s)}（例如「主人，早上好」不能改成「${aliasTargetOf(s)}，早上好」）${
            black.length ? `\n- 用户指定这些称呼不换，照原样保留：${black.map((a) => `「${a}」`).join('、')}` : ''
        }`;
    }

    function buildUserNameSection(s, state, tr) {
        if (!aiUserName(s, state, tr)) return '';
        const target = aliasTargetOf(s);
        const name = protagonistOf(s, state);
        if ((s.aliasReplaceBy || 'mixed') === 'mixed' && !tr) {
            // 全名这类不会认错的由程序导出时换，这里只交代容易认错的几个，补丁只为它们写
            const amb = aiAliasesOf(s, state);
            return `## 主角的易混称呼写成 ${target}（用户的硬性要求，必须执行）
- 主角${name ? `「${name}」` : ''}的这几个称呼（昵称、外号、尊称）可能别人也会被这么叫：${amb.map((a) => `「${a}」`).join('、')}。只在它们确实指主角时换成 ${target}；别的角色恰好也用这个字、这个称呼时不换
- 主角的全名不用你换，程序导出时会统一处理，不要为全名写补丁或改动
- 称呼带敬称、后缀时保留后缀，只把名字部分换掉：例如「文雄君」→「${target}君」，「小雪酱」→「${target}酱」，「春日同学」→「${target}同学」；不能把「君」「酱」「同学」一起换掉
${keepTitlesLine(s)}
${tr ? '' : `- 原文里确实指主角的这几个称呼，用「=」补丁换成 ${target}：锚点从原文复制包含它的一小段，一段里出现几次就写几条，锚点互不重叠；不指主角的不写补丁
`}- <称呼> 里照常写原文里指主角的称呼（原来的写法），<主角> 里写主角原来的名字`;
        }
        const who = name ? `主角「${name}」（已知称呼：${uniq([name, ...((state && state.aliases) || []).filter((a) => !isGenericTitle(a, s.protagonistAliases))]).filter((a) => a !== target).join('、')}）` : '主角（按上面「主角」一节认出来的那个人）';
        return `## 主角在输出里写成 ${target}（用户的硬性要求，必须执行）
- ${who}在${tr ? '译文' : '你写的补丁、补充内容'}、标题、摘要、世界书、表格里，凡是指主角的名字、姓、名、单字昵称、专属外号，一律写成 ${target}
${keepTitlesLine(s)}
- 称呼带后缀、敬称时保留后缀，只把名字部分换掉：例如「真君」「真くん」→「${target}君」，「春日同学」→「${target}同学」；不能把「君」「酱」「同学」一起换掉
- 按语境判断：只换真正指主角的地方；别的角色恰好用同一个字、同一个名字时（例如另一个人也叫「真」），那个人不换，照常写他的名字
- 不要以「原文就是这个名字」「保持原文设定」为理由不换；第一人称的「我」不用换
${tr ? '' : `- 原文里指主角的名字和称呼，用「=」补丁换成 ${target}：锚点从原文复制包含名字的一小段，替换内容写换好之后的这段；一段里出现几次就写几条，锚点互不重叠
`}- <称呼> 里照常写原文里指主角的称呼（原来的写法），<主角> 里写主角原来的名字`;
    }

    function buildWordReplaceSection(s, tr) {
        const lines = aiReplaceLines(s);
        if (!lines.length) return '';
        return `## 名称和称呼替换（用户的硬性要求，必须执行）
用户要求把左边的写法换成右边的（/…/ 是正则写法）：
${lines.map((l) => '- ' + l).join('\n')}
- 这是用户有意的改动，不是翻译或原文问题：不要以「原文就是这个名字」「保持原文设定」「和别的角色同名」为理由不换
- 优先级高于原文写法、术语表、已有世界书条目和前面的层：那些地方还是旧写法时，本层一律改用右边的新写法（世界书、表格里也写新写法）
- 按语境替换：只换真正指规则里那个人、那个东西的地方；原文里别的角色恰好用同一个字或同一个名字时，那个角色不换；原词只是别的词的一部分时也不换
- 换名字后，别人对他的称呼（单字、昵称、尊称、敬称等）也按新名字自然地改过来
${tr ? '- 翻译时直接译成新的写法，原文里的旧名字不要出现在译文里' : '- 原文里出现要换的词的地方，用「=」补丁改：锚点从原文复制包含原词的一小段，替换内容写换好之后的这段；一段里出现几次就写几条，锚点互不重叠；补充内容里直接用新的写法'}`;
    }

    /**
     * 列出一段文字里每条规则换掉的地方（按规则顺序依次替换，和 applyWordReplace 结果一致）。
     * 每处给前后 ctx 个字：{ rule, from, to, before, after }，before/after 是替换前后的片段。
     */
    function findWordReplaceHits(text, rules, ctx = 15) {
        const hits = [];
        let t = String(text ?? '');
        (rules || []).forEach((r, ri) => {
            const re = new RegExp(r.re.source, r.re.flags);
            let m;
            const found = [];
            while ((m = re.exec(t))) {
                if (!m[0]) {
                    re.lastIndex++;
                    continue;
                }
                found.push({ at: m.index, match: m[0], to: m[0].replace(new RegExp(r.re.source, r.re.flags.replace('g', '')), r.to) });
            }
            for (const f of found) {
                const pre = (f.at > ctx ? '…' : '') + t.slice(Math.max(0, f.at - ctx), f.at);
                const end = f.at + f.match.length;
                const post = t.slice(end, end + ctx) + (end + ctx < t.length ? '…' : '');
                hits.push({ rule: ri, from: f.match, to: f.to, pre, post });
            }
            t = t.replace(r.re, r.to);
        });
        return hits;
    }

    /**
     * 转成酒馆世界书文件格式（{entries: {uid: entry}}），称呼替换在这里做。
     * 条目注释沿用「TXT转世界书」的「分类 - 名称」，两边导出的条目可以混用。
     */
    function worldbookToST(wb, opts = {}) {
        const cats = normalizeCategories(opts.categories || DEFAULT_WORLDBOOK_CATEGORIES);
        const catOf = (c) => cats.find((x) => x.name === c) || normalizeCategory({ name: c });
        const conv = (s) => applyWordReplace(opts.aliases ? applyAliases(s, opts.aliases, opts.target) : s, opts.replace);
        const entries = {};
        let uid = 0;
        for (const [category, items] of Object.entries(wb || {})) {
            // 位置、深度、顺序按分类设置走，和 TXT转世界书导出一致：position 4 是按深度插入
            const cat = catOf(category);
            let k = 0;
            for (const [name, item] of Object.entries(items || {})) {
                const shown = conv(name);
                // 单条设置（整理世界书里改的）优先于分类设置
                const c = item._cfg || {};
                entries[uid] = makeWorldEntry(uid, {
                    key: uniq((item.关键词 || []).map(conv)),
                    comment: `${category} - ${shown}`,
                    content: conv(item.内容 || ''),
                    constant: c.constant ?? cat.constant,
                    group: `${category}_${shown}`,
                    position: c.position ?? cat.defaultPosition,
                    depth: c.depth ?? cat.defaultDepth,
                    order: c.order ?? (cat.autoIncrementOrder ? cat.defaultOrder + k : cat.defaultOrder),
                });
                if (c.disable) entries[uid].disable = true;
                uid++;
                k++;
            }
        }
        // 默认条目：用户固定要加的，原样放进去（和 TXT 转世界书的「默认世界书条目」一样）
        for (const d of opts.defaultEntries || []) {
            if (!d || !String(d.name || '').trim() || !String(d.content || '').trim()) continue;
            const category = String(d.category || '默认').trim() || '默认';
            const name = conv(String(d.name).trim());
            entries[uid] = makeWorldEntry(uid, {
                key: uniq(splitKeys(d.keys).map(conv)),
                comment: `${category} - ${name}`,
                content: conv(String(d.content)),
                constant: !!d.constant,
                group: `${category}_${name}`,
                position: finiteInt(d.position, 0),
                depth: finiteInt(d.depth, 4),
                order: finiteInt(d.order, 100, Number.MIN_SAFE_INTEGER),
            });
            uid++;
        }
        const plot = opts.plot || {};
        let pk = 0;
        for (const p of opts.plotEntries || []) {
            entries[uid] = makeWorldEntry(uid, {
                key: uniq((p.keys || []).map(conv)),
                comment: `剧情 - ${conv(p.title)}`,
                content: conv(p.content),
                constant: false,
                position: finiteInt(plot.position, 0),
                depth: finiteInt(plot.depth, 4),
                order: finiteInt(plot.order, 50, Number.MIN_SAFE_INTEGER) + (plot.autoIncrement ? pk : 0),
            });
            uid++;
            pk++;
        }
        return { entries };
    }

    // ============================================
    // 记忆表格（st-memory-enhancement）
    // ============================================

    /**
     * 读取表格插件导出的模板。支持：完整设置导出（tableStructure）、
     * 纯数组、{tables: [...]}。只保留启用的表，按插件的规则重新编号。
     */
    function parseTableTemplate(json) {
        let list = null;
        if (Array.isArray(json)) list = json;
        else if (json && Array.isArray(json.tableStructure)) list = json.tableStructure;
        else if (json && Array.isArray(json.tables)) list = json.tables;
        if (!list) throw new Error('不是记忆表格模板（找不到 tableStructure）');
        // 记忆插件 ext_getAllTables() 的结果：{name, data: [表头, ...行]}
        list = list.map((t) => (t && !Array.isArray(t.columns) && Array.isArray(t.data) && Array.isArray(t.data[0]) ? { tableName: t.name, columns: t.data[0] } : t));
        const tables = list
            .filter((t) => t && t.enable !== false && Array.isArray(t.columns) && t.columns.some((c) => c))
            .map((t, i) => ({
                index: i,
                name: String(t.tableName || t.name || `表${i}`),
                columns: t.columns.map((c) => String(c ?? '')),
                note: t.note || '',
                initNode: t.initNode || '',
                insertNode: t.insertNode || '',
                updateNode: t.updateNode || '',
                deleteNode: t.deleteNode || '',
            }));
        return { tables };
    }

    function createTableState(template) {
        return { template, rows: template.tables.map(() => []) };
    }

    function cleanCell(v) {
        return String(v ?? '')
            .replace(/[\r\n]+/g, ' ')
            .replace(/,/g, '，')
            .replace(/["“”]/g, '')
            // 反斜杠在 <tableEdit> 指令里会把后面的引号转义掉，换成全角
            .replace(/\\/g, '＼')
            .replace(/-{2,}/g, '—')
            .trim();
    }

    // 记忆表格 v2 的名字格写成「主名|外号1|外号2」：找行时按主名比，外号只在恰好对上一行时用（和 v2 插件一致）
    const NAME_PARTS = /[|｜]/;
    const nameKey = (v) => String(v ?? '').replace(/\s+/g, '').toLowerCase();
    const nameParts = (v) => String(v ?? '').split(NAME_PARTS).map((x) => x.trim()).filter(Boolean);

    /**
     * 主角在表格里的几种写法算同一个人：原名、{{user}}、<user>、替换成的名字、酒馆用户名。
     * AI 这一层写「{{user}}」、下一层写原名是常事，不认成同一个人的话主角会变成两行，各记一半。
     * 返回的函数把 nameKey 处理过的名字换成比对用的写法。
     */
    const USER_MACRO = /^(?:\{\{user\}\}|<user>)$/;
    function heroNameCanon(forms) {
        const set = new Set((forms || []).map(nameKey).filter(Boolean));
        return (k) => (k && (set.has(k) || USER_MACRO.test(k)) ? '\u0000主角' : k);
    }
    const sameAsIs = (k) => k;

    /** 按第一列找行：主名相同优先，其次外号恰好对上一行；找不到返回 -1。canon：见 heroNameCanon */
    function findRowByKey(rows, key, canon = sameAsIs) {
        const k = canon(nameKey(nameParts(key)[0]));
        if (!k) return -1;
        const i = rows.findIndex((r) => canon(nameKey(nameParts(r[0])[0])) === k);
        if (i >= 0) return i;
        const hits = [];
        rows.forEach((r, ri) => {
            if (nameParts(r[0]).slice(1).some((a) => canon(nameKey(a)) === k)) hits.push(ri);
        });
        return hits.length === 1 ? hits[0] : -1;
    }

    /** 第一列是 key 的所有行（多行表里同一个人的那几行）。只靠外号对上时，带上那个人的全部行 */
    function rowsByKey(rows, key, canon = sameAsIs) {
        const pick = (k) => rows.reduce((out, r, ri) => (canon(nameKey(nameParts(r[0])[0])) === k ? out.concat(ri) : out), []);
        const k = canon(nameKey(nameParts(key)[0]));
        if (!k) return [];
        const main = pick(k);
        if (main.length) return main;
        const i = findRowByKey(rows, key, canon);
        return i >= 0 ? pick(canon(nameKey(nameParts(rows[i][0])[0]))) : [];
    }

    /** 列名看着像「名字」的列（角色名、物品名、Name）：这一列的值可以用来认是哪一行 */
    const NAME_COLUMN = /名|name/i;

    /**
     * 「多行表」设置里有没有这张表：每行写「表名」或「表名：列名」。
     * 返回用来区分各行的列号（没写列名时取第一个带「名」字的列，再没有就取第二列）；不是多行表返回 -1。
     */
    function multiRowIdCol(tb, roles) {
        for (const line of (roles && roles.multiRow) || []) {
            const s = String(line || '').trim();
            let col = '';
            if (s !== tb.name) {
                const m = s.match(/^(.+?)\s*[：:]\s*([^：:]+)$/);
                if (!m || m[1].trim() !== tb.name) continue;
                col = m[2].trim();
            }
            const others = (fn) => tb.columns.findIndex((c, k) => k > 0 && c && fn(String(c)));
            let ci = col ? others((c) => c === col) : -1;
            if (ci < 0 && col) ci = others((c) => c.includes(col) || col.includes(c));
            if (ci < 0) ci = others((c) => NAME_COLUMN.test(c));
            if (ci < 0 && tb.columns.length > 1) ci = 1;
            return ci;
        }
        return -1;
    }

    function tablesForPrompt(state, text, settings) {
        const t = state.tables;
        if (!t) return '（无）';
        const roles = { ...DEFAULT_TABLE_ROLES, ...(settings.tableRoles || {}) };
        const maxRows = Number(settings.tableContextRows) || 30;
        // 行的主键（比如「佐仓花恋」）在原文里可能是别的写法：翻译时原文是外文，平时也有称呼、外号。
        // 用术语表的原文写法、同名世界书条目的关键词、主角的称呼一起去找，免得本层明明出场却没带上这一行，AI 又插一行重复的
        const memo = new Map();
        const hero = protagonistOf(settings, state);
        const isHero = heroNameCanon([hero, aliasTargetOf(settings), settings.personaName]);
        const namesFor = (key) => {
            if (memo.has(key)) return memo.get(key);
            const out = nameParts(key);
            const main = out[0] || key;
            for (const g of state.glossary || []) if (g && g.target === main && g.source) out.push(g.source);
            for (const items of Object.values(state.worldbook || {})) {
                for (const [n, e] of Object.entries(items || {})) {
                    const ks = (e && e.关键词) || [];
                    if (n === main || ks.includes(main)) out.push(n, ...ks);
                }
            }
            // 主角那一行可能写成 {{user}}、<user> 或用户名：原文里不会有这些字，按原名和称呼去找
            if (isHero(nameKey(main)) !== nameKey(main)) out.push(hero, ...(state.aliases || []));
            const res = uniq(out.map((x) => String(x || '').trim()).filter((x) => x.length >= 2));
            memo.set(key, res);
            return res;
        };
        const lines = [];
        t.template.tables.forEach((tb, i) => {
            if (tb.name === roles.summaryTable) {
                lines.push(`[${tb.name}] 已有 ${t.rows[i].length} 行（不需要输出）`);
                return;
            }
            let rows = t.rows[i];
            if (roles.appendOnly.includes(tb.name)) rows = rows.slice(-5);
            else if (settings.tableContextAll) rows = rows.slice();
            else if (!roles.singleRow.includes(tb.name)) rows = rows.filter((r) => r[0] && namesFor(r[0]).some((n) => text.includes(n))).slice(0, maxRows);
            lines.push(`[${tb.name}] ${tb.columns.join(',')}`);
            if (!rows.length) lines.push('（无相关行）');
            for (const r of rows) lines.push(r.join(','));
        });
        return lines.join('\n');
    }

    function normalizeOpName(op) {
        const s = String(op || '').trim().toLowerCase();
        if (['删除', 'delete', 'del', 'remove'].includes(s)) return 'delete';
        if (['插入', 'insert', 'add', '新增'].includes(s)) return 'insert';
        return 'upsert';
    }

    /**
     * 表名、列名里有 <user>、{{user}} 之类占位符时，AI 常把它换成主角名（「角色与<user>社交表格」写成「角色与吴良社交表格」）。
     * 占位符当成任意几个字来比。
     */
    const NAME_PLACEHOLDER = /<\s*(?:user|char)\s*>|\{\{\s*(?:user|char)\s*\}\}/gi;
    function placeholderNameMatch(templateName, name) {
        // 末尾的「表格」「表」写不写都算
        const t = String(templateName || '').replace(/表格?$/, '');
        const n = String(name || '').trim().replace(/表格?$/, '');
        if (!n || !NAME_PLACEHOLDER.test(t)) return false;
        NAME_PLACEHOLDER.lastIndex = 0;
        const src = t
            .split(NAME_PLACEHOLDER)
            .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('.{1,20}?');
        NAME_PLACEHOLDER.lastIndex = 0;
        return new RegExp(`^${src}$`, 'i').test(n);
    }

    function dataToCols(table, data) {
        const cols = {};
        if (!data || typeof data !== 'object') return cols;
        for (const [k, v] of Object.entries(data)) {
            let ci = table.columns.indexOf(k);
            if (ci < 0 && /^\d+$/.test(k)) ci = Number(k);
            if (ci < 0) ci = table.columns.findIndex((c) => c && placeholderNameMatch(c, k));
            if (ci < 0) ci = table.columns.findIndex((c) => c && (c.includes(k) || k.includes(c)));
            if (ci >= 0 && ci < table.columns.length) cols[ci] = cleanCell(v);
        }
        return cols;
    }

    /**
     * 把 AI 的表格操作换算成插件指令。
     * 插件执行顺序是：先全部 update，再全部 insert（追加到末尾），最后 delete（行号从大到小）。
     * 所以这里 update/delete 的行号一律按本层开始前的表格计算。
     */
    function planTableActions(state, ops, opts = {}) {
        const t = state.tables;
        const roles = { ...DEFAULT_TABLE_ROLES, ...(opts.roles || {}) };
        const actions = [];
        const log = [];
        if (!t) return { actions, log };
        const byName = new Map(t.template.tables.map((tb) => [tb.name, tb]));
        // 主角的几种写法（opts.heroNames 加上 {{user}}、<user>）找行时算同一个人
        const canon = heroNameCanon(opts.heroNames);
        const rowName = (v) => canon(nameKey(v));
        const updated = new Map(); // tableIndex -> Map(rowIndex -> action)
        const inserted = new Map(); // tableIndex -> Map(key -> action)
        const deleted = new Set();

        const findTable = (name) => {
            if (byName.has(name)) return byName.get(name);
            return t.template.tables.find((tb) => tb.name.includes(name) || name.includes(tb.name)) || t.template.tables.find((tb) => placeholderNameMatch(tb.name, name)) || null;
        };

        // 普通表分三种：
        // · 多行表（设置里列出来的，比如重要物品表格）：同一个人可以有几行，再靠 idCol 那一列（物品名）认是哪一行
        // · 第一列是名字的表（列名带「名」或 name，比如角色名）：一个名字只有一行
        // · 其余的（比如任务表，第一列是「角色」）：按老规矩走，明说「插入」就新增一行
        const filled = (d) => Object.fromEntries(Object.entries(d).filter(([, v]) => v !== ''));
        /** b 里写了的格子和 a 比：same 相同的格数，clash 两边都有内容却不一样的格数（第一列不算），what 第二列是不是两边都写了却不一样 */
        const compare = (a, b) => {
            const m = { same: 0, clash: 0, what: false };
            for (const [c, v] of Object.entries(b)) {
                if (Number(c) === 0 || v === '' || a[c] === undefined || a[c] === '') continue;
                if (nameKey(a[c]) === nameKey(v)) m.same++;
                else {
                    m.clash++;
                    if (Number(c) === 1) m.what = true;
                }
            }
            return m;
        };
        /** 这条操作说的是哪一行。row：行号，没有是 -1；sure：认得准是同一行；many：同一个人有几行却没说是哪一行 */
        const locate = (rows, key, data, idCol, strict) => {
            if (idCol > 0) {
                const idv = nameKey(data[idCol]);
                let cands = key ? rowsByKey(rows, key, canon) : [];
                // 主键没对上人，就按数据里写的第一列再找一次（有的 AI 把主键写成物品名）
                if (!cands.length && data[0] && data[0] !== key) cands = rowsByKey(rows, data[0], canon);
                if (idv) {
                    const same = cands.filter((ri) => nameKey(rows[ri][idCol]) === idv);
                    // 名字要一样才算同一件（不看空格和大小写）。不按「包含」猜：「法宝1」和「法宝10」、「灵石」和「上品灵石」是两样东西，
                    // 猜错会把另一件覆盖掉；提示词里也是这么告诉 AI 的
                    if (same.length) return { row: same[0], sure: true };
                }
                // 主键对不上任何人，写的其实是物品名（数据里没写物品名，或者写的和主键一样）：全表只有一行叫这个名字就是它。
                // 主键是个还没有物品的人时不走这里，免得把别人同名的物品改了
                if (!cands.length && key && (!idv || idv === nameKey(key))) {
                    const k = nameKey(key);
                    const byId = rows.reduce((out, r, ri) => (nameKey(r[idCol]) === k ? out.concat(ri) : out), []);
                    if (byId.length === 1) return { row: byId[0], sure: true };
                }
                if (idv) return { row: -1 };
                return cands.length === 1 ? { row: cands[0] } : { row: -1, many: cands.length };
            }
            if (!key) return { row: -1 };
            if (strict) return { row: findRowByKey(rows, key, canon), sure: true };
            // 同一个人有几行时，挑和这次写的内容对得上最多的那一行（一样多就挑冲突少的），都对不上就是第一行
            let best = null;
            for (const ri of rowsByKey(rows, key, canon)) {
                const m = compare(rows[ri], data);
                if (!best || m.same > best.same || (m.same && m.same === best.same && m.clash < best.clash)) best = { row: ri, ...m };
            }
            return best ? { row: best.row, sure: best.same > 0 && !best.clash } : { row: -1 };
        };

        const work = [];
        for (const [tname, list] of Object.entries(ops || {})) {
            const tb = findTable(tname);
            if (!tb) {
                log.push(`未知表格：${tname}`);
                continue;
            }
            if (tb.name === roles.summaryTable) {
                log.push(`忽略「${tb.name}」：由程序控制`);
                continue;
            }
            const rows = t.rows[tb.index];
            const single = roles.singleRow.includes(tb.name);
            const appendOnly = roles.appendOnly.includes(tb.name);
            const idCol = single || appendOnly ? -1 : multiRowIdCol(tb, roles);
            const strict = idCol < 0 && NAME_COLUMN.test(String(tb.columns[0] || ''));
            for (const op of Array.isArray(list) ? list : [list]) {
                if (!op || typeof op !== 'object') continue;
                const kind = normalizeOpName(op.操作 || op.op || op.action);
                const data = dataToCols(tb, op.数据 || op.data || {});
                const key = cleanCell(op.主键 ?? op.key ?? data[0] ?? '');
                if (kind !== 'delete' && !Object.keys(data).length) continue;
                const hit = single || appendOnly ? null : locate(rows, key, data, idCol, strict);
                work.push({ tb, rows, single, appendOnly, idCol, strict, kind, data, key, hit });
            }
        }
        // 本层要删的行先记下：AI 写「删掉旧的、再插入新的」时，插入不能并到马上要删的那一行上
        const dying = new Set(work.filter((w) => w.kind === 'delete' && w.hit && w.hit.row >= 0).map((w) => `${w.tb.index}:${w.hit.row}`));
        const pending = new Map(); // tableIndex -> Map(同一行的标记 -> 本层新插入的行)
        const asUpdate = new Map(); // 表名 -> 写了「插入」却已经有的那几行（每张表最后只提一句）

        for (const { tb, rows, single, appendOnly, idCol, strict, kind, data, key, hit } of work) {
            if (single) {
                if (rows.length) {
                    // 留空的格子不动已有内容（和下面普通表一样）：原文没提日期时 AI 把日期留空，不该把之前记下的日期冲掉
                    const fill = filled(data);
                    const prev = updated.get(tb.index)?.get(0);
                    if (prev) Object.assign(prev.data, fill);
                    else if (Object.keys(fill).length) {
                        const a = { type: 'update', tableIndex: tb.index, rowIndex: 0, data: fill };
                        actions.push(a);
                        if (!updated.has(tb.index)) updated.set(tb.index, new Map());
                        updated.get(tb.index).set(0, a);
                    }
                    for (let r = rows.length - 1; r >= 1; r--) {
                        const k = `${tb.index}:${r}`;
                        if (!deleted.has(k)) {
                            deleted.add(k);
                            actions.push({ type: 'delete', tableIndex: tb.index, rowIndex: r });
                        }
                    }
                } else {
                    const prev = inserted.get(tb.index)?.get('__single__');
                    if (prev) Object.assign(prev.data, data);
                    else {
                        const a = { type: 'insert', tableIndex: tb.index, data: { ...data } };
                        actions.push(a);
                        if (!inserted.has(tb.index)) inserted.set(tb.index, new Map());
                        inserted.get(tb.index).set('__single__', a);
                    }
                }
                continue;
            }

            if (appendOnly) {
                if (kind !== 'insert' && kind !== 'upsert') {
                    log.push(`「${tb.name}」只能插入，已忽略${kind === 'delete' ? '删除' : '更新'}`);
                    continue;
                }
                actions.push({ type: 'insert', tableIndex: tb.index, data });
                continue;
            }

            const idName = idCol > 0 ? tb.columns[idCol] : '';
            const what = idCol > 0 && data[idCol] ? `${key} / ${data[idCol]}` : key;
            let rowIdx = hit.row;
            if (kind === 'delete') {
                if (rowIdx < 0) {
                    log.push(hit.many > 1 ? `「${tb.name}」里「${key}」有 ${hit.many} 行，没写「${idName}」，不知道删哪一行，已跳过` : `「${tb.name}」找不到要删除的「${what}」`);
                    continue;
                }
                const k = `${tb.index}:${rowIdx}`;
                if (!deleted.has(k)) {
                    deleted.add(k);
                    actions.push({ type: 'delete', tableIndex: tb.index, rowIndex: rowIdx });
                }
                continue;
            }
            if (kind === 'insert' && rowIdx >= 0) {
                // 明说「插入」却已经有这一行：认得准是同一行就当成更新，免得插出重复的；
                // 认不准、或者这一行本层正要删掉（删旧插新），照旧新增一行
                if (!hit.sure || dying.has(`${tb.index}:${rowIdx}`)) rowIdx = -1;
                else {
                    const label = idCol > 0 ? `${rows[rowIdx][0]} / ${rows[rowIdx][idCol]}` : rows[rowIdx][0];
                    if (!asUpdate.has(tb.name)) asUpdate.set(tb.name, []);
                    if (!asUpdate.get(tb.name).includes(label)) asUpdate.get(tb.name).push(label);
                }
            }
            if (rowIdx >= 0) {
                // 留空的格子不动已有内容：提示词要 AI「原文没写的列留空」，照着写出来的空格子不能把以前填好的冲掉
                const fill = filled(data);
                // 第一列写的还是这一行的名字或外号：原来那一格不动（「主名|外号」不会被写成光一个名字）
                if (fill[0] !== undefined && nameParts(fill[0]).length === 1 && nameParts(rows[rowIdx][0]).some((n) => rowName(n) === rowName(fill[0]))) delete fill[0];
                // 多行表：物品名本来就一样，那一格不用再写（原来的写法留着）
                if (idCol > 0 && fill[idCol] !== undefined && nameKey(rows[rowIdx][idCol]) === nameKey(fill[idCol])) delete fill[idCol];
                const prev = updated.get(tb.index)?.get(rowIdx);
                if (prev) Object.assign(prev.data, fill);
                else if (Object.keys(fill).length) {
                    // 带上这一行的名字：v2 插件按名字核对行号，对不上时改去找名字对的那一行，不会写到别人身上
                    const a = { type: 'update', tableIndex: tb.index, rowIndex: rowIdx, data: fill };
                    if (a.data[0] === undefined && rows[rowIdx][0]) a.data[0] = rows[rowIdx][0];
                    actions.push(a);
                    if (!updated.has(tb.index)) updated.set(tb.index, new Map());
                    updated.get(tb.index).set(rowIdx, a);
                }
                continue;
            }
            if (kind !== 'insert' && hit.many > 1) {
                log.push(`「${tb.name}」里「${key}」有 ${hit.many} 行，没写「${idName}」，不知道更新哪一行，已跳过`);
                continue;
            }
            if (key && !data[0]) data[0] = key;
            // 本层已经插入过同一行：并进去（留空的不覆盖）。同一行 = 名字相同；多行表还要「物品名」相同；
            // 其余的表名字相同、第二列（任务表的「任务」）两条都写了却不一样的，是同一个人的两件事，算两行
            const slot = pending.get(tb.index) || pending.set(tb.index, new Map()).get(tb.index);
            const pk = key ? rowName(nameParts(key)[0]) + (idCol > 0 ? `\u0001${nameKey(data[idCol])}` : '') : `__${actions.length}`;
            const same = slot.get(pk) || slot.set(pk, []).get(pk);
            const prev = idCol > 0 || strict ? same[0] : same.find((a) => !compare(a.data, data).what);
            if (prev) {
                for (const [c, v] of Object.entries(data)) if (v !== '' || prev.data[c] === undefined) prev.data[c] = v;
            } else {
                const a = { type: 'insert', tableIndex: tb.index, data };
                actions.push(a);
                same.push(a);
            }
        }

        for (const [name, labels] of asUpdate) log.push(`「${name}」已经有${labels.map((l) => `「${l}」`).join('')}，这次的「插入」当成更新`);

        // 大总结：插入总结，删掉本层开始前的全部事件
        if (opts.bigSummary) {
            const st = byName.get(roles.summaryTable);
            const ev = byName.get(roles.eventTable);
            if (st) {
                // v2 插件的大总结表除了正文还有「层级」「楼层范围」「涉及角色」三列，它只在自己做大总结时才填；
                // 这里写的总结要一起填上（按列名找，模板里没有的列不写），不然导入后卡片上显示「没写楼层范围」
                const colOf = (name) => st.columns.findIndex((c) => String(c ?? '').trim().replace(/^[#!！]+/, '') === name);
                const content = cleanCell(opts.bigSummary);
                const data = { [Math.max(0, colOf('内容'))]: content };
                const put = (name, v) => {
                    const ci = colOf(name);
                    if (ci >= 0 && v && data[ci] === undefined) data[ci] = v;
                };
                put('层级', '大');
                put('楼层范围', cleanCell(opts.summaryRange || ''));
                if (colOf('涉及角色') >= 0) {
                    // 和插件一样：第一列是名字的表里的角色（主角不算），按在总结里出现的次数取前 3 个，用 | 隔开
                    const count = new Map();
                    const seen = new Set();
                    const see = (cell) => {
                        const parts = nameParts(cell);
                        if (!parts.length || canon(nameKey(parts[0])) === '\u0000主角') return;
                        for (const n of parts) {
                            if (n.length < 2 || seen.has(n)) continue;
                            seen.add(n);
                            const hits = content.split(n).length - 1;
                            if (hits) count.set(parts[0], (count.get(parts[0]) || 0) + hits);
                        }
                    };
                    for (const tb of t.template.tables) {
                        if (!NAME_COLUMN.test(String(tb.columns[0] || ''))) continue;
                        for (const row of t.rows[tb.index] || []) see(row[0]);
                        for (const a of actions) if (a.type === 'insert' && a.tableIndex === tb.index) see(a.data[0]);
                    }
                    put('涉及角色', [...count.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n).join('|'));
                }
                actions.push({ type: 'insert', tableIndex: st.index, data });
            }
            if (ev) {
                for (let r = t.rows[ev.index].length - 1; r >= 0; r--) {
                    const k = `${ev.index}:${r}`;
                    if (!deleted.has(k)) {
                        deleted.add(k);
                        actions.push({ type: 'delete', tableIndex: ev.index, rowIndex: r });
                    }
                }
            }
        }
        // 插件插入新行时，没给的列会写成 undefined，这里补成空字符串
        for (const a of actions) {
            if (a.type !== 'insert') continue;
            const w = t.template.tables[a.tableIndex].columns.length;
            for (let c = 0; c < w; c++) if (a.data[c] === undefined) a.data[c] = '';
        }
        return { actions, log, summaryIndex: opts.bigSummary && byName.get(roles.summaryTable) ? byName.get(roles.summaryTable).index : -1 };
    }

    /** 按插件的执行规则模拟一遍，得到本层之后的表格 */
    function simulateTableActions(state, actions) {
        const t = state.tables;
        // 只拷贝动到的表和行，没动的和上一层共用同一份（每层整张拷贝，层数多了很占内存）；传进来的状态不会被改
        const rows = t.rows.slice();
        const own = new Set();
        const tableOf = (ti) => {
            if (!own.has(ti)) {
                rows[ti] = rows[ti].slice();
                own.add(ti);
            }
            return rows[ti];
        };
        const width = (i) => t.template.tables[i].columns.length;
        const prio = { update: 0, insert: 1, delete: 2 };
        const sorted = actions
            .map((a, k) => ({ ...a, k }))
            .sort((a, b) =>
                prio[a.type] === 2 && prio[b.type] === 2 ? b.rowIndex - a.rowIndex : prio[a.type] - prio[b.type] || a.k - b.k,
            );
        for (const a of sorted) {
            if (!rows[a.tableIndex]) continue;
            const len = rows[a.tableIndex].length;
            if (a.type === 'update' && a.rowIndex < len) {
                const row = rows[a.tableIndex][a.rowIndex].slice();
                for (const [c, v] of Object.entries(a.data || {})) if (Number(c) < width(a.tableIndex)) row[Number(c)] = v;
                tableOf(a.tableIndex)[a.rowIndex] = row;
            } else if (a.type === 'insert' || a.type === 'update') {
                const row = new Array(width(a.tableIndex)).fill('');
                for (const [c, v] of Object.entries(a.data || {})) if (Number(c) < row.length) row[Number(c)] = v;
                tableOf(a.tableIndex).push(row);
            } else if (a.type === 'delete' && a.rowIndex < len) {
                tableOf(a.tableIndex).splice(a.rowIndex, 1);
            }
        }
        return { template: t.template, rows };
    }

    function renderTableEdit(actions, conv) {
        if (!actions.length) return '';
        const c = conv || ((x) => x);
        const dataStr = (d) =>
            `{${Object.entries(d || {})
                .sort((a, b) => Number(a[0]) - Number(b[0]))
                .map(([k, v]) => `"${k}":"${c(cleanCell(v))}"`)
                .join(', ')}}`;
        const lines = actions.map((a) => {
            if (a.type === 'insert') return `insertRow(${a.tableIndex}, ${dataStr(a.data)})`;
            if (a.type === 'update') return `updateRow(${a.tableIndex}, ${a.rowIndex}, ${dataStr(a.data)})`;
            return `deleteRow(${a.tableIndex}, ${a.rowIndex})`;
        });
        return `<tableEdit>\n<!--\n${lines.join('\n')}\n-->\n</tableEdit>`;
    }

    // ============================================
    // 楼层与导出
    // ============================================

    function buildFloorText(floor, settings) {
        const s = { ...DEFAULT_SETTINGS, ...settings };
        const parts = [];
        const mark = floor.divergenceStart ? '【改写起点】' : floor.divergence ? '【改写中】' : '';
        // 标记放在「：」后面，导出插件按「第X话：」切章时不受影响
        let heading = floor.heading || floor.title;
        if (mark) heading = /[：:]/.test(heading) ? heading.replace(/[：:]/, (c) => c + mark) : mark + heading;
        parts.push(`<${s.titleTag}>\n${heading}\n</${s.titleTag}>`);
        // 楼层摘要：AI 自己也写了同名标签（比如 <Plotline>…</Plotline>）时换成本层摘要，不重复
        const tpl = String(s.floorSummaryTemplate || '').trim();
        const sumOn = !!(s.floorSummaryEnabled && floor.summary && tpl);
        const sumTag = sumOn ? (tpl.match(/^<([^\s<>/]+)[^<>]*>/) || [])[1] : '';
        const notSum = (x) => !sumTag || !new RegExp(`^\\s*<${sumTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s>]`, 'i').test(String(x));
        for (const x of (floor.before || []).filter(notSum)) parts.push(x);
        const gap = s.bodyBlankLines === false ? '' : '\n';
        parts.push(`<${s.bodyTag}>\n${gap}${floor.body}\n${gap}</${s.bodyTag}>`);
        // 夹在正文里的别的标签挪到正文后面、tableEdit 前面
        for (const x of (floor.extras || []).filter(notSum)) parts.push(x);
        if (sumOn) parts.push(/\{\{\s*摘要\s*\}\}/.test(tpl) ? tpl.replace(/\{\{\s*摘要\s*\}\}/g, () => floor.summary) : `${tpl}\n${floor.summary}`);
        if (s.writeTableEdit && floor.tableEdit) parts.push(floor.tableEdit);
        return parts.join('\n');
    }

    function humanDate(d) {
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}@${p(d.getHours())}h${p(d.getMinutes())}m${p(d.getSeconds())}s`;
    }

    /** 酒馆聊天文件：第一行是元数据，之后每行一条消息 */
    function buildChatArray(floors, opts = {}) {
        const now = opts.date || new Date();
        const charName = opts.charName || '小说';
        const userName = opts.userName || 'User';
        const header = {
            user_name: userName,
            character_name: charName,
            create_date: humanDate(now),
            chat_metadata: opts.chatMetadata || {},
        };
        // opts.replaceUserMacro：酒馆显示楼层时不替换 {{user}}，导入时直接写成用户名
        const fix = (t) => (opts.replaceUserMacro ? String(t).replace(/\{\{\s*user\s*\}\}|<user>/gi, () => userName) : t);
        const msgs = floors.map((f, i) => ({
            name: charName,
            is_user: false,
            is_system: false,
            send_date: humanDate(new Date(now.getTime() + i * 1000)),
            mes: fix(f.mes),
            extra: { novel_importer: { layer: f.layer, divergence: f.divergence || false } },
            swipe_id: 0,
            swipes: [fix(f.mes)],
            swipe_info: [],
        }));
        return [header, ...msgs];
    }

    // ============================================
    // 接续导入：新版小说层 + 旧聊天里玩出来的层
    // ============================================

    const isNovelFloor = (m) => !!(m && m.extra && m.extra.novel_importer);
    // 旧聊天头里这些是按楼层算的、和接回有关的数据，由记忆表格 v2 的接回按楼号偏移后重新写，不原样搬
    // integrity、chat_id_hash、main_chat 是酒馆认聊天身份和存档点用的，新聊天不能和旧聊天共用
    const RESUME_DROP_META = ['memory_enhancement_v2_summary', 'memory_enhancement_v2_summary_undo', 'memory_enhancement_v2_branch_merge', 'memory_enhancement_v2_maps', 'memory_enhancement_v2_character_card', 'integrity', 'chat_id_hash', 'main_chat'];

    /**
     * 认出旧聊天里小说部分和玩出来的部分：最后一条带小说层标记的楼层之后就是玩出来的。
     * @param {Array} oldChat 旧聊天文件（第一行是聊天头）
     * @returns {{ ok: boolean, reason?: string, lastNovel: number, novelCount: number, played: Array, strays: number }}
     *   lastNovel 是旧聊天里小说最后一层的楼号（从 0 数，不算聊天头）；strays 是夹在小说层中间、没有标记的楼层数（接续时会丢掉）
     */
    function splitResumeChat(oldChat) {
        const arr = Array.isArray(oldChat) ? oldChat : [];
        const hasHead = arr.length && arr[0] && !('mes' in arr[0]);
        const msgs = hasHead ? arr.slice(1) : arr.slice();
        let last = -1;
        msgs.forEach((m, i) => {
            if (isNovelFloor(m)) last = i;
        });
        if (last < 0) return { ok: false, reason: '旧聊天里没认出小说层（不是本插件导入的聊天，或者是很老的版本导入的）', lastNovel: -1, novelCount: 0, played: [], strays: 0 };
        const head = msgs.slice(0, last + 1);
        const novelCount = head.filter(isNovelFloor).length;
        const played = msgs.slice(last + 1);
        if (!played.some((m) => m && typeof m.mes === 'string')) return { ok: false, reason: '旧聊天在小说最后一层之后没有玩出来的楼层，直接正常导入就行', lastNovel: last, novelCount, played: [], strays: 0 };
        return { ok: true, lastNovel: last, novelCount, played, strays: head.length - novelCount };
    }

    /**
     * 拼接续导入的新聊天：聊天头沿用旧聊天的（作者注释、变量、记忆表格的表格定义都在里面），
     * 新版小说层在前，旧聊天里玩出来的楼层原样接在后面。
     * 表格快照不在这里动：玩出来的层还带着旧表格，交给记忆表格 v2 的「剧情接回」逐层重放。
     * @param {Array} newChat buildChatArray 的结果（可以已经搬过插图）
     * @param {Array} oldChat 旧聊天文件
     * @returns {{ ok, reason?, chat, sourceStart, mergedStart, count, novelCount, oldNovelCount, strays }}
     *   sourceStart：玩出来的第一层在旧聊天里的楼号；mergedStart：它在新聊天里的楼号；楼号都从 0 数、不算聊天头
     */
    function buildResumeChat(newChat, oldChat) {
        const split = splitResumeChat(oldChat);
        if (!split.ok) return { ok: false, reason: split.reason };
        const head = newChat[0] || {};
        const floors = newChat.slice(1);
        const oldHead = oldChat[0] && !('mes' in oldChat[0]) ? oldChat[0] : {};
        const meta = JSON.parse(JSON.stringify(oldHead.chat_metadata || {}));
        for (const k of RESUME_DROP_META) delete meta[k];
        // 新聊天头里已经有的（搬过来的资料卡头像、备注等）优先
        Object.assign(meta, JSON.parse(JSON.stringify(head.chat_metadata || {})));
        const played = JSON.parse(JSON.stringify(split.played));
        const chat = [{ ...head, chat_metadata: meta }, ...floors, ...played];
        return {
            ok: true,
            chat,
            sourceStart: split.lastNovel + 1,
            mergedStart: floors.length,
            count: played.length,
            novelCount: floors.length,
            oldNovelCount: split.novelCount,
            strays: split.strays,
        };
    }

    // ---------- 世界书：读酒馆里现有的那本再合并

    function wbEntryPrint(e) {
        const s = JSON.stringify([String((e && e.content) || ''), (e && e.key) || [], !!(e && e.constant), !!(e && e.disable)]);
        let h = 0;
        for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
        return `${s.length}:${(h >>> 0).toString(36)}`;
    }

    /** 导出时记一份每条的指纹（按条目名），下次接续时用来判断酒馆里的条目有没有被手改过 */
    function worldbookPrints(stWorldbook) {
        const out = {};
        const seen = new Set();
        for (const e of Object.values((stWorldbook && stWorldbook.entries) || {})) {
            if (!e || !e.comment) continue;
            // 重名的条目分不清谁是谁，记成空串：接续时一律用新版，不当成手改过
            out[e.comment] = seen.has(e.comment) ? '' : wbEntryPrint(e);
            seen.add(e.comment);
        }
        return out;
    }

    /**
     * 新导出的世界书和酒馆里现有的同名世界书合并。
     * - 新版有、酒馆也有：默认用新版；以前记过指纹、酒馆里的被手改过时：新版没变就留酒馆的，新版也变了算冲突（keepLive 决定）
     * - 只有酒馆里有：以前导出过的（指纹里有，或者没有指纹时条目名的分类是本书的分类）当成本书删掉的条目，不留；其他的是玩的时候加的，保留
     * @param {object} next 新导出的 {entries}
     * @param {object} liveEntries 酒馆里现有的 entries（{uid: entry}）
     * @param {object} opts { prints: 上次导出的指纹, categories: 本书的分类名, keepLive: Set(冲突时留酒馆版的条目名), keepUnsure: 没有指纹时分类像本书的也保留 }
     * @returns {{ worldbook, kept: string[], conflicts: string[], keptEdited: string[], dropped: string[], unsure: string[] }}
     *   unsure：没有指纹、只凭分类名判成「本书删掉的」的条目（可能是玩的时候按同样格式加的），keepUnsure 时保留
     */
    function mergeResumeWorldbook(next, liveEntries, opts = {}) {
        const prints = opts.prints && Object.keys(opts.prints).length ? opts.prints : null;
        const cats = new Set(opts.categories || []);
        const keepLive = opts.keepLive || new Set();
        const entries = {};
        const byName = new Map();
        const dup = new Set();
        let uid = 0;
        for (const e of Object.values((next && next.entries) || {})) {
            const copy = { ...e, uid };
            entries[uid] = copy;
            if (copy.comment) {
                if (byName.has(copy.comment)) dup.add(copy.comment);
                byName.set(copy.comment, copy);
            }
            uid++;
        }
        const usedLive = new Set();
        const kept = [];
        const conflicts = [];
        const keptEdited = [];
        const dropped = [];
        const unsure = [];
        const ours = (name) => (prints ? Object.prototype.hasOwnProperty.call(prints, name) : cats.has(String(name).split(' - ')[0]));
        for (const live of Object.values(liveEntries || {})) {
            if (!live) continue;
            const name = live.comment || '';
            const mine = name ? byName.get(name) : null;
            if (mine) {
                // 重名的、酒馆里同名出现第二次的：分不清对应哪条，用新版
                if (dup.has(name) || usedLive.has(name)) continue;
                usedLive.add(name);
                // 有指纹、但上次导出时没有这条：是玩的时候加的，碰巧和小说这次新加的同名。内容不一样就当冲突问
                if (prints && !Object.prototype.hasOwnProperty.call(prints, name)) {
                    if (wbEntryPrint(live) === wbEntryPrint(mine)) continue;
                    conflicts.push(name);
                    if (keepLive.has(name)) {
                        entries[mine.uid] = { ...live, uid: mine.uid };
                        keptEdited.push(name);
                    }
                    continue;
                }
                if (!prints || !prints[name]) continue;
                const editedInTavern = wbEntryPrint(live) !== prints[name];
                // 和新版一样（比如上次导入存了世界书但没走完、指纹没记上）：不算手改
                if (!editedInTavern || wbEntryPrint(live) === wbEntryPrint(mine)) continue;
                const changedHere = wbEntryPrint(mine) !== prints[name];
                if (changedHere) {
                    conflicts.push(name);
                    if (!keepLive.has(name)) continue;
                }
                entries[mine.uid] = { ...live, uid: mine.uid };
                keptEdited.push(name);
                continue;
            }
            if (name && ours(name)) {
                if (!prints) {
                    unsure.push(name);
                    if (opts.keepUnsure) {
                        entries[uid] = { ...live, uid };
                        kept.push(name);
                        uid++;
                        continue;
                    }
                }
                dropped.push(name);
                continue;
            }
            entries[uid] = { ...live, uid };
            kept.push(name || `（没有名字的条目 ${live.uid}）`);
            uid++;
        }
        return { worldbook: { ...(next || {}), entries }, kept, conflicts, keptEdited, dropped, unsure };
    }

    // ============================================
    // 从旧聊天搬柏宝绘插图
    // ============================================

    /** 和柏宝绘同一个哈希（cyrb53，14 位 hex）：extra.bbiImage 按 tag 原文的哈希找图 */
    function bbiHash(text) {
        let h1 = 0xdeadbeef;
        let h2 = 0x41c6ce57;
        for (let i = 0; i < text.length; i++) {
            const ch = text.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
    }

    const BBI_TAG_RE = /<bbi_image>[\s\S]+?<\/bbi_image>/gi;
    // 本插件自己导入的书内插图（<bbi_image>插图N</bbi_image>），重新导入时会再生成，不用搬
    const BOOK_IMAGE_TAG_RE = /^<bbi_image>\s*插图\d+\s*<\/bbi_image>$/i;
    const carryNorm = (line) => String(line || '').replace(/<[^>]+>/g, '').replace(/\s+/g, '');

    function bbiEntriesOf(store, hash, seq) {
        return ((store && store[hash]) || []).filter((e) => (e.slotSeq ?? 0) === seq);
    }

    /** 拆出一条旧楼层里的柏宝绘 tag：tag 原文、所在序号、前面一段的文字（定位用）、相对位置、图 */
    function oldBbiSlots(msg) {
        const mes = String(msg.mes || '');
        const swipe = String(msg.swipe_id ?? 0);
        const store = msg.extra && msg.extra.bbiImage ? msg.extra.bbiImage[swipe] : null;
        const sources = (msg.extra && msg.extra.bbiPassageSources && msg.extra.bbiPassageSources[swipe]) || {};
        const plain = mes.replace(BBI_TAG_RE, '');
        const totalLines = plain.split('\n').filter((l) => carryNorm(l)).length || 1;
        const out = [];
        let seq = 0;
        for (const m of mes.matchAll(BBI_TAG_RE)) {
            const tag = m[0];
            const mySeq = seq++;
            if (BOOK_IMAGE_TAG_RE.test(tag.trim())) continue;
            const before = mes.slice(0, m.index).replace(BBI_TAG_RE, '').split('\n').filter((l) => carryNorm(l));
            const after = mes.slice(m.index + tag.length).replace(BBI_TAG_RE, '').split('\n').filter((l) => carryNorm(l));
            const hash = bbiHash(tag);
            out.push({
                tag,
                hash,
                // 给人看的：原来夹在哪两段中间
                beforeText: before.length ? before[before.length - 1].trim() : '',
                afterText: after.length ? after[0].trim() : '',
                anchor: before.length ? carryNorm(before[before.length - 1]) : '',
                ratio: before.length / totalLines,
                entries: bbiEntriesOf(store, hash, mySeq),
                sources: sources[hash] || null,
            });
        }
        return out;
    }

    /**
     * 把旧聊天里柏宝绘画的图搬到新导入的聊天里（按层对上楼层）。
     * - 正文里能找到 tag 前面那一段：原样放回那一段后面（没改过的段落）
     * - 找不到（这段改过了）：opts.changed !== false 时按在这一层里的大概位置放，否则不搬
     * - opts.manual {key: 那段原文}：用户手动选的位置，放在新楼层里这段后面（空串 = 这层开头），优先于大概位置；key 见 approxList[].key
     * 图片文件不动，只把 tag 和 extra.bbiImage 里的路径搬过去；柏宝绘按 tag 原文哈希找图，所以照样能显示。
     * @returns {{chat, stats:{layers, tags, images, exact, approx, dropped}}}
     */
    function carryBbiImages(newChat, oldChat, opts = {}) {
        const allowApprox = opts.changed !== false;
        const manual = opts.manual || {};
        const isFloor = (m) => m && typeof m.mes === 'string' && !m.is_user && !m.is_system;
        // 旧聊天里的小说层就算被隐藏了（/hide 会设 is_system）也要认，不然图搬不过来，还会错按楼层顺序去对玩出来的层
        const isOldNovel = (m) => m && typeof m.mes === 'string' && !m.is_user && m.extra && m.extra.novel_importer && Number.isInteger(m.extra.novel_importer.layer);
        const oldFloors = (oldChat || []).filter((m) => isFloor(m) || isOldNovel(m));
        const byLayer = new Map();
        for (const m of oldFloors) {
            const l = m.extra && m.extra.novel_importer ? m.extra.novel_importer.layer : undefined;
            if (Number.isInteger(l) && !byLayer.has(l)) byLayer.set(l, m);
        }
        const useOrder = !byLayer.size;
        const stats = { layers: 0, tags: 0, images: 0, exact: 0, approx: 0, manual: 0, dropped: 0, approxList: [], droppedList: [] };
        let floorNo = 0;
        const chat = (newChat || []).map((msg) => {
            if (!isFloor(msg)) return msg;
            const myNo = floorNo++;
            const layer = msg.extra && msg.extra.novel_importer ? msg.extra.novel_importer.layer : undefined;
            const old = useOrder ? oldFloors[myNo] : byLayer.get(layer);
            if (!old) return msg;
            const slots = oldBbiSlots(old);
            if (!slots.length) return msg;
            // 新楼层：按行拆，记下已有的 tag（书内插图），后面重新编号
            const lines = msg.mes.split('\n');
            const norms = lines.map((l) => (/<bbi_image>/i.test(l) ? '' : carryNorm(l)));
            const textIdx = norms.map((n, i) => (n ? i : -1)).filter((i) => i >= 0);
            const inserts = new Map(); // 行号 -> [slot]（插在这一行后面；-1 表示最前面）
            let last = -1;
            let carried = 0;
            const layerKey = Number.isInteger(layer) && !useOrder ? `L${layer}` : `F${myNo}`;
            // 手动选的位置：存的是「放在哪段后面」那段的原文（空串 = 这层开头），正文重新处理过行号变了也能找回来
            const findLine = (norm) => {
                if (!norm) return textIdx.length ? textIdx[0] - 1 : -1;
                const j = norms.indexOf(norm);
                return j >= 0 ? j : -2;
            };
            const choices = () => textIdx.map((i) => lines[i].trim());
            slots.forEach((s, slotNo) => {
                const key = `${layerKey}#${slotNo}`;
                let at = -2;
                if (!s.anchor) at = textIdx.length ? textIdx[0] - 1 : -1;
                else {
                    for (let j = Math.max(0, last); j < lines.length; j++) if (norms[j] === s.anchor) { at = j; break; }
                    if (at === -2) for (let j = 0; j < lines.length; j++) if (norms[j] === s.anchor) { at = j; break; }
                }
                const pick = at < -1 && Object.prototype.hasOwnProperty.call(manual, key) ? findLine(carryNorm(manual[key])) : -2;
                const base = { key, layer: Number.isInteger(layer) ? layer : null, floor: myNo, images: s.entries.length, oldBefore: s.beforeText, oldAfter: s.afterText, percent: Math.round(s.ratio * 100) };
                const listIt = (how) => {
                    const nextIdx = textIdx.find((x) => x > at);
                    stats.approxList.push({
                        ...base,
                        manual: how === 'manual',
                        newBefore: at >= 0 ? lines[at].trim() : '',
                        newAfter: nextIdx !== undefined ? lines[nextIdx].trim() : '',
                        choices: choices(),
                        // 现在放在第几段后面（-1 = 这层开头）
                        pos: textIdx.filter((x) => x <= at).length - 1,
                    });
                };
                if (at >= -1) stats.exact++;
                else if (pick >= -1) {
                    at = pick;
                    stats.approx++;
                    stats.manual++;
                    listIt('manual');
                } else if (allowApprox && textIdx.length) {
                    const k = Math.min(textIdx.length - 1, Math.max(0, Math.round(s.ratio * textIdx.length) - 1));
                    at = Math.max(textIdx[k], last);
                    stats.approx++;
                    listIt('auto');
                } else {
                    stats.dropped++;
                    stats.droppedList.push({ ...base, choices: textIdx.length ? choices() : [] });
                    return;
                }
                if (pick < -1) last = Math.max(last, at);
                if (!inserts.has(at)) inserts.set(at, []);
                inserts.get(at).push(s);
                carried++;
                stats.tags++;
                stats.images += s.entries.length;
            });
            if (!carried) return msg;
            stats.layers++;
            const PH = '\u0000BBI';
            const out = [];
            const pending = [];
            const pushSlots = (arr) => arr.forEach((s) => { out.push(`${PH}${pending.length}\u0000`); pending.push(s); });
            if (inserts.has(-1)) pushSlots(inserts.get(-1));
            lines.forEach((l, i) => {
                out.push(l);
                if (inserts.has(i)) pushSlots(inserts.get(i));
            });
            // 重新编号：楼层里所有 tag 按出现顺序排 slotSeq
            const curStore = (msg.extra && msg.extra.bbiImage && msg.extra.bbiImage['0']) || {};
            const store = {};
            const srcs = {};
            let seq = 0;
            let existing = 0;
            const mes = out.join('\n').replace(new RegExp(`${PH}(\\d+)\u0000|<bbi_image>[\\s\\S]+?<\\/bbi_image>`, 'gi'), (all, k) => {
                const mySeq = seq++;
                let tag;
                let entries;
                if (k !== undefined) {
                    const s = pending[Number(k)];
                    tag = s.tag;
                    entries = s.entries;
                    if (s.sources) srcs[s.hash] = s.sources;
                } else {
                    tag = all;
                    entries = bbiEntriesOf(curStore, bbiHash(all), existing++);
                }
                const h = bbiHash(tag);
                if (entries.length) (store[h] = store[h] || []).push(...entries.map((e) => ({ ...e, slotSeq: mySeq })));
                return tag;
            });
            const extra = { ...(msg.extra || {}) };
            extra.bbiImage = { ...(extra.bbiImage || {}), 0: store };
            if (Object.keys(srcs).length) extra.bbiPassageSources = { ...(extra.bbiPassageSources || {}), 0: { ...((extra.bbiPassageSources || {})['0'] || {}), ...srcs } };
            return { ...msg, mes, swipes: [mes], swipe_id: 0, extra };
        });
        carryBbiCharacters(chat, oldChat, oldFloors, byLayer, useOrder, isFloor, stats, opts.resume);
        carryCardProfile(chat, oldChat, isFloor, stats);
        return { chat, stats };
    }

    /**
     * 记忆表格 v2「角色资料卡」里你手动设的东西：头像（柏宝绘画的或自己选的）、头像原图路径、置顶、分组标签、私人备注。
     * 它们存在聊天头的 chat_metadata.memory_enhancement_v2_character_card 里，按人物主名记；重新导入是新建聊天，不搬就全没了。
     * 状态快照、数值曲线、出场楼层不搬：那些是按楼层算出来的，正文改了应该由新聊天重新生成（v2 读到缺的键会自己补默认值）。
     */
    const V2_CARD_KEY = 'memory_enhancement_v2_character_card';
    function carryCardProfile(chat, oldChat, isFloor, stats) {
        stats.cardAvatars = 0;
        stats.cardNotes = 0;
        const head = chat[0] && !isFloor(chat[0]) && chat[0].chat_metadata ? chat[0] : null;
        const oldHead = (oldChat || [])[0];
        const old = oldHead && oldHead.chat_metadata && oldHead.chat_metadata[V2_CARD_KEY];
        const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
        if (!head || !isObj(old)) return;
        const cur = isObj(head.chat_metadata[V2_CARD_KEY]) ? head.chat_metadata[V2_CARD_KEY] : {};
        const card = { ...cur };
        const strMap = (key, ok) => {
            const out = { ...(isObj(cur[key]) ? cur[key] : {}) };
            let n = 0;
            for (const [name, v] of Object.entries(isObj(old[key]) ? old[key] : {})) {
                if (typeof v !== 'string' || !v || out[name] || !ok(v, name)) continue;
                out[name] = v;
                n++;
            }
            if (Object.keys(out).length) card[key] = out;
            return n;
        };
        stats.cardAvatars = strMap('avatars', (v) => /^data:image\//.test(v));
        // 原图路径只跟着有头像的人走
        strMap('avatarFull', (v, name) => v.startsWith('/user/images/') && !!(card.avatars && card.avatars[name]));
        stats.cardNotes += strMap('notes', () => true);
        if (isObj(old.tags)) {
            const tags = { ...(isObj(cur.tags) ? cur.tags : {}) };
            for (const [name, t] of Object.entries(old.tags)) {
                const list = (Array.isArray(t) ? t : []).filter((x) => typeof x === 'string' && x);
                if (!list.length) continue;
                const before = Array.isArray(tags[name]) ? tags[name] : [];
                tags[name] = [...new Set([...before, ...list])];
                if (tags[name].length > before.length) stats.cardNotes++;
            }
            if (Object.keys(tags).length) card.tags = tags;
        }
        if (Array.isArray(old.pins)) {
            const before = Array.isArray(cur.pins) ? cur.pins : [];
            const pins = [...new Set([...before, ...old.pins.filter((x) => typeof x === 'string' && x)])];
            if (pins.length) card.pins = pins;
            stats.cardNotes += pins.length - before.length;
        }
        if (!stats.cardAvatars && !stats.cardNotes) return;
        head.chat_metadata = { ...head.chat_metadata, [V2_CARD_KEY]: card };
    }

    /**
     * 柏宝绘的「本聊天角色」：手动基线在聊天头的 chat_metadata.baibai_image_char_tags，
     * AI 建档和外貌变化是每层楼 extra.bbiCharChanges（{v:1, swipe, ops}）里的增量，按楼层顺序重放。
     * 新聊天没有这些，角色库就空了：基线照搬；每层的增量搬到同一层，那层没了就并到它前面最近的一层。
     */
    function carryBbiCharacters(chat, oldChat, oldFloors, byLayer, useOrder, isFloor, stats, resume) {
        stats.charFloors = 0;
        stats.charOps = 0;
        stats.charBase = false;
        const head = chat[0] && !isFloor(chat[0]) && chat[0].chat_metadata ? chat[0] : null;
        const oldHead = (oldChat || [])[0];
        const base = oldHead && oldHead.chat_metadata && oldHead.chat_metadata.baibai_image_char_tags;
        if (head && base && !head.chat_metadata.baibai_image_char_tags) {
            head.chat_metadata = { ...head.chat_metadata, baibai_image_char_tags: JSON.parse(JSON.stringify(base)) };
            stats.charBase = true;
        }
        const newFloors = [];
        chat.forEach((m, k) => isFloor(m) && newFloors.push(k));
        if (!newFloors.length) return;
        const layerOf = (m) => (m.extra && m.extra.novel_importer ? m.extra.novel_importer.layer : undefined);
        // 玩出来的楼层：和接续导入一个算法，小说最后一层之后的才算（夹在小说中间的不算）
        const playedSet = new Set(useOrder ? [] : splitResumeChat(oldChat).played);
        let seenLayer; // 走到当前旧楼层为止，最近的小说层号；夹在小说中间的楼层跟着它前面那层
        const targetOf = (old, n) => {
            if (useOrder) return newFloors[Math.min(n, newFloors.length - 1)];
            // 玩出来的楼层记的外貌变化发生在小说之后：放最后一层，放前面会影响整本小说的画图
            if (playedSet.has(old)) return newFloors[newFloors.length - 1];
            const L = seenLayer;
            let best = newFloors[0];
            for (const k of newFloors) {
                const l = layerOf(chat[k]);
                if (Number.isInteger(l) && Number.isInteger(L) && l <= L) best = k;
            }
            return best;
        };
        // 1.8.12、1.8.13 接续导入的聊天：玩出来的楼层的变化被多放了一份在小说第一层末尾，拿这种聊天再导入时去掉那一份
        const activeOps = (m) => {
            const d = m && m.extra && m.extra.bbiCharChanges;
            if (!d || d.v !== 1 || !Array.isArray(d.ops)) return [];
            return (typeof d.swipe === 'number' ? d.swipe : 0) === (m.swipe_id || 0) ? d.ops : []; // 不是当前显示的那个 swipe 的，酒馆里本来就不生效
        };
        const extraAtFirst = (() => {
            const mark = !useOrder && oldHead && oldHead.chat_metadata && oldHead.chat_metadata.novel_importer_resume;
            if (!mark || mark.charOpsClean) return 0; // 1.8.14 起接续的聊天带 charOpsClean，没有多放的
            const first = activeOps(oldFloors[0]).map((o) => JSON.stringify(o));
            const played = [...playedSet].filter(isFloor).flatMap(activeOps).map((o) => JSON.stringify(o));
            // 接续过几次就多放了几份，从末尾一份份去
            let end = first.length;
            for (let hit = true; hit; ) {
                hit = false;
                for (let len = Math.min(end, played.length); len > 0 && !hit; len--) {
                    if (first.slice(end - len, end).every((o, i) => o === played[i])) {
                        end -= len;
                        hit = true;
                    }
                }
            }
            return first.length - end;
        })();
        const acc = new Map();
        oldFloors.forEach((old, n) => {
            if (Number.isInteger(layerOf(old))) seenLayer = layerOf(old);
            const all = activeOps(old);
            // 接续导入：玩出来的楼层会原样接在后面，变化就在它们自己身上，不用再搬一份
            if (resume && playedSet.has(old)) return;
            const ops = n === 0 && extraAtFirst ? all.slice(0, -extraAtFirst) : all;
            if (!ops.length) return;
            const k = targetOf(old, n);
            if (!acc.has(k)) acc.set(k, []);
            acc.get(k).push(...JSON.parse(JSON.stringify(ops)));
        });
        for (const [k, ops] of acc) {
            const m = chat[k];
            const extra = { ...(m.extra || {}) };
            const cur = extra.bbiCharChanges && Array.isArray(extra.bbiCharChanges.ops) ? extra.bbiCharChanges.ops : [];
            extra.bbiCharChanges = { v: 1, swipe: m.swipe_id || 0, ops: cur.concat(ops) };
            chat[k] = { ...m, extra };
            stats.charFloors++;
            stats.charOps += ops.length;
        }
    }

    /** 酒馆导出的 .jsonl 聊天：第一行元数据，之后每行一条消息 */
    function parseChatJsonl(text) {
        return String(text || '')
            .split(/\r?\n/)
            .filter((l) => l.trim())
            .map((l) => {
                try {
                    return JSON.parse(l);
                } catch (e) {
                    return null;
                }
            })
            .filter(Boolean);
    }

    function chatToJsonl(arr) {
        return arr.map((x) => JSON.stringify(x)).join('\n');
    }

    /** 角色卡 V2 JSON（可内嵌世界书），供导出分享用 */
    function buildCharacterCard(opts = {}) {
        const data = {
            name: opts.name || '小说',
            description: opts.description || '',
            personality: '',
            scenario: opts.scenario || '',
            first_mes: opts.firstMes || '',
            mes_example: '',
            creator_notes: opts.creatorNotes || '由小说导入改写模块生成',
            system_prompt: '',
            post_history_instructions: '',
            alternate_greetings: [],
            tags: ['小说导入'],
            creator: '',
            character_version: '1.0',
            extensions: { talkativeness: '0.5', fav: false, world: opts.worldName || '', depth_prompt: { prompt: '', depth: 4, role: 'system' } },
        };
        if (opts.worldbook) {
            data.character_book = {
                name: opts.worldName || data.name,
                entries: Object.values(opts.worldbook.entries || {}).map((e, i) => ({
                    id: i,
                    keys: e.key,
                    secondary_keys: [],
                    comment: e.comment,
                    content: e.content,
                    constant: e.constant,
                    selective: e.selective,
                    insertion_order: e.order,
                    enabled: !e.disable,
                    position: e.position === 1 ? 'after_char' : 'before_char',
                    extensions: { position: e.position, depth: e.depth, probability: 100, useProbability: true, exclude_recursion: true, prevent_recursion: true },
                })),
            };
        }
        return { spec: 'chara_card_v2', spec_version: '2.0', ...data, data };
    }

    // ============================================
    // 运行引擎
    // ============================================

    /**
     * @param {object} cfg
     *   settings        配置
     *   callModel       async (messages, {layer, attempt}) => string
     *   messageChain    消息链（可选，旧格式）
     *   preset          酒馆预设条目（可选，优先于 messageChain）
     *   substitute      展开预设条目里 {{char}}/{{user}} 等宏的函数（可选）
     *   tableTemplate   parseTableTemplate 的结果（可选）
     *   seedWorldbook   已有世界书（内部格式，可选）
     *   onEvent         (type, payload) => void
     */
    function createEngine(cfg) {
        const settings = { ...DEFAULT_SETTINGS, ...(cfg.settings || {}) };
        settings.tableRoles = { ...DEFAULT_TABLE_ROLES, ...(settings.tableRoles || {}) };
        const emit = (type, payload) => {
            try {
                cfg.onEvent && cfg.onEvent(type, payload);
            } catch (e) {
                /* 界面异常不影响运行 */
            }
        };

        const E = {
            settings,
            layers: [],
            results: [], // 每层：{status, raw, parsed, finalParas, tableActions, ...}
            stats: { cleanedLines: 0, repeatedLines: 0, inlineAds: 0, emptyChapters: [], inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
            running: false,
            // 正在「按要求改」的层：不同层可以同时改，同一层不能叠
            editing: new Set(),
            pauseRequested: false,
            stopRequested: false,
            reviewing: null, // 正在等待审阅的层号
            // 用户手动改的世界书（回退版本、AI 合并、同一角色合并）：{layer, type, category, ...}，第 layer 层算完后套上，后面的层在这个基础上接着改
            wbEdits: [],
            wbEditsVer: 0,
        };

        /** 把一条手动修改套到世界书上（原地改） */
        function applyWbEdit(wb, ed) {
            if (ed.type === 'batch') {
                for (const x of ed.edits || []) applyWbEdit(wb, x);
                return;
            }
            const cat = ed.category;
            if (!cat) return;
            if (ed.type === 'edit' || ed.type === 'delete' || ed.type === 'config') {
                const items = wb[cat];
                const key = items && findEntryByKey(wb, cat, ed.name, ed.keys || []);
                if (!key || !items[key]) return;
                const e = items[key];
                if (ed.type === 'delete') {
                    delete items[key];
                    return;
                }
                if (ed.type === 'config') {
                    const c = {};
                    for (const [k, v] of Object.entries(ed.cfg || {})) if (v !== null && v !== undefined && v !== '') c[k] = v;
                    if (Object.keys(c).length) e._cfg = c;
                    else delete e._cfg;
                    return;
                }
                if (ed.content !== undefined) e.内容 = String(ed.content || '');
                const newName = String(ed.newName || '').trim();
                if (ed.newKeys) e.关键词 = uniq([newName || key, ...splitKeys(ed.newKeys)]);
                if (newName && newName !== key && !items[newName]) {
                    if (!ed.newKeys) e.关键词 = uniq([newName, ...(e.关键词 || [])]);
                    wb[cat] = Object.fromEntries(Object.entries(items).map(([n, v]) => [n === key ? newName : n, v]));
                }
                return;
            }
            wb[cat] = wb[cat] || {};
            wb[cat] = wb[cat] || {};
            const items = wb[cat];
            if (ed.type === 'set') {
                const existing = findEntryByKey(wb, cat, ed.name, ed.keys || []);
                const key = existing || ed.name;
                const e = items[key] || (items[key] = { 关键词: [ed.name], 内容: '' });
                e.内容 = String(ed.content || '');
                if (ed.keys && ed.keys.length) e.关键词 = uniq([...(e.关键词 || []), ...ed.keys]);
            } else if (ed.type === 'merge') {
                const names = (ed.names || []).filter((n) => items[n]);
                if (names.length < 2 && !(names.length === 1 && names[0] !== ed.mainName)) return;
                const keys = [];
                let role = '';
                for (const n of names) {
                    keys.push(n, ...(items[n].关键词 || []));
                    if (!role && items[n].定位) role = items[n].定位;
                }
                const base = items[ed.mainName] || {};
                const merged = { ...base, 关键词: uniq([ed.mainName, ...keys]), 内容: String(ed.content || base.内容 || '') };
                if (role && !merged.定位) merged.定位 = role;
                for (const n of names) if (n !== ed.mainName) delete items[n];
                items[ed.mainName] = merged;
            }
        }

        function initialState() {
            return {
                aliases: mergeAliases(settings.protagonistAliases, [], {
                    protagonistName: settings.protagonistName,
                    blacklist: settings.aliasBlacklist,
                keep: settings.protagonistAliases,
                    target: aliasTargetOf(settings),
                }),
                worldbook: clone(cfg.seedWorldbook || {}),
                tables: settings.tablesEnabled && cfg.tableTemplate ? createTableState(cfg.tableTemplate) : null,
                divergence: { active: false, startLayer: -1, notes: [], facts: manualFactsAt(0, []) },
                summaries: [],
                glossary: normalizeGlossary(cfg.seedGlossary),
                protagonist: '', // 没填主角原名时，AI 认出来的主角
            };
        }

        /** 剧情地图里这一层的安排；没有任何改写要求时返回 null */
        function userPlanOf(i) {
            const p = typeof cfg.planFor === 'function' ? cfg.planFor(i) : null;
            if (!p) return null;
            const up = {
                instruction: String(p.instruction || '').trim(),
                outline: String(p.outline || '').trim(),
                insert: String(p.insert || '').trim(),
                condense: !!p.condense,
                resume: !!p.resume,
                skip: !!p.skip,
            };
            return up.instruction || up.outline || up.insert || up.condense || up.resume || up.skip ? up : null;
        }
        const planRewrites = (up) => !!(up && (up.instruction || up.outline || up.insert || up.condense));

        /** 用户在账本里手动加的事实：from 是从第几层（0 开始）起生效，到那层之前合进账本 */
        function manualFactsAt(from, facts) {
            const list = (cfg.ledgerManual || []).filter((m) => m && Number(m.from) === from && String(m.text || '').trim());
            if (!list.length) return facts;
            return mergeFacts(facts, { add: list.map((m) => String(m.text).trim()), layer: from - 1, manual: true });
        }

        /** 用户在术语表里删掉的词，AI 之后再报也不收 */
        function keptTerms(terms) {
            const removed = new Set(cfg.glossaryRemoved || []);
            return removed.size ? normalizeGlossary(terms).filter((t) => !removed.has(t.source)) : terms;
        }

        /** 有预设条目时按条目拼，否则用旧的消息链 */
        function buildMessages(prompt) {
            return cfg.preset ? assemblePresetMessages(cfg.preset, prompt, cfg.substitute) : applyMessageChain(prompt, cfg.messageChain);
        }

        /** 用已完成的层从头重放出状态。确定性的，不调 AI。 */
        // replay 的中间状态缓存：cache[k] 是合并完前 k 层后的状态，refs[k-1] 记下当时用的是哪个结果对象。
        // 某层结果被替换（重做、重跑、恢复任务）或设置变了，从那里往后重新算，免得上千层时每层都从头算一遍。
        const replayCache = { sig: '', states: [], refs: [] };

        function replay(upTo) {
            // 预设方案库、模型列表和重放结果无关，又可能有几 MB：不算进签名（每次重放都要拼一遍签名）
            const sig = JSON.stringify(settings, (k, v) => (k === 'presetLibrary' || k === 'apiModels' ? undefined : v)) + '|' + E.layers.length + '|' + (E.wbEditsVer || 0);
            const gloss = cfg.seedGlossary;
            const removed = cfg.glossaryRemoved;
            const ledger = [cfg.ledgerManual, cfg.ledgerRemoved];
            if (replayCache.sig !== sig || replayCache.tpl !== cfg.tableTemplate || replayCache.seed !== cfg.seedWorldbook || replayCache.gloss !== gloss || replayCache.removed !== removed || replayCache.ledger?.[0] !== ledger[0] || replayCache.ledger?.[1] !== ledger[1]) {
                Object.assign(replayCache, { sig, tpl: cfg.tableTemplate, seed: cfg.seedWorldbook, gloss, removed, ledger, states: [], refs: [] });
            }
            let k = 0;
            const max = Math.min(upTo, replayCache.states.length - 1);
            while (k < max && replayCache.refs[k] === E.results[k]) k++;
            if (k === upTo && k > 0) return replayCache.states[k];
            let st = k > 0 ? replayCache.states[k] : initialState();
            if (k < replayCache.refs.length && replayCache.refs[k] !== E.results[k]) {
                replayCache.states.length = k + 1;
                replayCache.refs.length = k;
            }
            replayCache.states[k] = st;
            for (let i = k; i < upTo; i++) {
                const r = E.results[i];
                if (!r || r.status !== 'done') break;
                const c = commit(st, i, r);
                st = c.state;
                // 表格操作按当前规则重算（比如插件更新后能认出的表名多了），存下的结果跟着改，导出和「表格提示」才一致
                r.tableActions = c.out.tableActions;
                r.tableLog = c.out.tableLog;
                replayCache.refs[i] = r;
                replayCache.states[i + 1] = st;
            }
            return st;
        }

        function eventRowsOf(st) {
            if (!st.tables) return [];
            const ev = st.tables.template.tables.find((t) => t.name === settings.tableRoles.eventTable);
            return ev ? st.tables.rows[ev.index] : [];
        }

        function needsBigSummary(st) {
            return !!st.tables && eventRowsOf(st).length >= (Number(settings.tableRoles.summaryThreshold) || 20);
        }

        /** 把一层结果合进状态。返回新状态和本层产物。 */
        function commit(st, i, r) {
            const p = r.parsed;
            const layer = E.layers[i];
            const next = {
                aliases: st.aliases,
                worldbook: st.worldbook,
                tables: st.tables,
                // 浅拷贝：notes、facts 下面都是换成新数组，不在原数组上改（前面几层的状态还共用着它们）
                divergence: { ...st.divergence },
                summaries: st.summaries.concat([{ layer: i, title: p.title, summary: p.summary }]),
                glossary: layer.translate && settings.glossaryEnabled ? mergeGlossary(st.glossary, keptTerms(p.terms)) : st.glossary,
                // 第一次认出来的就定下来，后面的层不再改
                protagonist: st.protagonist || (settings.protagonistName ? '' : p.protagonist || ''),
                // 到这层为止出了几楼（跳过的层不出楼）、下一条大总结从第几楼算起：填大总结的「楼层范围」用
                floors: (st.floors || 0) + (r.skipped ? 0 : 1),
                summaryFrom: st.summaryFrom || 0,
            };
            const floorNo = st.floors || 0;
            const bigSummary = r.askedBigSummary ? p.bigSummary : '';
            next.aliases = mergeAliases(st.aliases, p.aliases, {
                protagonistName: protagonistOf(settings, next),
                blacklist: settings.aliasBlacklist,
                keep: settings.protagonistAliases,
                target: aliasTargetOf(settings),
            });
            if (settings.worldbookEnabled) {
                const cats = normalizeCategories(settings.worldbookCategories).filter((c) => c.enabled).map((c) => c.name);
                next.worldbook = mergeWorldbook(st.worldbook, p.worldbook, {
                    providedNames: new Set(r.providedNames || []),
                    categories: cats,
                    replaceOnly: settings.wbUpdateMode !== 'auto',
                }).worldbook;
                const edits = (E.wbEdits || []).filter((ed) => ed.layer === i);
                if (edits.length) {
                    // 手动修改是原地改的：合并出来的世界书和前面几层共用着没动的条目，先整本拷贝一份再改
                    next.worldbook = clone(next.worldbook);
                    for (const ed of edits) applyWbEdit(next.worldbook, ed);
                }
            }
            let tableActions = [];
            let tableLog = [];
            if (st.tables) {
                const plan = planTableActions(st, p.tableOps, {
                    roles: settings.tableRoles,
                    bigSummary,
                    // 这条总结写的是本层之前的事件：从上一次大总结之后的那一楼，到上一楼（楼号从 0 起，和酒馆里一样）
                    summaryRange: floorNo > 0 ? `${Math.min(st.summaryFrom || 0, floorNo - 1)}-${floorNo - 1}` : '',
                    heroNames: [protagonistOf(settings, next), aliasTargetOf(settings), settings.personaName],
                });
                tableActions = plan.actions;
                tableLog = plan.log;
                next.tables = simulateTableActions(st, tableActions);
                if (bigSummary && plan.summaryIndex >= 0) next.summaryFrom = floorNo;
            }
            const d = next.divergence;
            let divergenceStart = false;
            const useRewrite = !!p.rewrittenText && (d.active || p.divergence.triggered || !!r.planRewrite);
            if (!d.active && (p.divergence.triggered || (r.planRewrite && useRewrite))) {
                d.active = true;
                d.startLayer = i;
                divergenceStart = true;
            }
            if (useRewrite) d.notes = (d.notes || []).concat([{ layer: i, note: p.divergence.note || p.divergence.rule || '改写' }]);
            // 事实账本：只收真正改写了的层报的事实；作废的随时可以删。接回原文后账本照样留着
            d.facts = mergeFacts(d.facts || [], {
                add: useRewrite ? p.divergence.facts || [] : [],
                drop: p.divergence.dropFacts || [],
                layer: i,
                removed: new Set(cfg.ledgerRemoved || []),
            });
            d.facts = manualFactsAt(i + 1, d.facts);
            const inDivergence = d.active;
            if (d.active && p.divergence.resume && !divergenceStart) {
                d.active = false;
            }
            // 剧情地图里标了「从这层接回原文」：这层写完就算接回，起点层也一样
            if (d.active && r.planResume) d.active = false;
            return {
                state: next,
                out: { tableActions, tableLog, divergenceStart, inDivergence: inDivergence || useRewrite, useRewrite, layer },
            };
        }

        function prepare(text) {
            const cleaned = cleanText(text, adPatternsFor(settings), settings.adRemovePrevLine, settings.chapterRegex, {
                inlinePatterns: settings.inlineAdPatterns,
                repeatLimit: settings.repeatParaLimit,
                repeatMinChars: settings.repeatParaMinChars,
                keepLines: settings.cleanKeep,
            });
            E.stats.cleanedLines = cleaned.removed;
            E.stats.repeatedLines = cleaned.repeated;
            E.stats.inlineAds = cleaned.inlineRemoved;
            E.stats.emptyChapters = cleaned.emptyChapters;
            E.stats.cleanLog = cleaned.log;
            const paras = splitParagraphs(cleaned.text);
            // 重新分层时，每层提前写好的提示词按这层第一段对回去
            const notes = new Map((E.layers || []).filter((l) => l.note && l.paras && l.paras[0]).map((l) => [l.paras[0].text, l.note]));
            E.layers = splitLayers(paras, { ...settings, wholeChapters: !!cfg.compareSource });
            for (const l of E.layers) if (l.paras[0] && notes.has(l.paras[0].text)) l.note = notes.get(l.paras[0].text);
            const foreign = detectForeign(cleaned.text);
            E.layers.forEach((l) => {
                l.foreign = foreign;
                syncTranslateMode(l);
            });
            const translate = E.layers.length ? !!E.layers[0].translate : false;
            E.stats.translate = translate;
            E.stats.chapterUnit = detectChapterUnit(E.layers.flatMap((l) => l.chapters || []));
            E.stats.images = (cleaned.text.match(IMAGE_MARKER_RE) || []).length;
            E.results = E.layers.map(() => null);
            emit('prepared', { layers: E.layers.length, removed: cleaned.removed, repeated: cleaned.repeated, inlineAds: cleaned.inlineRemoved, emptyChapters: cleaned.emptyChapters, translate, images: E.stats.images });
            return E.layers;
        }

        /**
         * 小说更新了：读新版全文，在里面找到旧内容的结尾，只把后面新增的部分分层接在后面。
         * 已有的层和结果一律不动。返回 { added, from }；找不到旧结尾时抛错。
         */
        function appendText(text) {
            if (!E.layers || !E.layers.length) throw new Error('还没有分层，直接导入就行');
            const cleaned = cleanText(text, adPatternsFor(settings), settings.adRemovePrevLine, settings.chapterRegex, {
                inlinePatterns: settings.inlineAdPatterns,
                repeatLimit: settings.repeatParaLimit,
                repeatMinChars: settings.repeatParaMinChars,
                keepLines: settings.cleanKeep,
            });
            const fresh = splitParagraphs(cleaned.text);
            const old = E.layers.flatMap((l) => l.paras.map((p) => p.text));
            const norm = (t) => String(t || '').replace(/\s+/g, '');
            const oldN = old.map(norm);
            const newN = fresh.map(norm);
            // 从旧内容最后一段往前试（旧文件最后一段可能是半截），要求前面连着 3 段也对得上
            let cut = -1;
            let oldAt = -1;
            for (let back = 0; back < Math.min(30, old.length) && cut < 0; back++) {
                const m = old.length - 1 - back;
                if (!oldN[m]) continue;
                for (let j = newN.length - 1; j >= 0; j--) {
                    if (newN[j] !== oldN[m]) continue;
                    let ok = true;
                    for (let d = 1; d <= 3 && m - d >= 0; d++) if (newN[j - d] !== oldN[m - d]) ok = false;
                    if (ok) {
                        cut = j;
                        oldAt = m;
                        break;
                    }
                }
            }
            if (cut < 0) throw new Error('新文件里找不到已导入部分的结尾，可能不是同一本书，或者前面的内容改动太大');
            // 旧内容最后几段在新文件里也有的，跳过
            let k = cut + 1;
            for (let m = oldAt + 1; m < old.length && k < fresh.length && newN[k] === oldN[m]; m++) k++;
            const tail = fresh.slice(k);
            if (!tail.join('').trim()) return { added: 0, from: E.layers.length };
            const base = E.layers.length;
            // 不能用 Math.max(...数组)：大书有十几万段，展开成参数会爆栈
            let idBase = 0;
            for (const l of E.layers) for (const p of l.paras) if ((p.id || 0) > idBase) idBase = p.id;
            const add = splitLayers(tail, { ...settings, wholeChapters: !!cfg.compareSource }).map((l, n) => ({
                ...l,
                index: base + n,
                paras: l.paras.map((p) => ({ ...p, id: p.id + idBase })),
            }));
            const foreign = detectForeign(tail.join('\n'));
            add.forEach((l) => {
                l.foreign = foreign;
                syncTranslateMode(l);
            });
            E.layers = E.layers.concat(add);
            E.results = E.results.concat(add.map(() => null));
            E.stats.images = (cleaned.text.match(IMAGE_MARKER_RE) || []).length;
            emit('prepared', { layers: E.layers.length, appended: add.length });
            return { added: add.length, from: base };
        }

        // 翻译模式按当前设置算：开关改了不用重新分层，下一次跑（含重 roll）这层就按新模式
        // full：中文小说也像翻译一样整层输出正文，不用补丁（用来对比输出量）
        function syncTranslateMode(l) {
            if (!l) return;
            if (typeof l.foreign !== 'boolean') l.foreign = detectForeign(l.paras.map((p) => p.text).join('\n'));
            const mode = settings.translateMode;
            l.fullZh = mode === 'full' && !l.foreign;
            l.translate = mode === 'on' || mode === 'full' || (mode === 'auto' && l.foreign);
        }

        // ---------- 对照原文校对：每层对应的外文原文章节 ----------
        let cmpCache = null;

        /** 外文原文的章节和本书各章对齐。没选原文、没加载对齐模块返回 null */
        function compareMap() {
            const src = cfg.compareSource;
            const PR = root.NovelImporterProofread;
            if (!src || !PR || !E.layers.length) return null;
            const lastL = E.layers[E.layers.length - 1];
            const sig = [src.length, E.layers.length, lastL.paras.length, lastL.paras.length ? lastL.paras[lastL.paras.length - 1].id : 0, settings.compareRegex, settings.chapterRegex].join('|');
            if (cmpCache && cmpCache.sig === sig && cmpCache.src === src) return cmpCache;
            const regex = safeRegex(settings.chapterRegex);
            const tch = [];
            const inLayer = E.layers.map(() => []);
            let cur = null;
            E.layers.forEach((l, li) => {
                // 上一层没写完的那一章接着算进这层（这层只有它的一部分）
                if (cur) inLayer[li].push({ k: tch.length - 1, partial: true });
                l.paras.forEach((p) => {
                    if (isChapterTitle(p.text, regex)) {
                        cur = { title: p.text, key: PR.chapterKey(p.text), chars: 0 };
                        tch.push(cur);
                        inLayer[li].push({ k: tch.length - 1, partial: false });
                    } else {
                        if (!cur) {
                            cur = { title: '', key: { kind: 'pre' }, chars: 0 };
                            tch.push(cur);
                            inLayer[li].push({ k: tch.length - 1, partial: false });
                        }
                        cur.chars += PR.countChars(p.text);
                    }
                });
            });
            const sLines = PR.normalizeLines(src);
            const sch = PR.splitChapters(sLines, settings.compareRegex || PR.DEFAULT_SOURCE_CHAPTER_REGEX);
            const al = PR.alignChapters(sch, tch);
            const tToS = new Map(al.pairs.map((p) => [p.t, p]));
            // 一章在下一层接着写时，partial 的那层也要整章原文
            const layerHasRest = E.layers.map((_l, li) => inLayer[li].map((x) => ({ ...x, partial: x.partial || (li + 1 < E.layers.length && inLayer[li + 1].some((y) => y.partial && y.k === x.k)) })));
            cmpCache = { sig, src, sLines, sch, tch, al, tToS, inLayer: layerHasRest };
            return cmpCache;
        }

        /** 第 i 层要带的外文原文：{text, titles, missing, partial, odd}；没有返回 null */
        function compareFor(i) {
            const m = compareMap();
            if (!m || !m.inLayer[i]) return null;
            const blocks = [];
            const titles = [];
            const missing = [];
            let partial = false;
            let odd = false;
            for (const x of m.inLayer[i]) {
                const t = m.tch[x.k];
                const p = m.tToS.get(x.k);
                if (!p) {
                    if (t.chars) missing.push(t.title || '（第一章之前）');
                    continue;
                }
                const c = m.sch[p.s];
                const body = m.sLines.slice(c.start, c.end).map((l) => l.trim()).filter(Boolean).join('\n');
                if (!body) continue;
                blocks.push(body);
                titles.push(c.title || '（开头）');
                partial = partial || x.partial;
                odd = odd || !!p.odd;
            }
            if (!blocks.length) return { text: '', titles, missing, partial, odd };
            return { text: blocks.join('\n\n'), titles, missing, partial, odd };
        }

        /** 对齐情况，给界面显示：原文多少章、对上多少、两边各多出哪些、字数可疑的 */
        function compareInfo() {
            const m = compareMap();
            if (!m) return null;
            const name = (c) => c.title || '（第一章之前）';
            return {
                sourceChapters: m.sch.length,
                chapters: m.tch.length,
                pairs: m.al.pairs.map((p) => ({ source: name(m.sch[p.s]), target: name(m.tch[p.t]), sourceChars: m.sch[p.s].chars, targetChars: m.tch[p.t].chars, odd: !!p.odd })),
                onlySource: m.al.onlySource.map((k) => name(m.sch[k])),
                onlyTarget: m.al.onlyTarget.filter((k) => m.tch[k].chars).map((k) => name(m.tch[k])),
            };
        }

        /**
         * 撤销第 i 层的一条校对改动（k 是它在 parsed.patches 里的下标）：正文里换回原来那句，可以用「撤销」恢复。
         * 返回新结果；找不到改动后的句子（之后又被手动改过）时抛错。
         */
        function revertFix(i, k) {
            if (E.running || E.editing.has(i)) throw new Error('这层正在处理中');
            const r = E.results[i];
            const pt = r && r.parsed && r.parsed.patches && r.parsed.patches[k];
            if (!pt || !pt.fix || pt.reverted) throw new Error('没有这条校对改动');
            const marked = markedParas(i);
            const back = pt.op === 'replace' ? pt.anchor : '';
            const swap = (arr, from, to) => {
                if (!arr) return null;
                const hits = [];
                arr.forEach((p, n) => {
                    let at = p.indexOf(from);
                    while (at >= 0 && hits.length < 2) {
                        hits.push({ n, at });
                        at = p.indexOf(from, at + 1);
                    }
                });
                if (hits.length !== 1) return null;
                const out = arr.slice();
                const h = hits[0];
                out[h.n] = out[h.n].slice(0, h.at) + to + out[h.n].slice(h.at + from.length);
                return out;
            };
            const patches = r.parsed.patches.slice();
            patches[k] = { ...pt, reverted: true };
            // 正文还是补丁原样打出来的样子（没手动改过）：去掉这条重新打一遍，同样的句子出现几次也不会撤错
            const layer = E.layers[i];
            const rules = r.appliedReplace ? parseWordReplace(r.appliedReplace) : [];
            const build = (list) => {
                const out = applyPatches(layer.paras, list.filter((x) => !x.reverted), { maxPatchChars: settings.maxPatchChars, nameForms: r.patchNames }).paras;
                return rules.length ? out.map((t) => applyWordReplace(t, rules)) : out;
            };
            if (layer && !(r.patchStats && r.patchStats.rewritten) && build(r.parsed.patches).join('\n') === (r.finalParas || []).join('\n')) {
                const nr = { ...r, parsed: { ...r.parsed, patches }, finalParas: build(patches), markedParas: null };
                pushUndo(nr, r, '撤销校对改动');
                E.results[i] = nr;
                emit('layer-done', { index: i, result: nr });
                return nr;
            }
            let finalParas = null;
            let markedNew = null;
            if (pt.op === 'replace') {
                // 用前后文定位更稳：AI 改的句子可能在别处也出现
                finalParas = swap(r.finalParas, pt.text, back);
                markedNew = marked ? swap(marked, MARK_OPEN + pt.text + MARK_CLOSE, back) : null;
            } else {
                finalParas = swap(r.finalParas, pt.anchor + pt.text, pt.anchor);
                markedNew = marked ? swap(marked, pt.anchor + MARK_OPEN + pt.text + MARK_CLOSE, pt.anchor) : null;
            }
            if (!finalParas) throw new Error('这层之后又改过，正文里这句出现了不止一处或找不到了，没法单独撤销，可以手动编辑这层');
            const nr = { ...r, parsed: { ...r.parsed, patches }, finalParas, markedParas: markedNew && stripMarks(markedNew.join('\n')) === finalParas.join('\n') ? markedNew : null };
            pushUndo(nr, r, '撤销校对改动');
            E.results[i] = nr;
            emit('layer-done', { index: i, result: nr });
            return nr;
        }

        function buildRequest(i, st, extra = {}) {
            const layer = E.layers[i];
            syncTranslateMode(layer);
            const layerText = layer.paras.map((p) => p.text).join('\n');
            const rel = settings.worldbookEnabled ? selectRelevantEntries(st.worldbook, layerText, settings.worldbookContextChars) : [];
            const askBig = needsBigSummary(st);
            const prev = i > 0 ? E.results[i - 1] : null;
            const prevDone = prev && prev.status === 'done';
            const tailN = Math.max(0, Number(settings.prevTailChars) || 0);
            const prevTail = prevDone && tailN && prev.finalParas ? tailText(splitBodyBlocks(prev.finalParas.join('\n'), settings.bodyTag, inlineTagList(settings)).body, tailN) : '';
            // 翻译时把上一层原文结尾也带上同样字数，AI 对照着看上一层最后几句有没有漏译
            const prevSourceTail = prevTail && i > 0 && E.layers[i - 1].translate ? tailText(E.layers[i - 1].paras.map((p) => p.text).join('\n'), tailN) : '';
            // 像表格一样带「最新的一份」：上一层没输出这个标签，就往前找最近一次有的，状态不会断
            const carryTags = uniq(splitTagList(settings.carryTags).concat(parseCustomTags(settings.customTags).map((t) => t.tag)))
                .map((tag) => {
                    for (let k = i - 1; k >= 0; k--) {
                        const r = E.results[k];
                        if (!r || r.status !== 'done') continue;
                        const x = extractTag(r.raw, tag);
                        if (x.closed && x.content) return { tag, content: x.content, layer: k };
                    }
                    return null;
                })
                .filter(Boolean);
            // 用户在界面里改过这一层的提示词就直接用改过的（预设部分照常套）
            const prompt = typeof extra.customPrompt === 'string' && extra.customPrompt.trim() ? extra.customPrompt : buildLayerPrompt(layer, settings, st, {
                outputRules: typeof cfg.outputRules === 'string' ? cfg.outputRules : '',
                prevTail,
                prevSourceTail,
                carryTags,
                compare: compareFor(i),
                userPlan: userPlanOf(i),
                ...extra,
                needBigSummary: askBig,
                eventRows: askBig ? eventRowsOf(st) : [],
            });
            return {
                prompt,
                messages: buildMessages(prompt),
                providedNames: rel.map((x) => `${x.category}/${x.name}`),
                askedBigSummary: askBig,
            };
        }

        /**
         * 记一次请求的用量。callModel 可以只回字符串，也可以回 {text, usage}：
         * usage 是接口返回的真实用量（OpenAI 的 prompt_tokens/completion_tokens 或 Claude 的 input_tokens/output_tokens），
         * 没有就按字数估算。r 是层结果，记到 r.tokens 里；返回回复文本。
         */
        function addUsage(r, messages, res) {
            const text = typeof res === 'string' ? res : String((res && res.text) || '');
            const u = res && typeof res === 'object' ? res.usage : null;
            const real = !!(u && (u.prompt_tokens || u.input_tokens || u.completion_tokens || u.output_tokens));
            const input = real ? Number(u.prompt_tokens || u.input_tokens || 0) : estimateTokens(messages.map((m) => m.content).join('\n'));
            const output = real ? Number(u.completion_tokens || u.output_tokens || 0) : estimateTokens(text);
            const cached = real ? Number((u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || u.cache_read_input_tokens || u.prompt_cache_hit_tokens || 0) : 0;
            E.stats.inputTokens += input;
            E.stats.outputTokens += output;
            E.stats.cachedTokens = (E.stats.cachedTokens || 0) + cached;
            if (!real) E.stats.estimated = true;
            if (r) {
                const t = r.tokens || (r.tokens = { input: 0, output: 0, cached: 0, calls: 0, estimated: false });
                t.input += input;
                t.output += output;
                t.cached += cached;
                t.calls++;
                if (!real) t.estimated = true;
            }
            return text;
        }

        /**
         * 发一次请求并把原始输出记在 r.calls 里（每次请求一条：用途、第几次、原始输出或错误、用量），
         * 给界面逐次查看。keepRequest 时连发出去的消息一起存（修格式那种小请求）。
         */
        async function callAndLog(r, messages, info, keepRequest) {
            const rec = { purpose: info.purpose || 'layer', attempt: info.attempt || 0, time: Date.now() };
            if (keepRequest) rec.request = messages.map((m) => ({ role: m.role, content: m.content }));
            if (r) (r.calls || (r.calls = [])).push(rec);
            const before = r && r.tokens ? { ...r.tokens } : { input: 0, output: 0, cached: 0 };
            try {
                const res = await cfg.callModel(messages, info);
                const text = addUsage(r, messages, res);
                rec.raw = text;
                if (res && typeof res === 'object' && res.think) rec.think = String(res.think);
                // 接口说到了最大输出长度（length），或者没等到任何结束标记连接就关了（noend）
                if (res && typeof res === 'object' && res.truncated) rec.truncated = String(res.truncated);
                if (r && r.tokens) rec.tokens = { input: r.tokens.input - before.input, output: r.tokens.output - before.output, cached: r.tokens.cached - before.cached, estimated: r.tokens.estimated };
                return text;
            } catch (e) {
                rec.error = String(e.message || e);
                throw e;
            }
        }

        /**
         * 整条替换模式下，AI 给没发全文的旧条目写了本层的新信息：单独发一次请求（只带旧内容和新信息，不带原文，很省），
         * 让 AI 合成完整的一条，替换 parsed 里的内容，并把这条记进 providedNames，合并时按整条替换（改名也照常改）。
         * 请求失败就保持原样：只改名、加关键词，内容不动。
         */
        async function mergeUnseenEntries(i, st, parsed, r) {
            if (!settings.worldbookEnabled || settings.wbUpdateMode === 'auto') return;
            const provided = new Set(r.providedNames || []);
            const wb = st.worldbook || {};
            const todo = [];
            for (const [cat, items] of Object.entries(parsed.worldbook || {})) {
                if (!items || typeof items !== 'object' || Array.isArray(items)) continue;
                for (const [rawName, item] of Object.entries(items)) {
                    if (!item || typeof item !== 'object') continue;
                    const name = String(rawName).trim();
                    const keys = uniq(Array.isArray(item.关键词) ? item.关键词 : item.关键词 ? [item.关键词] : []);
                    const add = String(item.内容 || '').trim();
                    if (!name || !add || /^(改名|无|没有)[。.]?$/.test(add)) continue;
                    const existing = findEntryByKey(wb, cat, name, keys);
                    if (!existing) continue;
                    const old = String((wb[cat][existing] || {}).内容 || '');
                    // 给了全文的条目，AI 也常常只写「本层新增：……」：整条替换会把旧内容冲掉，同样走合并
                    if (item._merged || item._append) continue;
                    if (provided.has(`${cat}/${existing}`) && !looksLikeOnlyNew(add, old, item)) continue;
                    todo.push({ key: `${cat}/${existing}`, item, old, add });
                }
            }
            if (!todo.length) return;
            const prompt = `下面是世界书里的旧条目，和刚读完的一层小说里得到的新信息。把新信息合进旧条目，每条写成完整的一条：
- 旧内容里仍然成立的信息都保留，和新信息冲突的以新信息为准
- 格式、写法照旧条目，不要加「追加」「更新」这类字样
- 只输出一个 JSON 对象，键是下面的条目名（原样照抄），值是合并后的完整内容；不要写别的

${todo.map((t) => `### ${t.key}\n【旧内容】\n${t.old}\n【本层新信息】\n${t.add}`).join('\n\n')}`;
            try {
                if (E.stopRequested) throw new Error('ABORTED');
                const messages = [
                    { role: 'system', content: '你是世界书条目整理工具。只把新信息合进旧条目，输出 JSON，不写任何别的话。' },
                    { role: 'user', content: prompt },
                ];
                const out = parseLooseJson(await callAndLog(r, messages, { layer: i, attempt: 0, prompt, purpose: 'wb-merge' }, true));
                const done = [];
                const missed = [];
                for (const t of todo) {
                    const v = out && typeof out[t.key] === 'string' ? out[t.key].trim() : '';
                    if (!v) {
                        t.item._append = true;
                        missed.push(t.key);
                        continue;
                    }
                    t.item.内容 = v;
                    t.item._merged = true;
                    provided.add(t.key);
                    done.push(t.key);
                }
                r.providedNames = [...provided];
                if (done.length) {
                    parsed.warnings.push(`世界书：${done.join('、')} AI 只写了本层新信息，已另外和旧内容合并成完整一条`);
                    emit('layer-warn', { index: i, warnings: [parsed.warnings[parsed.warnings.length - 1]] });
                }
                if (missed.length) emit('layer-warn', { index: i, warnings: [`世界书：${missed.join('、')} 没合并成功，新信息先接在旧内容后面，之后发全文时再整条更新`] });
            } catch (e) {
                if (String(e.message || e) === 'ABORTED' || E.stopRequested) throw new Error('ABORTED');
                for (const t of todo) t.item._append = true;
                emit('layer-warn', { index: i, warnings: [`世界书合并旧条目失败（${String(e.message || e)}），新信息先接在旧内容后面，之后发全文时再整条更新：${todo.map((t) => t.key).join('、')}`] });
            }
        }

        /** 把坏掉的 JSON 块单独发给 AI 修，返回替换好的回复；请求失败就原样返回 */
        async function repairJsonBlocks(i, raw, errors, r) {
            const tags = JSON_TAGS.filter((t) => errors.includes(`<${t}> 不是合法 JSON`));
            const blocks = tags.map((t) => `<${t}>\n${extractTag(raw, t).content}\n</${t}>`).join('\n\n');
            const prompt = `下面几段本该是 JSON，但格式写坏了，解析不了。请只修正格式，让每段都是能被 JSON.parse 解析的合法 JSON：
- 键和字符串一律用英文双引号，字符串里的双引号写成 \\"，换行写成 \\n
- 不要尾逗号、注释、代码块标记
- 内容一个字都不要改、不要增删条目
- 原样保留外面的标签，只输出这几段，别的什么都不要写

${blocks}`;
            try {
                if (E.stopRequested) throw new Error('ABORTED');
                // 不套用户的预设：预设里的角色扮演规则会让 AI 去写正文而不是修格式
                const messages = [
                    { role: 'system', content: '你是 JSON 格式修复工具。只修格式，不改内容，只输出修好的几段，不写任何别的话。' },
                    { role: 'user', content: prompt },
                ];
                const fixed = await callAndLog(r, messages, { layer: i, attempt: 0, prompt, purpose: 'repair' }, true);
                let out = raw;
                for (const t of tags) {
                    const x = extractTag(fixed, t);
                    if (x.closed && x.content) out = replaceTag(out, t, x.content);
                }
                return out;
            } catch (e) {
                // 修格式的请求进行中点了停止：这层不能就这么记成完成（坏的那块会直接丢掉）
                if (String(e.message || e) === 'ABORTED' || E.stopRequested) throw new Error('ABORTED');
                emit('layer-repair-failed', { index: i, error: String(e.message || e) });
                return raw;
            }
        }

        async function processLayer(i, extra = {}) {
            const st = replay(i);
            const up = userPlanOf(i);
            // 剧情地图里标了跳过：不调 AI、不出楼层，状态原样往下传
            if (up && up.skip && !extra.customPrompt && !extra.feedback) {
                const r = {
                    status: 'done',
                    skipped: true,
                    attempts: 0,
                    calls: [],
                    raw: '',
                    finalParas: [],
                    patchStats: { applied: 0, failed: [], addedChars: 0, rewritten: false },
                    parsed: {
                        ok: true, errors: [], warnings: [], title: '（跳过）', summary: '', patches: [], badPatchLines: [], rewrittenText: null, markedText: null,
                        divergence: { triggered: false, rule: '', note: '', resume: false, facts: [], dropFacts: [] },
                        aliases: [], worldbook: {}, tableOps: {}, bigSummary: '', terms: [], protagonist: '',
                    },
                    ms: 0,
                };
                E.results[i] = r;
                const c = commit(st, i, r);
                r.tableActions = c.out.tableActions;
                r.tableLog = c.out.tableLog;
                emit('layer-done', { index: i, result: r });
                return r;
            }
            const req = buildRequest(i, st, extra);
            const startedAt = Date.now();
            const r = {
                status: 'running',
                attempts: 0,
                providedNames: req.providedNames,
                askedBigSummary: req.askedBigSummary,
                // 发出去的提示词：prompt 是本模块拼的任务部分（可以改了重做），request 是套上预设后的完整消息
                prompt: req.prompt,
                request: req.messages.map((m) => ({ role: m.role, content: m.content })),
                customPrompt: typeof extra.customPrompt === 'string' && extra.customPrompt.trim() ? true : undefined,
                // 剧情地图里给这层定了改写安排：整层改写、审阅时停下
                planRewrite: planRewrites(up) || undefined,
                planResume: (up && up.resume) || undefined,
            };
            E.results[i] = r;
            emit('layer-start', { index: i });
            let lastErr = null;
            for (let attempt = 0; attempt <= settings.retries; attempt++) {
                if (E.stopRequested) throw new Error('ABORTED');
                r.attempts = attempt + 1;
                let raw;
                try {
                    raw = await callAndLog(r, req.messages, { layer: i, attempt, prompt: req.prompt });
                } catch (e) {
                    // 点了停止，请求被掐断：这不是这层失败，照「已停止」处理（这层回到没开始）
                    if (E.stopRequested) throw new Error('ABORTED');
                    lastErr = e;
                    emit('layer-retry', { index: i, attempt, error: String(e.message || e) });
                    continue;
                }
                const layerNow = E.layers[i];
                const popts = { translate: !!layerNow.translate, bodyTag: settings.bodyTag, sourceChars: layerNow.chars };
                let parsed = parseLayerResponse(raw, popts);
                const mainRec = r.calls[r.calls.length - 1];
                if (!parsed.ok) mainRec.problem = parsed.errors.join('；');
                // 正文没问题、只是 JSON 块写坏了：单独让 AI 修格式（只回几个 JSON，很省），
                // 修不好就丢掉坏的那几块，保住正文，不整层重写
                if (!parsed.ok && parsed.jsonOnly) {
                    emit('layer-repair', { index: i, error: parsed.errors.join('；') });
                    raw = await repairJsonBlocks(i, raw, parsed.errors, r);
                    parsed = parseLayerResponse(raw, popts);
                    if (!parsed.ok && parsed.jsonOnly) parsed = parseLayerResponse(raw, { ...popts, lenient: true });
                    if (parsed.warnings.length) emit('layer-warn', { index: i, warnings: parsed.warnings });
                    const fixRec = r.calls[r.calls.length - 1];
                    if (fixRec !== mainRec) fixRec.problem = parsed.ok ? (parsed.warnings.length ? `修好一部分：${parsed.warnings.join('；')}` : '') : parsed.errors.join('；');
                }
                if (!parsed.ok) {
                    lastErr = new Error(parsed.errors.join('；'));
                    emit('layer-retry', { index: i, attempt, error: lastErr.message });
                    continue;
                }
                // 要了却整块没写的段：接口说回复被截断了就算这次失败重来；否则至少提醒一声（以前是悄悄当成「没有更新」）
                const missing = missingBlocks(raw, req.prompt);
                if (missing.length) {
                    // 「没等到结束标记」不一定真断了（有的中转站从来不发结束标记）：重试过还是这样，最后一次就收下并提醒，不让这层失败
                    if (mainRec.truncated === 'length' || (mainRec.truncated && attempt < settings.retries)) {
                        const why = mainRec.truncated === 'length' ? '到了最大输出长度，可以调大「最大输出」或减小每层字数' : '没等到结束标记连接就断了';
                        lastErr = new Error(`回复被截断（${why}），缺 ${missing.join('、')}`);
                        mainRec.problem = lastErr.message;
                        emit('layer-retry', { index: i, attempt, error: lastErr.message });
                        continue;
                    }
                    parsed.warnings.push(`回复里没有 ${missing.join('、')}，这层对应的更新是空的（回复可能被截断，可以点「只重新输出 JSON」补上）`);
                    emit('layer-warn', { index: i, warnings: [parsed.warnings[parsed.warnings.length - 1]] });
                } else if (mainRec.truncated === 'length') {
                    parsed.warnings.push('回复到了最大输出长度被截断：要的几段都在，但最后一段可能没写完，检查一下这层的结尾');
                    emit('layer-warn', { index: i, warnings: [parsed.warnings[parsed.warnings.length - 1]] });
                }
                await mergeUnseenEntries(i, st, parsed, r);
                finishParsed(i, st, r, raw, parsed);
                r.status = 'done';
                // 这层用了多久（含重试、修格式），用来估算剩余时间
                r.ms = Date.now() - startedAt;
                emit('layer-done', { index: i, result: r });
                return r;
            }
            r.status = 'failed';
            r.error = String((lastErr && lastErr.message) || lastErr || '未知错误');
            emit('layer-failed', { index: i, error: r.error });
            return r;
        }

        /** 提示词里要了、回复里却整块没有的段（<改写判定>、<世界书>、<表格>） */
        function missingBlocks(raw, prompt) {
            const text = dropThinking(raw);
            const asked = String(prompt || '');
            return JSON_TAGS.filter((t) => asked.includes(`<${t}>`) && !extractTag(text, t).found).map((t) => `<${t}>`);
        }

        /** 解析成功的回复落到这层：打补丁或整层替换、提交世界书和表格（不改 status） */
        function finishParsed(i, st, r, raw, parsed) {
            r.raw = raw;
            r.parsed = parsed;
            r.warnings = parsed.warnings;
            const layer = E.layers[i];
            const useRewrite = !!parsed.rewrittenText && (layer.translate || st.divergence.active || parsed.divergence.triggered || r.planRewrite);
            if (parsed.rewrittenText && !useRewrite) {
                const w = '回复里有 <改写正文>，但 <改写判定> 没写触发，这层没有用它（楼层里是原文加补丁）；要用就按意见重做，或者手动编辑';
                if (!parsed.warnings.includes(w)) parsed.warnings.push(w);
            }
            if (useRewrite) {
                r.finalParas = ensureImageMarkers(layer.paras, splitParagraphs(parsed.rewrittenText));
                r.patchStats = { applied: 0, failed: [], addedChars: parsed.rewrittenText.length - layer.chars, rewritten: true, translated: !!layer.translate };
            } else {
                // 主角名的几种写法：AI 引用原句当锚点时常把原名写成 {{user}} 或用户名，宽松比对时互相换着试
                r.patchNames = nameFormsOf(st, parsed);
                const ap = applyPatches(layer.paras, parsed.patches, { maxPatchChars: settings.maxPatchChars, nameForms: r.patchNames });
                r.finalParas = ap.paras;
                r.patchStats = { applied: ap.applied, failed: ap.failed, addedChars: ap.addedChars, moved: ap.moved, loose: ap.loose, rewritten: false };
            }
            Object.assign(r, settleChangeMarks(r));
            const c = commit(st, i, r);
            r.tableActions = c.out.tableActions;
            r.tableLog = c.out.tableLog;
            r.divergenceStart = c.out.divergenceStart;
            r.inDivergence = c.out.inDivergence;
        }

        /**
         * 用「每次请求的原始输出」里第 k 次的正文请求结果当这层的结果（比如那次被误判失败了）。
         * 重新解析一遍，还不行就报错；能用就和重 roll 一样换上，可以撤销，后面的层保留。
         */
        async function adoptCall(i, k) {
            return runSingle(async () => {
                const r0 = E.results[i];
                const call = r0 && (r0.calls || [])[k];
                if (!call || (call.purpose && call.purpose !== 'layer') || !call.raw) throw new Error('这次不是正文请求，或者没有输出');
                const st = replay(i);
                const layer = E.layers[i];
                const popts = { translate: !!layer.translate, bodyTag: settings.bodyTag, sourceChars: layer.chars };
                let parsed = parseLayerResponse(call.raw, popts);
                if (!parsed.ok && parsed.jsonOnly) parsed = parseLayerResponse(call.raw, { ...popts, lenient: true });
                if (!parsed.ok) throw new Error(`这次的输出还是不能用：${parsed.errors.join('；')}`);
                const r = {
                    status: 'running',
                    attempts: r0.attempts,
                    providedNames: r0.providedNames,
                    askedBigSummary: r0.askedBigSummary,
                    prompt: r0.prompt,
                    request: call.request || r0.request,
                    customPrompt: r0.customPrompt,
                    planRewrite: r0.planRewrite,
                    planResume: r0.planResume,
                    calls: [...(r0.calls || [])],
                    tokens: r0.tokens ? { ...r0.tokens } : undefined,
                };
                E.results[i] = r;
                try {
                    await mergeUnseenEntries(i, st, parsed, r);
                    finishParsed(i, st, r, call.raw, parsed);
                } catch (e) {
                    r0.calls = r.calls;
                    E.results[i] = r0;
                    throw e;
                }
                r.status = 'done';
                r.ms = r0.ms;
                if (r0.status === 'done') pushUndo(r, r0, `用第 ${k + 1} 次输出`);
                emit('layer-done', { index: i, result: r });
                emit('run-end', { done: E.results.filter((x) => x && x.status === 'done').length, total: E.layers.length });
                return r;
            });
        }

        function shouldReview(r) {
            if (settings.reviewMode === 'every') return true;
            if (settings.reviewMode === 'divergence' && (r.divergenceStart || r.inDivergence || r.planRewrite)) return true;
            return false;
        }

        /** 从第一个没完成的层开始跑，直到结束、暂停、失败或需要审阅 */
        async function run() {
            if (E.running || E.editing.size) return;
            E.running = true;
            E.pauseRequested = false;
            E.stopRequested = false;
            emit('run-start', {});
            try {
                let sent = false;
                for (let i = 0; i < E.layers.length; i++) {
                    const r = E.results[i];
                    if (r && r.status === 'done') continue;
                    if (E.reviewing !== null) break;
                    if (E.pauseRequested || E.stopRequested) break;
                    // 层与层之间随机等一会儿（这次运行的第一层不等）
                    if (sent) {
                        const ms = layerDelayMs(settings);
                        if (ms > 0) {
                            emit('layer-wait', { index: i, ms });
                            await waitInterruptible(ms);
                            if (E.pauseRequested || E.stopRequested) break;
                        }
                    }
                    sent = true;
                    const res = await processLayer(i);
                    if (res.status === 'failed') {
                        emit('run-blocked', { index: i, error: res.error });
                        break;
                    }
                    if (shouldReview(res) || E.pauseAfterCurrent) {
                        E.pauseAfterCurrent = false;
                        E.reviewing = i;
                        emit('review', { index: i, result: res });
                        break;
                    }
                }
            } catch (e) {
                if (e.message !== 'ABORTED') emit('error', { error: String(e.message || e) });
            } finally {
                E.running = false;
                // 点了停止，写到一半的那层还标着「处理中」：改回未开始（和重新打开后看到的一样），不然列表里一直转圈
                E.results = E.results.map((r) => (r && r.status === 'running' ? null : r));
                emit('run-end', { done: E.results.filter((r) => r && r.status === 'done').length, total: E.layers.length });
            }
        }

        /** 等 ms 毫秒；中途点了暂停或停止就提前结束 */
        async function waitInterruptible(ms) {
            const sleep = cfg.sleep || ((t) => new Promise((res) => setTimeout(res, t)));
            const end = Date.now() + ms;
            while (Date.now() < end && !E.pauseRequested && !E.stopRequested) await sleep(Math.min(250, end - Date.now()));
        }

        /** 审阅通过：继续往下跑 */
        function accept() {
            E.reviewing = null;
        }

        /** 审阅不通过：带上修改意见重做这一层（之后的层作废） */
        async function reject(feedback) {
            return runSingle(() => rejectInner(feedback));
        }

        async function rejectInner(feedback) {
            const i = E.reviewing;
            if (i === null) return null;
            const prev = E.results[i];
            return redoLayer(i, { feedback, previousRaw: prev && prev.raw });
        }

        /**
         * 重做第 i 层（之后的层作废）。中途点了停止就把原来的结果放回去，什么都不丢。
         */
        /**
         * 重做第 i 层。opts.keepLater：只换这一层，后面的层保留（世界书、表格按新结果重算）；
         * 这时重做失败就把这层的旧结果放回去，不进审阅。
         */
        async function redoLayer(i, extra, opts = {}) {
            const keep = !!opts.keepLater;
            const saved = keep ? [E.results[i]] : E.results.slice(i);
            if (keep) E.results[i] = null;
            else for (let k = i; k < E.results.length; k++) E.results[k] = null;
            E.reviewing = null;
            const wasReviewing = saved[0] && saved[0].status === 'done' ? i : null;
            // 重做没成功（报错、格式一直坏、点了停止）：把原来的结果都放回去，这层和后面的层都不丢
            const restore = () => {
                saved.forEach((r, k) => (E.results[i + k] = r));
                if (!keep) E.reviewing = wasReviewing;
            };
            let res;
            // 失败、出错时这次的请求记录接到原结果上，「每次请求的原始输出」里看得到这次为什么没成
            const keepCalls = () => {
                const now = E.results[i];
                const back = saved[0];
                if (!back || !now || now === back || !now.calls) return;
                back.calls = (back.calls || []).concat(now.calls.filter((c) => !(back.calls || []).includes(c)));
            };
            try {
                res = await processLayer(i, extra);
            } catch (e) {
                keepCalls();
                restore();
                if (e.message !== 'ABORTED') {
                    if (!keep && wasReviewing !== null) emit('review', { index: i, result: E.results[i] });
                    throw e;
                }
                emit('run-end', { done: E.results.filter((r) => r && r.status === 'done').length, total: E.layers.length });
                return null;
            }
            const label = extra.feedback ? '按要求重做' : extra.customPrompt ? '改提示词重做' : '重 roll';
            if (res.status === 'done') pushUndo(res, saved[0], label);
            if (keep) {
                if (res.status !== 'done' && saved[0]) {
                    keepCalls();
                    E.results[i] = saved[0];
                }
                emit('run-end', { done: E.results.filter((r) => r && r.status === 'done').length, total: E.layers.length });
                return res;
            }
            if (res.status !== 'done' && saved[0]) {
                // 失败的这次记下来给人看（调用记录接到原结果上），原结果放回去，回到审阅
                const failed = res;
                restore();
                const back = E.results[i];
                if (back && failed.calls) back.calls = (back.calls || []).concat(failed.calls.filter((c) => !(back.calls || []).includes(c)));
                emit('review', { index: i, result: back });
                return { ...failed, restored: true };
            }
            E.reviewing = res.status === 'done' ? i : null;
            emit('review', { index: i, result: res });
            return res;
        }

        /** 「只改这几处」的提示词：带上这层定稿正文（每段标段号）和修改意见，让 AI 自己找出要改的段落 */
        function buildEditPrompt(i, feedback, opts = {}) {
            const s = { ...DEFAULT_SETTINGS, ...settings };
            const r = E.results[i];
            const layer = E.layers[i];
            const st = replay(i);
            const tr = !!layer.translate;
            const split = splitBodyBlocks(r.finalParas.join('\n'), s.bodyTag, inlineTagList(s));
            const paras = split.body.split('\n');
            let wbNames = [];
            const parts = [
                `你是小说修改助手。下面是一部小说第 ${i + 1} 层已经${tr ? '译好' : '改好'}的定稿正文，用户审阅后提了修改意见。你自己判断意见涉及哪些段落，只改这些段落，其余段落一个字都不动，也不要输出。`,
            ];
            if ((s.rewritePrompt || '').trim()) parts.push(`## 用户的改写要求（改的时候文风照这个）\n${s.rewritePrompt.trim()}`);
            if ((s.extraRules || '').trim()) parts.push(`## 其他规则\n${s.extraRules.trim()}`);
            if ((cfg.outputRules || '').trim()) parts.push(`## 输出要求（来自酒馆里开着的世界书，改出来的段落也要遵守）\n${cfg.outputRules.trim()}`);
            // 和正式处理一样带上剧情改写规则、事实账本、这层的改写安排和专属提示词，改的时候不能和它们冲突
            const div = buildDivergenceSection(s, st, tr);
            if (div) parts.push(div);
            const up = userPlanOf(i);
            if (up) parts.push(buildUserPlanSection(up, tr));
            const recap = recapOf(st, s)
                .map((x) => `- 第 ${x.layer + 1} 层 ${x.title}：${x.summary}`)
                .join('\n');
            if (recap) parts.push(`## 前情提要（到上一层为止的剧情，改的时候要接得上）\n${recap}`);
            if ((layer.note || '').trim()) parts.push(`## 这一层的额外要求（用户提前为第 ${i + 1} 层写的）\n${layer.note.trim()}`);
            const alias = buildAliasSection(s, st);
            if (alias) parts.push(alias);
            const layerText = layer.paras.map((p) => p.text).join('\n');
            if (tr && !layer.fullZh && s.glossaryEnabled) parts.push(buildGlossarySection(s, st, layerText));
            // 上一层结尾：改开头时要接得上
            const prev = i > 0 ? E.results[i - 1] : null;
            const tailN = Math.max(0, Number(s.prevTailChars) || 0);
            const prevTail = prev && prev.status === 'done' && tailN && prev.finalParas ? tailText(splitBodyBlocks(prev.finalParas.join('\n'), s.bodyTag, inlineTagList(s)).body, tailN) : '';
            if (prevTail) parts.push(`## 上一层正文的结尾（只用来承接，不要改、不要重复）\n<上一层结尾>\n${prevTail}\n</上一层结尾>`);
            const un = buildUserNameSection(s, st, tr);
            if (un) parts.push(un);
            const wr = buildWordReplaceSection(s, tr);
            if (wr) parts.push(wr);
            const custom = parseCustomTags(s.customTags).map((t) => t.tag);
            const curTags = custom
                .map((tag) => {
                    const x = extractTag(r.raw, tag);
                    return x.closed && x.content ? `<${tag}>\n${x.content}\n</${tag}>` : '';
                })
                .filter(Boolean);
            // 翻译的层带上原文：改译文时对照原文，不凭空编
            if (tr) parts.push(`## 本层原文（只用来对照，改译文要忠于原文和上面的改写安排，不要编原文和意见里都没有的内容）\n<原文>\n${layer.paras.map((p) => p.text).join('\n')}\n</原文>`);
            // 用户勾了「带上原文」：补丁、改写过的层也把原著这层原样给 AI 对照（比如要把改坏的地方改回原文）
            else if (opts.withSource) parts.push(`## 本层原著原文（只用来对照：修改意见要求「照原文」「改回原文」时以这里为准；改的仍是下面的定稿，段号用定稿的 [E段号]）\n<原文>\n${layer.paras.map((p) => p.text).join('\n')}\n</原文>`);
            parts.push(`## 本层定稿正文（第 ${i + 1} 层，每段前面的 [E段号] 只是编号，不是正文）\n<定稿>\n${paras.map((t, k) => `[E${k + 1}] ${t}`).join('\n')}\n</定稿>`);
            if (r.parsed && r.parsed.summary) parts.push(`## 本层现在的摘要\n${r.parsed.summary}`);
            if (curTags.length) parts.push(`## 本层现在的其他标签\n${curTags.join('\n')}`);
            if (s.worldbookEnabled) {
                const wbGuide = buildWorldbookSection(s);
                if (wbGuide) parts.push(wbGuide);
                const ctx = worldbookContext(st.worldbook, split.body, s);
                if (ctx.text) parts.push(ctx.text);
                wbNames = ctx.names;
                const mine = r.parsed && r.parsed.worldbook && Object.keys(r.parsed.worldbook).length ? JSON.stringify(r.parsed.worldbook, null, 1) : '';
                if (mine) parts.push(`## 这一层上次输出的世界书\n${mine}`);
            }
            const table = buildTableSection(s, st, split.body);
            if (table) {
                parts.push(table);
                const tb = extractTag(r.raw, '表格');
                parts.push(`## 这一层上次输出的表格操作\n${tb.closed && tb.content.trim() ? tb.content.trim() : '{}'}`);
            }
            const reminders = [];
            if (aiUserName(s, st, tr)) reminders.push((s.aliasReplaceBy || 'mixed') === 'mixed' && !tr ? `主角的易混称呼（${aiAliasesOf(s, st).join('、')}）确实指主角时写成 ${aliasTargetOf(s)}，全名不用管；带「君」「酱」等后缀的只换名字部分，后缀保留` : `指主角的名字和称呼一律写成 ${aliasTargetOf(s)}；带「君」「酱」等后缀的只换名字部分，后缀保留`);
            const wrLines = aiReplaceLines(s);
            if (wrLines.length) reminders.push(`按「名称和称呼替换」换掉：${wrLines.join('；')}`);
            if ((cfg.outputRules || '').trim()) reminders.push('改出来的正文照「输出要求」里的每一条写');
            if (reminders.length) parts.push(`提醒（改出来的段落也要做到）：${reminders.join('。')}`);
            const lost = pendingFailedPatches(r);
            if (lost.length)
                parts.push(
                    `## 上次没能放进正文的补充句子（位置没对上，现在不在定稿里）\n用户的修改意见要求把它们加进去时，放到「原本接在」那句话所在的段落里合适的位置；意见没提到就不用管。\n${lost
                        .slice(0, 40)
                        .map((f, k) => `${k + 1}. 原本接在「${String(f.patch.anchor || '').slice(0, 60)}」${f.patch.op === 'replace' ? '（替换这句）' : '后面'}：${f.patch.text}`)
                        .join('\n')}`,
                );
            parts.push(`## 用户的修改意见\n${feedback}`);
            // 一条意见连着用在很多层上：有的层根本没有意见说的问题，要让 AI 能说「这层不用改」，别硬改
            if (opts.batch) parts.push('这条修改意见会一层接一层用在后面很多层上。这一层如果没有意见里说的问题，就只输出一个空的 <修改></修改>，什么都不要改，也不要输出别的。');
            parts.push(
                [
                    '## 输出格式（只输出要改的地方，不要输出整层正文）',
                    '<修改>',
                    '[E3] 替换：改好的这一段（要拆成几段就换行接着写，每行一段）',
                    '[E5] 后面插入：新加的段落（多段就换行接着写）',
                    '[E2] 前面插入：新加的段落',
                    '[E8] 删除',
                    '</修改>',
                    '- 段号用上面定稿里的；同一段只「替换」或「删除」一次；没写到的段落保持原样',
                    '- 新写的段落直接写正文，不要带 [E段号]，也不要写「原文：」「改为：」这类说明',
                    '- 只按修改意见改；意见没说的情节不要自己加。改出来的内容必须和上面的既成事实、改写安排、前情一致',
                    '- 改动导致本层剧情变了，再输出 <摘要>新的本层摘要</摘要>；没变就不写',
                    '- 改动让后面的剧情必须跟着变的（人物去向、关系、身份设定、谁知道了什么、物品数量），在 <新事实> 里每行写一条，后面的层会照着写；只是文字润色、没有影响后面的就不写',
                    s.tablesEnabled && cfg.tableTemplate ? '- 意见要求改表格，或者这次修改让表格内容（时间地点、人物状态、事件）变了：输出 <表格>JSON</表格>，格式照表格要求，只写要新增或要改的行（会合并进上面「这一层上次输出的表格操作」，原来的不用重抄）；确实要推翻上次的表格操作重来时，在 JSON 最外层加 "整份替换": true 并写完整的一份；不需要就不写' : '',
                    s.worldbookEnabled ? '- 意见要求补充或修改世界书，或者这次修改让人物、地点、物品等资料变了：输出 <世界书>JSON</世界书>，格式和上面的世界书要求一样，只写新增或要更新的条目（更新的条目写完整的新内容）；不需要就不写。只改世界书、不用改正文时可以不输出 <修改>' : '',
                    custom.length ? `- ${custom.map((t) => `<${t}>`).join('、')} 的内容因为这次修改要变时，输出完整的新一份；不变就不写` : '',
                    '- 如果这条意见确实没法只改几段做到（比如要求整层换一种写法、整体重译、大段剧情推倒重来），就只输出 <整层重做>一句话说明原因</整层重做>，不要输出 <修改>',
                ]
                    .filter(Boolean)
                    .join('\n'),
            );
            return { prompt: parts.join('\n\n'), paras, extras: split.extras, wbNames };
        }

        /**
         * 按意见只改这几处：AI 自己找段落改，正文其余部分、世界书、表格都不动。
         * AI 回 <整层重做> 时退回整层重做（opts.review 时和审阅里的「按意见重做」一样，之后的层作废）。
         * @returns {Promise<{mode:'edit'|'full', result, applied?:number, bad?:number, reason?:string}>}
         */
        async function editLayer(i, feedback, opts = {}) {
            // 只改这一层、只发一次请求：不同层可以同时改（主流程、整层重做之类跑着的时候不行）
            if (E.running) throw new Error('正在处理中');
            if (E.editing.has(i)) throw new Error(`第 ${i + 1} 层正在改，等这次改完`);
            if (!E.editing.size) E.stopRequested = false;
            E.editing.add(i);
            try {
                return await editLayerInner(i, feedback, opts);
            } finally {
                E.editing.delete(i);
            }
        }

        async function editLayerInner(i, feedback, opts) {
            const old = E.results[i];
            if (!old || old.status !== 'done' || !old.finalParas) throw new Error('这一层还没完成');
            const { prompt, paras, extras, wbNames } = buildEditPrompt(i, feedback, { withSource: !!opts.withSource, batch: !!opts.batch });
            const messages = buildMessages(prompt);
            const r = { ...old, calls: (old.calls || []).slice(), tokens: old.tokens ? { ...old.tokens } : undefined };
            // 这次给 AI 看过全文的条目也算，回的完整版可以整条替换
            r.providedNames = uniq([...(old.providedNames || []), ...wbNames]);
            const keepLog = () => Object.assign(old, { calls: r.calls, tokens: r.tokens });
            let reply;
            try {
                reply = await callAndLog(r, messages, { layer: i, attempt: 0, prompt, purpose: 'edit' }, true);
            } catch (err) {
                keepLog();
                if (err.message === 'ABORTED') return null;
                throw err;
            }
            const rec = r.calls[r.calls.length - 1];
            const ed = parseEditResponse(reply);
            if (ed.full && !ed.ops.length) {
                rec.problem = `AI 认为要整层重做：${ed.full}`;
                keepLog();
                // 连着改很多层时不整层重做（会动后面的层）：记下来跳过，让用户之后单独处理这层
                if (opts.batch) return { mode: 'needs-full', reason: ed.full };
                // 整层重做会动后面的层：别的层还在改时不做，让用户等那边改完再提
                if (E.editing.size > 1 || E.running) throw new Error(`AI 认为这条意见要整层重做（${ed.full}），别的层正在改，等它们改完再提一次`);
                const extra = { feedback, previousRaw: old.raw };
                E.running = true;
                try {
                    const res = opts.review ? await redoLayer(i, extra) : await redoLayer(i, extra, { keepLater: opts.keepLater });
                    return { mode: 'full', result: res, reason: ed.full };
                } finally {
                    E.running = false;
                }
            }
            const wbBlock = extractTag(reply, '世界书');
            let wbNew = null;
            if (wbBlock.closed && wbBlock.content.trim()) {
                try {
                    const o = parseLooseJson(wbBlock.content);
                    if (o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length) wbNew = o;
                } catch (e) {
                    rec.problem = '<世界书> 不是合法 JSON，没用上';
                }
            }
            const tbOut = extractTag(reply, '表格');
            if (!ed.ops.length && !wbNew && !ed.summary && !ed.facts.length && !(tbOut.closed && tbOut.content.trim())) {
                // 连着改时 AI 回了空的 <修改>：这层没有意见说的问题，不算失败
                if (opts.batch && extractTag(dropThinking(String(reply || ''), /<(?:修改|整层重做)>/), '修改').closed) {
                    rec.problem = rec.problem || 'AI 认为这层不用改';
                    keepLog();
                    return { mode: 'none' };
                }
                rec.problem = rec.problem || '回复里没有能用的 <修改>';
                keepLog();
                throw new Error('回复里没有能用的 <修改>');
            }
            const ap = applyEditOps(paras, ed.ops);
            if (ed.ops.length && !ap.applied) {
                rec.problem = '修改里的段号都对不上';
                keepLog();
                throw new Error(rec.problem);
            }
            if (ap.bad.length) rec.problem = `${ap.bad.length} 条修改段号对不上，没用上`;
            let raw = old.raw;
            const parsed = { ...old.parsed };
            if (ed.summary) {
                parsed.summary = ed.summary;
                raw = extractTag(raw, '摘要').closed ? replaceTag(raw, '摘要', ed.summary) : `${raw}\n<摘要>${ed.summary}</摘要>`;
            }
            for (const t of parseCustomTags(settings.customTags)) {
                const x = extractTag(reply, t.tag);
                if (!x.closed || !x.content.trim()) continue;
                raw = extractTag(raw, t.tag).closed ? replaceTag(raw, t.tag, x.content.trim()) : `${raw}\n<${t.tag}>${x.content.trim()}</${t.tag}>`;
            }
            let tableChanged = false;
            const tbBlock = extractTag(reply, '表格');
            if (tbBlock.closed && tbBlock.content.trim() && settings.tablesEnabled) {
                try {
                    const o = parseLooseJson(tbBlock.content);
                    if (o && typeof o === 'object') {
                        parsed.tableOps = mergeTableOps(parsed.tableOps, o, { ...DEFAULT_TABLE_ROLES, ...(settings.tableRoles || {}) }.appendOnly);
                        const tbText = JSON.stringify(parsed.tableOps);
                        raw = extractTag(raw, '表格').closed ? replaceTag(raw, '表格', tbText) : `${raw}\n<表格>${tbText}</表格>`;
                        tableChanged = true;
                    }
                } catch (e) {
                    rec.problem = '<表格> 不是合法 JSON，没用上';
                }
            }
            let wbCount = 0;
            if (wbNew) {
                const merged = clone((old.parsed && old.parsed.worldbook) || {});
                for (const [cat, entries] of Object.entries(wbNew)) {
                    if (!entries || typeof entries !== 'object') continue;
                    merged[cat] = merged[cat] || {};
                    for (const [name, entry] of Object.entries(entries)) {
                        merged[cat][name] = entry;
                        wbCount++;
                    }
                }
                parsed.worldbook = merged;
                const json = JSON.stringify(merged);
                raw = extractTag(raw, '世界书').closed ? replaceTag(raw, '世界书', json) : `${raw}\n<世界书>${json}</世界书>`;
            }
            const finalParas = ap.paras.concat(extras);
            // 高亮：原来标的照留，这次改出来的段落整段标上
            const oldMarked = markedParas(i);
            const markedBase = oldMarked ? splitBodyBlocks(oldMarked.join('\n'), settings.bodyTag, inlineTagList(settings)).body.split('\n') : paras;
            const wrap = (t) => (stripMarks(t).trim() ? MARK_OPEN + stripMarks(t) + MARK_CLOSE : t);
            const markedOps = ed.ops.map((o) => ({ ...o, lines: o.lines.map(wrap) }));
            const markedNew = markedBase.length === paras.length ? applyEditOps(markedBase, markedOps).paras.concat(extras) : null;
            // 这次改了哪些段、从什么改成什么，记在这层上：「改动」页要能看到（以前那一页只列 AI 最初的补丁，按要求改完看着像没变）
            const changes = describeEditOps(paras, ed.ops, ap.bad);
            const edits = changes.length ? [...(old.edits || []), { at: Date.now(), feedback: String(feedback || '').slice(0, 500), changes }].slice(-20) : old.edits;
            Object.assign(r, { raw, parsed, finalParas, markedParas: markedNew, edited: (old.edited || 0) + 1, edits });
            Object.assign(r, settleChangeMarks(r));
            // 这次改的时候已经写进正文的补充句子，从「没放进去」里去掉
            if (r.patchStats && (r.patchStats.failed || []).length) r.patchStats = { ...r.patchStats, failed: pendingFailedPatches(r) };
            const st = replay(i);
            parsed.warnings = [...(parsed.warnings || [])];
            await mergeUnseenEntries(i, st, parsed, r);
            const c = commit(st, i, r);
            r.tableActions = c.out.tableActions;
            r.tableLog = c.out.tableLog;
            r.divergenceStart = c.out.divergenceStart;
            r.inDivergence = c.out.inDivergence;
            pushUndo(r, old, '按要求改');
            // 换成新对象，重放缓存会从这层往后重新算
            E.results[i] = r;
            emit('layer-done', { index: i, result: r });
            if (opts.review) {
                E.reviewing = i;
                emit('review', { index: i, result: r });
            } else if (!opts.batch) emit('run-end', { done: E.results.filter((x) => x && x.status === 'done').length, total: E.layers.length });
            return { mode: 'edit', result: r, applied: ap.applied, bad: ap.bad.length, facts: ed.facts, worldbook: wbCount, table: tableChanged };
        }

        /**
         * 同一条修改意见从第 from 层起一层接一层地改，直到第 opts.to 层（从 0 数，含这层；不给就到最后一层）。
         * 每层和单层「按要求改」一样只改相关段落；AI 认为这层不用改就跳过，认为要整层重做的也跳过（记下来）。
         * 按顺序跑：前一层改完的摘要、事实，后一层发请求时就能用上。
         * 某层失败保留原样接着往后改；连着两层失败就停下（多半是接口或模型出问题，别白花钱）。
         * onLayer(k, {ok, res, error}) 每层完了调一次。点停止就停，点暂停就在当前层改完后停。
         */
        async function editLayerRange(from, feedback, opts = {}, onLayer) {
            if (E.running) throw new Error('正在处理中');
            if (E.editing.size) throw new Error(`第 ${[...E.editing].map((x) => x + 1).join('、')} 层正在按要求改，等改完再来`);
            const last = Number.isInteger(opts.to) ? Math.min(opts.to, E.layers.length - 1) : E.layers.length - 1;
            if (last < from) throw new Error('结束层不能在开始层前面');
            const todo = [];
            for (let k = from; k <= last; k++) if (E.results[k] && E.results[k].status === 'done' && E.results[k].finalParas) todo.push(k);
            if (!todo.length) throw new Error('这几层里没有完成的层');
            E.running = true;
            E.stopRequested = false;
            E.pauseRequested = false;
            E.pauseAfterCurrent = false;
            const out = { edited: [], unchanged: [], needsFull: [], failed: [], stopped: false, total: todo.length };
            let failRun = 0;
            try {
                for (const k of todo) {
                    if (E.stopRequested) {
                        out.stopped = true;
                        break;
                    }
                    if (E.pauseRequested || E.pauseAfterCurrent) {
                        out.userPaused = k;
                        break;
                    }
                    E.editing.add(k);
                    emit('edit-range-layer', { index: k });
                    try {
                        const res = await editLayerInner(k, feedback, { withSource: !!opts.withSource, batch: true });
                        if (!res) {
                            out.stopped = true;
                            break;
                        }
                        failRun = 0;
                        if (res.mode === 'needs-full') out.needsFull.push({ index: k, reason: res.reason });
                        else if (res.mode === 'none') out.unchanged.push(k);
                        else out.edited.push(k);
                        if (onLayer) onLayer(k, { ok: true, res });
                    } catch (err) {
                        if (E.stopRequested || err.message === 'ABORTED') {
                            out.stopped = true;
                            break;
                        }
                        out.failed.push({ index: k, error: err.message });
                        if (onLayer) onLayer(k, { ok: false, error: err.message });
                        if (++failRun >= 2) {
                            out.paused = { index: k, error: err.message };
                            break;
                        }
                    } finally {
                        E.editing.delete(k);
                    }
                }
            } finally {
                E.running = false;
                E.pauseRequested = false;
                E.pauseAfterCurrent = false;
            }
            emit('run-end', { done: E.results.filter((x) => x && x.status === 'done').length, total: E.layers.length });
            return out;
        }

        /** 审阅里按意见改：照设置先只改相关段落，或者整层重做 */
        async function rejectSmart(feedback, opts = {}) {
            const i = E.reviewing;
            if (i === null) return null;
            if (settings.feedbackEditMode === 'full') return { mode: 'full', result: await reject(feedback) };
            return editLayer(i, feedback, { review: true, withSource: !!opts.withSource });
        }

        /** 只重 roll 第 i 层（同样的提示词再要一次），默认保留后面的层 */
        async function rerollLayer(i, opts = { keepLater: true }) {
            return runSingle(() => (E.layers[i] ? redoLayer(i, {}, opts) : null));
        }

        /** 只让 AI 重新输出 JSON 的提示词：用这层处理完的正文当原文，不再要正文 */
        let jsonWbNames = [];
        /** 只重新输出哪几段：all 三段都要；table 只要表格；worldbook 只要世界书；也可以传段名数组（比如 ['世界书', '表格']）多选 */
        const JSON_PART_TAGS = { all: JSON_TAGS, table: ['表格'], worldbook: ['世界书'] };
        // 「只重新输出这部分」能选的段：三段 JSON，加上色情判定
        const REGEN_TAGS = [...JSON_TAGS, '色情'];
        function jsonPartTags(part) {
            if (Array.isArray(part)) {
                const picked = REGEN_TAGS.filter((t) => part.includes(t));
                return picked.length ? picked : JSON_TAGS;
            }
            return JSON_PART_TAGS[part] || JSON_TAGS;
        }
        function buildJsonOnlyPrompt(i, st, extraPrompt, part = 'all') {
            const s = { ...DEFAULT_SETTINGS, ...settings };
            const tags = jsonPartTags(part);
            jsonWbNames = [];
            const r = E.results[i];
            const body = splitBodyBlocks(r.finalParas.join('\n'), settings.bodyTag, inlineTagList(settings)).body;
            const jsonTags = tags.filter((t) => JSON_TAGS.includes(t));
            const parts = [`你是小说资料整理助手。下面是一部小说第 ${i + 1} 层已经定稿的正文。正文不用改、也不要输出；只按要求输出这一层的 ${tags.map((t) => `<${t}>`).join('、')}${tags.length > 1 ? ` ${tags.length} 段` : ''}${jsonTags.length ? `，${jsonTags.map((t) => `<${t}>`).join('、')} 都必须是能被 JSON.parse 解析的合法 JSON（键和字符串用英文双引号，字符串里的双引号写成 \\"，不要注释、尾逗号、代码块标记）` : ''}。`];
            const div = tags.includes('改写判定') ? buildDivergenceSection(s, st, !!E.layers[i].translate) : '';
            if (div) parts.push(div);
            if (s.worldbookEnabled && tags.includes('世界书')) {
                parts.push(buildWorldbookSection(s));
                const ctx = worldbookContext(st.worldbook, body, s);
                if (ctx.text) parts.push(ctx.text);
                jsonWbNames = ctx.names;
            }
            const table = tags.includes('表格') ? buildTableSection(s, st, body) : '';
            if (table) parts.push(table);
            const old = tags.map((t) => extractTag(r.raw, t)).some((x) => x.found)
                ? `## 你上次给的（格式有问题或需要改，供参考）\n${tags.map((t) => `<${t}>\n${extractTag(r.raw, t).content}\n</${t}>`).join('\n')}`
                : '';
            if (old) parts.push(old);
            if ((extraPrompt || '').trim()) parts.push(`## 用户的补充要求（优先遵守）\n${extraPrompt.trim()}`);
            parts.push(`## 本层定稿正文\n<原文>\n${body}\n</原文>`);
            const fmt = {
                改写判定: '<改写判定>{"触发": false, "规则": "", "说明": "", "回归原文": false, "事实": [], "作废": []}</改写判定>',
                世界书: '<世界书>JSON，没有新内容就输出 {}</世界书>',
                表格: '<表格>JSON，没有变化就输出 {}</表格>',
                色情: NSFW_FORMAT,
            };
            parts.push(`## 输出格式（只输出${tags.length > 1 ? `这 ${tags.length} 段` : '这一段'}，别的什么都不要写）\n${tags.map((t) => fmt[t]).join('\n')}${jsonTags.length ? `\n\n${String(s.jsonReminder ?? JSON_REMINDER).trim()}` : ''}`);
            return parts.join('\n\n');
        }

        /**
         * 正文不动，只让 AI 重新输出这层的 JSON（改写判定、世界书、表格），换进这层的结果里。
         * opts.usePreset：套用户的酒馆预设（默认不套，免得预设让 AI 去写正文）。之后的层保留，状态按新结果重算。
         */
        async function regenJson(i, extraPrompt, opts = {}) {
            const old = E.results[i];
            if (!old || old.status !== 'done') throw new Error('这一层还没完成');
            if (E.running) throw new Error('正在处理中');
            if (E.editing.size) throw new Error(`第 ${[...E.editing].map((x) => x + 1).join('、')} 层正在按要求改，等改完再来`);
            // 标成运行中，界面的停止按钮才能点；上次点过停止留下的标记要清掉，不然 AI 回完了还会被当成已停止
            E.running = true;
            E.stopRequested = false;
            try {
                return await regenJsonInner(i, old, extraPrompt, opts);
            } finally {
                E.running = false;
            }
        }

        /**
         * 从第 from 层起，一层接一层只重新输出 JSON（或只表格/只世界书）直到最后一层。
         * 必须按顺序：后一层的表格要在前一层新结果的基础上算。某层失败就记下来接着往后走（那层保留旧的）。
         * onLayer(i, {ok, result, error}) 每层完了调一次。点停止就停在当前层之后。
         */
        async function regenJsonRange(from, extraPrompt, opts = {}, onLayer) {
            if (E.running) throw new Error('正在处理中');
            if (E.editing.size) throw new Error(`第 ${[...E.editing].map((x) => x + 1).join('、')} 层正在按要求改，等改完再来`);
            const todo = [];
            // opts.to：改到第几层为止（从 0 数，含这层）；不给就到最后一层
            const last = Number.isInteger(opts.to) ? Math.min(opts.to, E.layers.length - 1) : E.layers.length - 1;
            if (last < from) throw new Error('结束层不能在开始层前面');
            for (let k = from; k <= last; k++) if (E.results[k] && E.results[k].status === 'done') todo.push(k);
            if (!todo.length) throw new Error(Number.isInteger(opts.to) ? '这几层里没有完成的层' : '这层往后没有完成的层');
            E.running = true;
            E.stopRequested = false;
            E.pauseRequested = false;
            E.pauseAfterCurrent = false;
            // paused：某层没换成，或换上了但有段 JSON 用不上（表格没放进去）→ 停在这层，后面的层不动，免得在缺了东西的表格上接着算
            const out = { done: [], failed: [], stopped: false, paused: null, total: todo.length };
            try {
                for (const k of todo) {
                    if (E.stopRequested) {
                        out.stopped = true;
                        break;
                    }
                    // 点了暂停：当前这层写完就停，从下一层接着跑
                    if (E.pauseRequested || E.pauseAfterCurrent) {
                        out.userPaused = k;
                        break;
                    }
                    try {
                        const r = await regenJsonInner(k, E.results[k], extraPrompt, opts);
                        out.done.push(k);
                        if (onLayer) onLayer(k, { ok: true, result: r });
                        // 只看这次要的那几段：没要的段原来就坏着的提醒（现在会一直留着）不算这次没换成
                        const asked = jsonPartTags(opts.part || 'all').filter((t) => JSON_TAGS.includes(t));
                        const jsonWarn = (r.warnings || []).filter((w) => !/^回复里没有 /.test(String(w)) && asked.some((t) => String(w).includes(t)));
                        if (jsonWarn.length && opts.pauseOnWarn !== false) {
                            out.paused = { index: k, error: jsonWarn.join('；'), partial: true };
                            break;
                        }
                    } catch (err) {
                        if (E.stopRequested || err.message === 'ABORTED') {
                            out.stopped = true;
                            break;
                        }
                        out.failed.push({ index: k, error: err.message });
                        if (onLayer) onLayer(k, { ok: false, error: err.message });
                        out.paused = { index: k, error: err.message };
                        break;
                    }
                }
            } finally {
                E.running = false;
                E.pauseRequested = false;
                E.pauseAfterCurrent = false;
            }
            return out;
        }

        async function regenJsonInner(i, old, extraPrompt, opts) {
            const st = replay(i);
            const part = opts.part || 'all';
            const tags = jsonPartTags(part);
            const prompt = buildJsonOnlyPrompt(i, st, extraPrompt, part);
            const wbNames = jsonWbNames;
            const messages = opts.usePreset
                ? buildMessages(prompt)
                : [
                      { role: 'system', content: '你是小说资料整理助手，只输出要求的那几段，不写正文、不写别的话。' },
                      { role: 'user', content: prompt },
                  ];
            const r = { ...old, calls: (old.calls || []).slice(), tokens: old.tokens ? { ...old.tokens } : undefined };
            let reply;
            try {
                reply = await callAndLog(r, messages, { layer: i, attempt: 0, prompt, purpose: 'json' }, true);
            } catch (err) {
                Object.assign(old, { calls: r.calls, tokens: r.tokens });
                throw err;
            }
            let raw = old.raw;
            const got = [];
            // 只换要的那几段：AI 多写了别的段也不用
            for (const t of tags) {
                const x = extractTag(reply, t);
                if (!x.closed) continue;
                got.push(t);
                raw = extractTag(raw, t).closed ? replaceTag(raw, t, x.content) : `${raw}\n<${t}>${x.content}</${t}>`;
            }
            const rec = r.calls[r.calls.length - 1];
            // 失败也把这次请求记在原结果上，方便看 AI 回了什么（不影响状态）
            const keepLog = () => Object.assign(old, { calls: r.calls, tokens: r.tokens });
            if (!got.length) {
                keepLog();
                rec.problem = `回复里没有 ${tags.map((t) => `<${t}>`).join('/')}`;
                throw new Error(rec.problem);
            }
            const layer = E.layers[i];
            const popts = { translate: !!layer.translate, bodyTag: settings.bodyTag, sourceChars: layer.chars };
            let parsed = parseLayerResponse(raw, popts);
            if (!parsed.ok && parsed.jsonOnly) {
                // 还有段 JSON 是坏的：能用的先换上，坏的那段照旧跳过
                rec.problem = parsed.errors.join('；');
                parsed = parseLayerResponse(raw, { ...popts, lenient: true });
            }
            if (!parsed.ok) {
                rec.problem = parsed.errors.join('；');
                keepLog();
                throw new Error(rec.problem);
            }
            // 正文没动：触发与否、规则、说明、接回原文照旧（AI 只看定稿正文常常判成没触发，剧情改写信息就丢了）；事实没写就沿用旧的
            const od = (old.parsed && old.parsed.divergence) || null;
            if (od) {
                const nd = parsed.divergence || {};
                if (!!nd.triggered !== !!od.triggered) parsed.warnings.push('正文没动，剧情改写判定沿用原来的');
                parsed.divergence = {
                    ...nd,
                    triggered: !!od.triggered,
                    rule: od.triggered ? od.rule || nd.rule || '' : '',
                    note: od.triggered ? od.note || nd.note || '' : '',
                    resume: !!od.resume,
                    facts: nd.facts && nd.facts.length ? nd.facts : od.facts || [],
                    dropFacts: nd.dropFacts && nd.dropFacts.length ? nd.dropFacts : od.dropFacts || [],
                };
            }
            // 没要的那几段照旧用原来解析好的（世界书合并时打的「接在后面」等标记在里面，重新解析会丢，条目会被整条换掉）
            const op = old.parsed || {};
            // 正文没动：标题、摘要、补丁（连同「已撤销」「已放行」的标记）都沿用现在的，手动改过的不会变回去
            if (old.parsed) {
                parsed.title = op.title;
                parsed.summary = op.summary;
                if (Array.isArray(op.patches)) parsed.patches = op.patches;
                if (op.badPatchLines) parsed.badPatchLines = op.badPatchLines;
            }
            if (!tags.includes('世界书') && op.worldbook) parsed.worldbook = op.worldbook;
            if (!tags.includes('表格') && op.tableOps) parsed.tableOps = op.tableOps;
            // 提醒：这次要的几段用新解析出来的；没要的那几段原来的提醒照留
            // （以前只留和这次有关的，世界书还坏着、只重出表格后「世界书格式坏了」就没了，这层看起来像好了）
            const about = (w) => tags.some((t) => String(w).includes(t));
            const kept = [];
            for (const w of (old.warnings || []).map(String)) {
                const m = /^回复里没有 (.+?)，/.exec(w);
                if (m) {
                    // 整段没写的：这次补上了的划掉，还缺的接着提醒
                    const left = m[1].split('、').filter((x) => !got.includes(x.replace(/[<>]/g, '')));
                    if (left.length) kept.push(w.replace(m[1], left.join('、')));
                } else if (!JSON_TAGS.every((t) => tags.includes(t)) && !about(w)) kept.push(w);
            }
            if (!JSON_TAGS.every((t) => tags.includes(t))) parsed.warnings = parsed.warnings.filter(about);
            parsed.warnings = uniq([...kept, ...parsed.warnings]);
            Object.assign(r, { raw, parsed, warnings: parsed.warnings, providedNames: uniq([...(old.providedNames || []), ...wbNames]) });
            try {
                if (tags.includes('世界书')) await mergeUnseenEntries(i, st, parsed, r);
            } catch (err) {
                keepLog();
                throw err;
            }
            const c = commit(st, i, r);
            r.tableActions = c.out.tableActions;
            r.tableLog = c.out.tableLog;
            r.divergenceStart = c.out.divergenceStart;
            r.inDivergence = c.out.inDivergence;
            pushUndo(r, old, tags.length === JSON_TAGS.length && JSON_TAGS.every((t) => tags.includes(t)) ? '只重新输出 JSON' : `只重新输出${tags.join('、')}`);
            // 换成新对象，重放缓存会从这层往后重新算
            E.results[i] = r;
            emit('layer-done', { index: i, result: r, json: true });
            return r;
        }

        /**
         * 换掉一层结果前，把旧结果记在新结果的 undo 里（最多 3 步），「撤销上一次修改」退回去。
         * 请求记录不存进去：退回时用最新的请求记录，看得到每次都回了什么。
         */
        function nameFormsOf(st, parsed) {
            return uniq(
                ['{{user}}', '<user>', aliasTargetOf(settings), settings.personaName, protagonistOf(settings, st), parsed && parsed.protagonist, ...(settings.protagonistAliases || []), ...((st && st.aliases) || []), ...((parsed && parsed.aliases) || [])]
                    .map((x) => String(x || '').trim())
                    .filter((x) => x.length >= 2),
            );
        }

        /** 没放进去的补丁里，内容现在还不在正文里的那些 */
        function pendingFailedPatches(r) {
            const norm = (t) => String(t || '').replace(/\s+/g, '');
            const body = norm((r.finalParas || []).join('\n'));
            return ((r.patchStats && r.patchStats.failed) || []).filter((f) => {
                const t = norm(f.patch && f.patch.text);
                return !t || !body.includes(t);
            });
        }

        /**
         * 没放进去的补丁按锚点在现在的正文里再找一次：只有一处能对上就放进去（段号不管）。可以撤销。
         * 返回 { applied, left }。
         */
        function retryFailedPatches(i) {
            if (E.running || E.editing.has(i)) throw new Error('正在处理中');
            const r = E.results[i];
            if (!r || r.status !== 'done' || !r.patchStats || r.patchStats.rewritten || !r.finalParas) return { applied: 0, left: 0 };
            const paras = r.finalParas.slice();
            const oldMarked = markedParas(i);
            let marked = oldMarked && oldMarked.length === paras.length ? oldMarked.slice() : null;
            const left = [];
            let applied = 0;
            let added = 0;
            const names = uniq([...(r.patchNames || []), ...nameFormsOf(replay(i), r.parsed)]);
            const put = (arr, k, pt, wrapIt) => {
                const h = locateAnchor(arr[k], pt.anchor);
                if (h.pos < 0) return false;
                const ins = wrapIt && pt.text ? MARK_OPEN + pt.text + MARK_CLOSE : pt.text;
                if (pt.op === 'para') arr.splice(k + 1, 0, ins);
                else if (pt.op === 'after') arr[k] = arr[k].slice(0, h.pos + pt.anchor.length) + ins + arr[k].slice(h.pos + pt.anchor.length);
                else arr[k] = arr[k].slice(0, h.pos) + ins + arr[k].slice(h.pos + pt.anchor.length);
                return true;
            };
            for (const f of pendingFailedPatches(r)) {
                const pt = f.patch;
                if (!pt || !pt.anchor || (!pt.text && pt.op !== 'replace') || /超过 \d+ 字/.test(f.reason)) {
                    left.push(f);
                    continue;
                }
                const hits = [];
                for (let k = 0; k < paras.length && hits.length < 2; k++) {
                    const h = locateAnchor(paras[k], pt.anchor);
                    if (h.pos >= 0 || h.reason === '锚点在该段出现多次') hits.push({ k, h });
                }
                if (hits.length !== 1 || hits[0].h.pos < 0) {
                    // 原样找不到：不看标点空格、主角名换写法、只对句尾，再找一次
                    const lf = hits.length ? null : looseFind(paras.slice(), -1, pt.anchor, { nameForms: names, op: pt.op === 'replace' ? 'replace' : 'after' });
                    if (!lf) {
                        left.push({ patch: pt, reason: hits.length ? '锚点在正文里不止一处' : '正文里找不到锚点这句话' });
                        continue;
                    }
                    const t = paras[lf.k];
                    if (pt.op === 'para') paras.splice(lf.k + 1, 0, pt.text);
                    else if (pt.op === 'after') paras[lf.k] = t.slice(0, lf.pos + lf.len) + pt.text + t.slice(lf.pos + lf.len);
                    else paras[lf.k] = t.slice(0, lf.pos) + pt.text + t.slice(lf.pos + lf.len);
                    marked = null;
                    applied++;
                    added += pt.text.length - (pt.op === 'replace' ? lf.len : 0);
                    continue;
                }
                const k = hits[0].k;
                if (marked && !put(marked, k, pt, true)) marked = null;
                put(paras, k, pt, false);
                applied++;
                added += pt.text.length - (pt.op === 'replace' ? pt.anchor.length : 0);
            }
            if (!applied) {
                r.patchStats = { ...r.patchStats, failed: left };
                emit('layer-done', { index: i, result: r });
                return { applied: 0, left: left.length };
            }
            const nr = { ...r, finalParas: paras, markedParas: marked, patchStats: { ...r.patchStats, failed: left, applied: (r.patchStats.applied || 0) + applied, addedChars: (r.patchStats.addedChars || 0) + added } };
            pushUndo(nr, r, '重新放句子');
            E.results[i] = nr;
            emit('layer-done', { index: i, result: nr });
            return { applied, left: left.length };
        }

        /**
         * 用户手动确认没对上的补丁：只放行「超过字数」的那些（锚点对不上的放行了也打不上去）。
         * k 是 patchStats.failed 里的下标，不传就全部放行。返回放行了几条。
         * 正文还是补丁原样打出来的样子：带上这几条重新打一遍（位置最准）；
         * 之后手动改过、按要求改过：只在现在的正文里找到那句话插进去，别的修改不动。可以撤销。
         */
        function forcePatches(i, k) {
            if (E.running || E.editing.has(i)) throw new Error('这层正在处理中');
            const r = E.results[i];
            if (!r || r.status !== 'done' || !r.patchStats || r.patchStats.rewritten || !r.parsed || !r.finalParas) return 0;
            const failed = r.patchStats.failed || [];
            const picked = failed.filter((f, n) => (k === undefined || n === k) && f.patch && /超过 \d+ 字/.test(f.reason));
            if (!picked.length) return 0;
            const same = (p, q) => p.pid === q.pid && p.op === q.op && p.anchor === q.anchor && p.text === q.text;
            const layer = E.layers[i];
            const rules = r.appliedReplace ? parseWordReplace(r.appliedReplace) : [];
            const opts = { maxPatchChars: settings.maxPatchChars, nameForms: r.patchNames };
            const build = (list) => {
                const ap = applyPatches(layer.paras, list.filter((x) => !x.reverted), opts);
                return { ...ap, paras: rules.length ? ap.paras.map((t) => applyWordReplace(t, rules)) : ap.paras };
            };
            const oldPatches = r.parsed.patches || [];
            const untouched = build(oldPatches).paras.join('\n') === r.finalParas.join('\n');
            let nr;
            let n = 0;
            if (untouched) {
                const used = new Set();
                const patches = oldPatches.map((p) => {
                    const f = picked.find((x) => !used.has(x) && !p.force && same(p, x.patch));
                    if (!f) return p;
                    used.add(f);
                    n++;
                    return { ...p, force: true };
                });
                if (!n) return 0;
                const ap = build(patches);
                nr = { ...r, parsed: { ...r.parsed, patches }, finalParas: ap.paras, markedParas: null, patchStats: { ...r.patchStats, applied: ap.applied, failed: ap.failed, addedChars: ap.addedChars, moved: ap.moved } };
            } else {
                const paras = r.finalParas.slice();
                const names = uniq([...(r.patchNames || []), ...nameFormsOf(replay(i), r.parsed)]);
                const done = new Set();
                let added = 0;
                for (const f of picked) {
                    const pt = f.patch;
                    if (!pt.anchor) continue;
                    const hits = [];
                    for (let x = 0; x < paras.length && hits.length < 2; x++) {
                        const h = locateAnchor(paras[x], pt.anchor);
                        if (h.pos >= 0 || h.reason === '锚点在该段出现多次') hits.push({ x, h });
                    }
                    let at = null;
                    if (hits.length === 1 && hits[0].h.pos >= 0) at = { k: hits[0].x, pos: hits[0].h.pos, len: pt.anchor.length };
                    else if (!hits.length) at = looseFind(paras.slice(), -1, pt.anchor, { nameForms: names, op: pt.op === 'replace' ? 'replace' : 'after' });
                    if (!at) continue;
                    const t = paras[at.k];
                    if (pt.op === 'para') paras.splice(at.k + 1, 0, pt.text);
                    else if (pt.op === 'after') paras[at.k] = t.slice(0, at.pos + at.len) + pt.text + t.slice(at.pos + at.len);
                    else paras[at.k] = t.slice(0, at.pos) + pt.text + t.slice(at.pos + at.len);
                    added += pt.text.length - (pt.op === 'replace' ? at.len : 0);
                    done.add(f);
                    n++;
                }
                if (!n) return 0;
                const used = new Set();
                const patches = oldPatches.map((p) => {
                    const f = [...done].find((x) => !used.has(x) && !p.force && same(p, x.patch));
                    if (!f) return p;
                    used.add(f);
                    return { ...p, force: true };
                });
                nr = { ...r, parsed: { ...r.parsed, patches }, finalParas: paras, markedParas: null, patchStats: { ...r.patchStats, failed: failed.filter((f) => !done.has(f)), applied: (r.patchStats.applied || 0) + n, addedChars: (r.patchStats.addedChars || 0) + added } };
            }
            pushUndo(nr, r, '确认加进超字数的补丁');
            E.results[i] = nr;
            emit('layer-done', { index: i, result: nr });
            return n;
        }

        /** 没放进去的补丁不要了：从列表里清掉（正文不变） */
        function dropFailedPatches(i) {
            const r = E.results[i];
            if (!r || !r.patchStats || !(r.patchStats.failed || []).length) return 0;
            const n = r.patchStats.failed.length;
            r.patchStats = { ...r.patchStats, failed: [] };
            emit('layer-done', { index: i, result: r });
            return n;
        }

        function pushUndo(nr, old, label) {
            if (!nr || !old || old.status !== 'done' || nr === old) return;
            const snap = { ...old, label, at: Date.now() };
            delete snap.calls;
            delete snap.undo;
            nr.undo = [snap, ...(old.undo || [])].slice(0, 3);
        }

        /**
         * 手动编辑第 i 层：标题、正文、摘要直接换成用户写的。之后的层保留，世界书、表格按这层重算；可以撤销。
         * edit：{ title?, body?, summary?, tags? }，没给的不变；tags 是正文以外的标签块（一整段文本，空 = 全删）。返回新结果。
         */
        function manualEditLayer(i, edit = {}) {
            if (E.running || E.editing.has(i)) throw new Error('这层正在处理中');
            const r = E.results[i];
            if (!r || r.status !== 'done' || r.skipped) throw new Error('这一层还没有生成好');
            const parsed = { ...r.parsed };
            // 标题、摘要同时写回原始回复：之后「只重新输出 JSON」「采用某次输出」重新解析时不会变回 AI 原来写的
            let raw = r.raw;
            const putRaw = (tag, v) => {
                if (typeof raw === 'string' && extractTag(raw, tag).closed) raw = replaceTag(raw, tag, v);
            };
            if (typeof edit.title === 'string' && edit.title.trim() !== parsed.title) {
                parsed.title = edit.title.trim();
                putRaw('bt', parsed.title);
            }
            if (typeof edit.summary === 'string' && edit.summary.trim() !== parsed.summary) {
                parsed.summary = edit.summary.trim();
                putRaw('摘要', parsed.summary);
            }
            // 色情标记：手动勾的写回原始回复（没有 <色情> 就补上），重新解析时不会变回去
            if (typeof edit.nsfw === 'boolean' && edit.nsfw !== (parsed.nsfw === true)) {
                parsed.nsfw = edit.nsfw;
                const v = edit.nsfw ? '是' : '否';
                if (typeof raw === 'string') raw = extractTag(raw, '色情').closed ? replaceTag(raw, '色情', v) : `${raw}\n<色情>${v}</色情>`;
            }
            const nr = { ...r, parsed, raw };
            if (typeof edit.body === 'string') {
                const paras = edit.body.replace(/\r\n?/g, '\n').split('\n');
                while (paras.length && !paras[paras.length - 1].trim()) paras.pop();
                if (!paras.some((p) => p.trim())) throw new Error('正文不能是空的');
                if (paras.join('\n') !== (r.finalParas || []).join('\n')) {
                    nr.finalParas = paras;
                    nr.markedParas = null; // 高亮对不上了，不标
                }
            }
            if (typeof edit.tags === 'string') {
                const blocks = parseTagBlocks(edit.tags);
                if (JSON.stringify(blocks) !== JSON.stringify(layerTagBlocks(i))) {
                    nr.tagBlocks = blocks;
                    // 正文里夹着的标签块已经算进上面那份了，从正文里拿掉，免得删了又冒出来
                    const split = splitBodyBlocks((nr.finalParas || []).join('\n'), settings.bodyTag, inlineTagList(settings));
                    if (split.extras.length) {
                        nr.finalParas = split.body.split('\n').filter((l) => l.trim());
                        nr.markedParas = null;
                    }
                }
            }
            if (JSON.stringify([nr.finalParas, parsed.title, parsed.summary, nr.tagBlocks, parsed.nsfw === true]) === JSON.stringify([r.finalParas, r.parsed.title, r.parsed.summary, r.tagBlocks, r.parsed.nsfw === true])) return null;
            nr.manualEdited = (r.manualEdited || 0) + 1;
            pushUndo(nr, r, '手动编辑');
            E.results[i] = nr;
            emit('layer-done', { index: i, result: nr });
            return nr;
        }

        /** 第 i 层退回上一次修改之前的样子；之后的层保留，世界书、表格按退回的结果重算 */
        function undoLayer(i) {
            if (E.running || E.editing.has(i)) throw new Error('这层正在处理中');
            const cur = E.results[i];
            const prev = cur && cur.undo && cur.undo[0];
            if (!prev) throw new Error('这一层没有可以撤销的修改');
            const back = { ...prev, calls: cur.calls, tokens: cur.tokens, undo: cur.undo.slice(1) };
            delete back.label;
            delete back.at;
            E.results[i] = back;
            emit('layer-done', { index: i, result: back });
            return { label: prev.label, result: back };
        }

        /** 带修改要求重做第 i 层（不用等审阅；之后的层作废） */
        /** 单层重做期间标成运行中：界面的停止按钮能点，停止后这次请求中断 */
        async function runSingle(fn) {
            if (E.running) throw new Error('正在处理中');
            if (E.editing.size) throw new Error(`第 ${[...E.editing].map((x) => x + 1).join('、')} 层正在按要求改，等改完再来`);
            E.running = true;
            E.stopRequested = false;
            try {
                return await fn();
            } finally {
                E.running = false;
            }
        }

        async function redoWithFeedback(i, feedback, opts) {
            return runSingle(() => redoWithFeedbackInner(i, feedback, opts));
        }

        async function redoWithFeedbackInner(i, feedback, opts) {
            if (!E.layers[i]) return null;
            const prev = E.results[i];
            return redoLayer(i, { feedback, previousRaw: prev && prev.raw }, opts);
        }

        /** 用改过的提示词重做第 i 层（之后的层作废） */
        async function redoWithPrompt(i, prompt, opts) {
            return runSingle(() => redoWithPromptInner(i, prompt, opts));
        }

        async function redoWithPromptInner(i, prompt, opts) {
            if (!E.layers[i]) return null;
            return redoLayer(i, { customPrompt: String(prompt || '') }, opts);
        }

        /**
         * 词语替换直接改到已生成的层里（正文、标题、摘要、世界书、表格、原始回复），之后的展示、导出、重做都用改过的。
         * 请求记录不动。返回改到的层数。
         */
        function applyReplaceToResults(text, scope, opts = {}) {
            const rules = parseWordReplace(text);
            if (!rules.length) return 0;
            // opts.skip：预览里取消勾选的那几处（previewReplaceInResults 给的 hit.id），只换剩下的
            if (opts.skip && opts.skip.size) return applyReplaceSkipping(text, rules, opts.skip);
            // scope：只替换哪几处（标题、正文、摘要、世界书、表格）；不传或全选就是全部，连原始回复一起换
            const all = !Array.isArray(scope) || REPLACE_SCOPES.every((k) => scope.includes(k));
            const has = (k) => all || scope.includes(k);
            const deep = (v) => {
                if (typeof v === 'string') return applyWordReplace(v, rules);
                if (Array.isArray(v)) return v.map(deep);
                if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [applyWordReplace(k, rules), deep(x)]));
                return v;
            };
            let changed = 0;
            for (let i = 0; i < E.results.length; i++) {
                const r = E.results[i];
                if (!r || r.status !== 'done') continue;
                let nr;
                if (all) nr = { ...r, raw: deep(r.raw), finalParas: deep(r.finalParas), parsed: deep(r.parsed), tableActions: deep(r.tableActions) };
                else {
                    const p = r.parsed || {};
                    const np = { ...p };
                    const put = (k) => {
                        if (k in p) np[k] = deep(p[k]);
                    };
                    if (has('标题')) put('title');
                    if (has('摘要')) put('summary'), put('bigSummary');
                    if (has('世界书')) put('worldbook');
                    if (has('表格')) put('tableOps');
                    nr = { ...r, parsed: np };
                    if (has('正文')) nr.finalParas = deep(r.finalParas);
                    if (has('表格') && 'tableActions' in r) nr.tableActions = deep(r.tableActions);
                }
                if (JSON.stringify([nr.raw, nr.finalParas, nr.parsed, nr.tableActions]) === JSON.stringify([r.raw, r.finalParas, r.parsed, r.tableActions])) continue;
                // 正文换过才记：高亮标记版要照样换一遍才对得上
                if (has('正文')) nr.appliedReplace = [r.appliedReplace, String(text).trim()].filter(Boolean).join('\n');
                // 换成新对象，重放缓存从这层往后重新算（世界书、表格跟着变）
                E.results[i] = nr;
                changed++;
            }
            return changed;
        }

        /**
         * 按预览的顺序一处一处数着换，跳过 skip 里的那几处。数的顺序必须和 previewReplaceInResults 完全一样。
         * 表格改 parsed.tableOps（表格操作重算时从它算出来）。
         */
        function applyReplaceSkipping(text, rules, skip) {
            const ctr = { n: 0 };
            const one = (str) => {
                let t = String(str ?? '');
                for (const r of rules) {
                    const single = new RegExp(r.re.source, r.re.flags.replace('g', ''));
                    t = t.replace(new RegExp(r.re.source, r.re.flags), (m) => {
                        if (!m) return m;
                        const id = ctr.n++;
                        return skip.has(id) ? m : m.replace(single, r.to);
                    });
                }
                return t;
            };
            const walk = (v) => {
                if (typeof v === 'string') return one(v);
                if (Array.isArray(v)) return v.map(walk);
                if (v && typeof v === 'object') {
                    const out = {};
                    for (const [k, x] of Object.entries(v)) {
                        const nk = one(k);
                        out[nk] = walk(x);
                    }
                    return out;
                }
                return v;
            };
            let changed = 0;
            for (let i = 0; i < E.results.length; i++) {
                const r = E.results[i];
                if (!r || r.status !== 'done') continue;
                const p = r.parsed || {};
                const np = { ...p };
                if ('title' in p) np.title = walk(p.title);
                const finalParas = (r.finalParas || []).map(walk);
                const sums = walk([p.summary, p.bigSummary]);
                if ('summary' in p) np.summary = sums[0];
                if ('bigSummary' in p) np.bigSummary = sums[1];
                if ('worldbook' in p) np.worldbook = walk(p.worldbook);
                const nr = { ...r, parsed: np, finalParas };
                if (p.tableOps) np.tableOps = walk(p.tableOps);
                else if (r.tableActions) nr.tableActions = walk(r.tableActions);
                if (JSON.stringify([nr.finalParas, np, nr.tableActions]) === JSON.stringify([r.finalParas, p, r.tableActions])) continue;
                if (JSON.stringify(nr.finalParas) !== JSON.stringify(r.finalParas)) nr.markedParas = null;
                E.results[i] = nr;
                changed++;
            }
            return changed;
        }

        /**
         * 先看看词语替换会换掉哪些地方，不改内容。
         * 返回 { rules: [{ text, count }], hits: [{ layer, where, rule, from, to, pre, post }] }。
         */
        function previewReplaceInResults(text) {
            const lines = String(text || '')
                .split('\n')
                .map((l) => l.trim())
                .filter((l) => parseWordReplace(l).length);
            const rules = lines.map((l) => parseWordReplace(l)[0]);
            const hits = [];
            const scan = (layer, where, v) => {
                if (typeof v === 'string') {
                    for (const h of findWordReplaceHits(v, rules)) hits.push({ layer, where, ...h });
                } else if (Array.isArray(v)) v.forEach((x) => scan(layer, where, x));
                else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) scan(layer, where, k), scan(layer, where, x);
            };
            for (let i = 0; i < E.results.length; i++) {
                const r = E.results[i];
                if (!r || r.status !== 'done') continue;
                const p = r.parsed || {};
                scan(i, '标题', p.title);
                (r.finalParas || []).forEach((x) => scan(i, '正文', x));
                scan(i, '摘要', [p.summary, p.bigSummary]);
                scan(i, '世界书', p.worldbook);
                // 表格以 tableOps 为准（表格操作重算时从它算），旧存档没有才看 tableActions
                scan(i, '表格', p.tableOps || r.tableActions);
            }
            hits.forEach((h, k) => (h.id = k));
            return { rules: lines.map((l, ri) => ({ text: l, count: hits.filter((h) => h.rule === ri).length })), hits };
        }

        /** 给第 i 层提前写提示词，处理到这层（包括重做）时一起发给 AI；空字符串就是删掉 */
        function setLayerNote(i, text) {
            const l = E.layers[i];
            if (!l) return;
            const t = String(text || '').trim();
            if (t) l.note = t;
            else delete l.note;
        }

        /** 剩余时间估算（毫秒）：最近 10 层的平均耗时 × 没跑完的层数；还没有跑完的层记过时间就返回 0 */
        function estimateRemaining() {
            const times = E.results.filter((r) => r && r.status === 'done' && r.ms > 0).map((r) => r.ms).slice(-10);
            if (!times.length) return 0;
            const left = E.layers.length - E.results.filter((r) => r && r.status === 'done').length;
            return Math.round((times.reduce((a, b) => a + b, 0) / times.length) * left);
        }

        /** 从第 i 层起全部重跑 */
        function resetFrom(i) {
            for (let k = i; k < E.results.length; k++) E.results[k] = null;
            E.reviewing = null;
        }

        /** 渲染所有已完成的层为楼层（称呼按最终称呼表统一替换） */
        /** opts.highlight：mark / color 时楼层正文（mes）里标出 AI 补充的字，floor.body 仍是干净的 */
        function renderFloors(opts = {}) {
            // 导出只要从头连续完成的层；opts.gaps（只看某一层时）跳过中间没完成的层，前面有层在重做时后面的层照样能看
            const done = [];
            let prefix = 0;
            for (let i = 0; i < E.layers.length; i++) {
                const r = E.results[i];
                if (!r || r.status !== 'done') {
                    if (!opts.gaps) break;
                    continue;
                }
                if (prefix === i) prefix++;
                done.push(i);
            }
            const st = replay(prefix);
            const conv = (s) => outText(s, st);
            let lastHeading = '';
            // opts.only：只要某一层的楼层（界面上看一层时用）。别的层只算标题（「续」要接着上一层的标题），正文不拼，
            // 不然每次重画这一层都要把整本书所有楼层拼一遍，层数多了界面会卡
            const only = Number.isInteger(opts.only) ? opts.only : null;
            const out = [];
            for (const i of done) {
                const r = E.results[i];
                if (r.skipped) continue;
                if (only !== null && i !== only && (i > only || settings.titleMode !== 'original')) continue;
                let heading = conv(formatHeading(E.layers[i], r.parsed.title, settings, E.stats.chapterUnit));
                // 原文标题模式下，一章被切成几层时后面的层沿用这一章的标题，免得章号跳成层号
                if (settings.titleMode === 'original' && !(E.layers[i].chapters || []).length && lastHeading) heading = lastHeading.replace(/（续）$/, '') + '（续）';
                lastHeading = heading;
                if (only !== null && i !== only) continue;
                // 色情标记放在标题最后（续标题不跟着带，每层按自己的判定）
                if (settings.nsfwMarkEnabled !== false && r.parsed && r.parsed.nsfw === true && String(settings.nsfwMark ?? '🔞').trim()) heading += String(settings.nsfwMark ?? '🔞').trim();
                const parts = floorParts(i, r.finalParas);
                const layout = floorTagLayout(r, parts.extras, parts.kept);
                const floor = {
                    layer: i,
                    title: conv(r.parsed.title),
                    heading,
                    body: conv(parts.paras.join('\n')),
                    before: layout.before.map(conv),
                    extras: layout.after.map(conv),
                    summary: conv(String((r.parsed && r.parsed.summary) || '').trim()),
                    tableEdit: settings.tablesEnabled ? renderTableEdit(r.tableActions || [], conv) : '',
                    divergenceStart: r.divergenceStart,
                    divergence: r.inDivergence,
                };
                floor.mes = buildFloorText(floor, settings);
                if (opts.highlight === 'mark' || opts.highlight === 'color') {
                    const m = markedBody(i);
                    if (m && stripMarks(m) === floor.body && /\uE000/.test(m)) floor.mes = buildFloorText({ ...floor, body: marksToHtml(m, opts.highlight) }, settings);
                }
                out.push(floor);
            }
            return out;
        }

        /**
         * 某层正文，AI 补充的地方用 MARK_OPEN/MARK_CLOSE 包起来，给界面高亮用。
         * 补丁层标出每条补充；整层改写的层标出原文里没有的段落；翻译层不标（返回 null）。
         * 去掉标记后和 renderFloors 里的 body 一致。
         */
        function markedBody(i) {
            const paras = markedParas(i);
            if (!paras) return null;
            let n = 0;
            while (n < E.layers.length && E.results[n] && E.results[n].status === 'done') n++;
            const st = replay(n);
            return outText(bodyParas(i, paras).join('\n'), st);
        }

        /** 和 finalParas 一一对应、带高亮标记的段落；标不出来返回 null */
        function markedParas(i) {
            const r = E.results[i];
            const layer = E.layers[i];
            if (!r || r.status !== 'done' || !layer) return null;
            // 按意见改过的层：改的时候已经把标记版一起改好了
            if (r.markedParas && stripMarks(r.markedParas.join('\n')) === r.finalParas.join('\n')) return r.markedParas;
            // 用「立即应用」改过存档的层，标记版也照样换一遍，才对得上
            const appliedRules = r.appliedReplace ? parseWordReplace(r.appliedReplace) : [];
            const applied = (arr) => (appliedRules.length ? arr.map((p) => applyWordReplace(p, appliedRules)) : arr);
            let paras;
            const mt = r.parsed && r.parsed.markedText;
            if (r.patchStats && r.patchStats.rewritten && mt) {
                // 独占一行的标记并到相邻行，免得分段时多出只有标记的空段
                const conv = mt.replace(/(^|\n)[ \t]*⟪[ \t]*\n/g, '$1⟪').replace(/\n[ \t]*⟫[ \t]*(?=\n|$)/g, '⟫').replace(/⟪/g, MARK_OPEN).replace(/⟫/g, MARK_CLOSE);
                const marked = applied(ensureImageMarkers(layer.paras, splitParagraphs(conv)));
                if (stripMarks(marked.join('\n')) === r.finalParas.join('\n')) paras = marked;
            }
            if (paras) {
                /* 用 AI 标的 */
            } else if (r.patchStats && r.patchStats.rewritten) {
                if (r.patchStats.translated || layer.translate) return null;
                const norm = (t) => String(t).replace(/\s+/g, '');
                const orig = new Set(layer.paras.map((p) => norm(p.text)));
                paras = r.finalParas.map((t) => (orig.has(norm(t)) || !norm(t) ? t : MARK_OPEN + t + MARK_CLOSE));
            } else {
                paras = applied(applyPatches(layer.paras, ((r.parsed && r.parsed.patches) || []).filter((pt) => !pt.reverted), { maxPatchChars: settings.maxPatchChars, mark: true, nameForms: r.patchNames }).paras);
                if (stripMarks(paras.join('\n')) !== r.finalParas.join('\n')) return null;
            }
            return paras;
        }

        /** 导出时按文字替换的主角称呼；交给 AI 写 {{user}} 时不再硬换，免得别人同名、同字被误换 */
        function textAliases(st) {
            const mode = settings.aliasReplaceBy || 'mixed';
            if (mode === 'ai') return [];
            if (mode === 'text') return st.aliases;
            // mixed：不会认错的由程序换，易混的留给 AI（AI 已经写成 {{user}} 的自然不会再被换）
            return (st.aliases || []).filter((a) => !isAmbiguousAlias(a, settings, st));
        }

        /**
         * 导出前的最后一步：主角称呼替换 + 用户的词语替换。
         * 同一个状态、同样的设置下换法是固定的，记住上一次整理好的换法：表格、世界书逐格逐条换时不用每次重新整理
         */
        const outMemo = { fn: null };
        function outConv(st) {
            const key = [settings.aliasReplaceBy, settings.useUserMacro, settings.aliasMode, settings.aliasTarget, settings.personaName, settings.protagonistName, settings.aliasAmbiguous, settings.wordReplaceMode, settings.wordReplace, st.protagonist].join('\u0001');
            if (outMemo.fn && outMemo.aliases === st.aliases && outMemo.worldbook === st.worldbook && outMemo.key === key) return outMemo.fn;
            const al = textAliases(st);
            const swap = aliasApplier(al, aliasTargetOf(settings), al.length ? otherCharacterNames(st, al, protagonistOf(settings, st)) : []);
            const rules = textReplaceRules(settings);
            const fn = (s) => applyWordReplace(swap(s), rules);
            Object.assign(outMemo, { fn, aliases: st.aliases, worldbook: st.worldbook, key });
            return fn;
        }
        function outText(s, st) {
            return outConv(st)(s);
        }

        /** 楼层正文的段落：章节标题行换成 <bt> 格式 */
        function bodyParas(i, paras) {
            return floorParts(i, paras).paras;
        }

        /** 设置里要额外放进楼层的标签：从这层 AI 的原始回复里取（已经从正文里挪出来的不重复放） */
        function floorTagBlocks(r, have, list) {
            const out = [];
            for (const tag of splitTagList(list)) {
                if (tag === settings.titleTag || tag === settings.bodyTag) continue;
                if (have.some((x) => x.startsWith(`<${tag}>`))) continue;
                const x = extractTag(r.raw, tag);
                if (x.closed && x.content) out.push(`<${tag}>\n${x.content}\n</${tag}>`);
            }
            return out;
        }

        /** 楼层里正文前、正文后各放哪些标签块：「放正文前面」里写了的标签（包括从正文里挪出来的）放前面 */
        function floorTagLayout(r, extras, kept = []) {
            const beforeNames = splitTagList(settings.floorTagsBefore);
            const isBefore = (x) => beforeNames.some((t) => x.startsWith(`<${t}>`));
            // 手动编辑过标签块：只用编辑后的那份（正文里之后又夹进来的照样带上），不再从回复里补
            if (Array.isArray(r.tagBlocks)) {
                const all = r.tagBlocks.concat(extras.filter((x) => !r.tagBlocks.includes(x)));
                return { before: all.filter(isBefore), after: all.filter((x) => !isBefore(x)) };
            }
            const before = extras.filter(isBefore);
            const after = extras.filter((x) => !isBefore(x));
            // 留在正文里的同名标签也算已经有了：不再从回复里取一份放到正文前后（回复里第一块正是正文里的那块）
            const have = extras.concat(kept);
            return {
                before: before.concat(floorTagBlocks(r, have, settings.floorTagsBefore)),
                after: after.concat(floorTagBlocks(r, have, splitTagList(settings.floorTags).concat(parseCustomTags(settings.customTags).map((t) => t.tag).filter((t) => !beforeNames.includes(t))).join(','))),
            };
        }

        /** 第 i 层楼里正文以外的标签块（状态栏之类，没换称呼的原样），按楼里的先后顺序 */
        function layerTagBlocks(i) {
            const r = E.results[i];
            if (!r || r.status !== 'done') return [];
            const fp = floorParts(i, r.finalParas || []);
            const layout = floorTagLayout(r, fp.extras, fp.kept);
            return layout.before.concat(layout.after);
        }

        /** 楼层正文拆成：正文段落（别的标签块拿掉）+ 拿出来的标签块 */
        function floorParts(i, paras) {
            const layer = E.layers[i];
            const split = splitBodyBlocks(paras.join('\n'), settings.bodyTag, inlineTagList(settings));
            const clean = split.body.split('\n').filter((l) => stripMarks(l).trim().length > 0);
            const dropFirst = settings.titleMode === 'original' && !!(layer.chapters || []).length;
            return { paras: fixSeparators(formatBodyHeadings(clean, settings, E.stats.chapterUnit, { dropFirst, chapters: layer.chapters }), settings.titleTag), extras: split.extras, kept: split.kept };
        }

        function finalState() {
            let n = 0;
            while (n < E.layers.length && E.results[n] && E.results[n].status === 'done') n++;
            return replay(n);
        }

        function exportWorldbook() {
            const st = finalState();
            const target = aliasTargetOf(settings);
            // 没有摘要的层（剧情地图里标了跳过的层、AI 没写摘要的层）不出剧情条目，免得世界书里多出内容是空的条目
            const plot = settings.plotSummaryEntries
                ? st.summaries.filter((s) => String(s.summary || '').trim()).map((s) => ({
                      title: `第${s.layer + 1}层 ${s.title}`,
                      keys: [s.title],
                      content: s.summary,
                  }))
                : [];
            return worldbookToST(st.worldbook, {
                categories: settings.worldbookCategories,
                aliases: textAliases(st),
                target,
                replace: textReplaceRules(settings),
                plotEntries: plot,
                defaultEntries: cfg.defaultEntries || settings.wbDefaultEntries || [],
                plot: { position: settings.plotPosition, depth: settings.plotDepth, order: settings.plotOrder, autoIncrement: settings.plotAutoIncrement !== false },
            });
        }

        function exportTables() {
            const st = finalState();
            if (!st.tables) return [];
            const conv = outConv(st);
            return st.tables.template.tables.map((tb, i) => ({
                name: tb.name,
                data: [tb.columns, ...st.tables.rows[i].map((r) => r.map(conv))],
            }));
        }

        /** 主角的人设：优先「定位=主角」的角色条目，其次条目名或关键词等于主角原名 */
        function exportPersona() {
            const st = finalState();
            const target = aliasTargetOf(settings);
            const chars = st.worldbook.角色 || {};
            const name = protagonistOf(settings, st);
            let hit = Object.entries(chars).find(([, e]) => e.定位 === '主角');
            if (!hit && name) hit = Object.entries(chars).find(([n, e]) => n === name || (e.关键词 || []).includes(name));
            if (!hit) hit = Object.entries(chars).find(([n, e]) => n === target || (e.关键词 || []).includes(target));
            if (!hit) return { name: target, description: '' };
            return { name: target, description: outText(hit[1].内容, st) };
        }

        /** 女主列表（人设已写在世界书角色条目里） */
        function listHeroines() {
            const st = finalState();
            return Object.entries(st.worldbook.角色 || {})
                .filter(([, e]) => e.定位 === '女主')
                .map(([n]) => n);
        }

        /** 角色卡简介：所有层跑完后再调一次 AI，用各层摘要生成 */
        /** opts.usePreset：套酒馆预设（默认不套：预设多是角色扮演用的，套上 AI 容易接着故事往下写） */
        function buildCardInfoRequest(opts = {}) {
            const st = finalState();
            const target = aliasTargetOf(settings);
            const conv = (x) => applyAliases(x, textAliases(st), target, otherCharacterNames(st, textAliases(st), protagonistOf(settings, st)));
            const sums = st.summaries.filter((x) => String(x.summary || '').trim()).map((x) => `- 第${x.layer + 1}层 ${conv(x.title)}：${conv(x.summary)}`).join('\n');
            const heroines = listHeroines().map(conv).join('、') || '（无）';
            const prompt = `你是资料整理助手。下面是一部小说已导入部分的分层摘要，主角在聊天里叫「${target}」。任务是给这部小说写角色卡信息，不是续写小说：不要接着故事往下写，不要写正文、对话。

## 分层摘要
${sums}

## 输出格式（只输出这两段，别的什么都不要写）
<简介>200 到 400 字的作品简介：世界观、主角处境、主要人物（${heroines}），不剧透结局</简介>
<场景>一句话说明聊天的场景：这是按原著逐层导入的小说正文，${target} 是主角</场景>`;
            return { prompt, messages: opts.usePreset ? buildMessages(prompt) : [{ role: 'user', content: prompt }] };
        }

        async function generateCardInfo(opts = {}) {
            return runSingle(() => generateCardInfoInner(opts));
        }

        async function generateCardInfoInner(opts) {
            const req = buildCardInfoRequest(opts);
            const raw = addUsage(null, req.messages, await cfg.callModel(req.messages, { layer: -1, attempt: 0, prompt: req.prompt, purpose: 'card' }));
            E.cardInfo = { description: extractTag(raw, '简介').content, scenario: extractTag(raw, '场景').content };
            return E.cardInfo;
        }

        /**
         * 存进度时每层的「完整消息」（request）里把本层提示词那一大段换成一个记号：这段和 prompt 是同一份字，
         * 存两遍会让进度文件大出三分之一（每层几万字），每次存进度都要多写这么多。读回来时再换回去。
         */
        const PROMPT_MARK = '\u0001NIM-PROMPT\u0001';
        function packRequest(r) {
            if (!r || r.requestPacked || typeof r.prompt !== 'string' || r.prompt.length < 200 || !Array.isArray(r.request)) return r;
            if (r.request.some((m) => m && typeof m.content === 'string' && m.content.includes(PROMPT_MARK))) return r;
            let hit = false;
            const request = r.request.map((m) => {
                const k = m && typeof m.content === 'string' ? m.content.indexOf(r.prompt) : -1;
                if (k < 0) return m;
                hit = true;
                return { ...m, content: m.content.slice(0, k) + PROMPT_MARK + m.content.slice(k + r.prompt.length) };
            });
            return hit ? { ...r, request, requestPacked: true } : r;
        }
        function unpackRequest(r) {
            if (!r || !r.requestPacked) return r;
            const out = { ...r };
            delete out.requestPacked;
            if (Array.isArray(r.request) && typeof r.prompt === 'string') out.request = r.request.map((m) => (m && typeof m.content === 'string' && m.content.includes(PROMPT_MARK) ? { ...m, content: m.content.split(PROMPT_MARK).join(r.prompt) } : m));
            return out;
        }
        /** 连同这层的撤销记录一起处理（撤销记录里各有各的 prompt、request） */
        function mapWithUndo(r, fn) {
            if (!r) return r;
            let out = fn(r);
            if (Array.isArray(r.undo) && r.undo.length) {
                const undo = r.undo.map(fn);
                if (undo.some((u, k) => u !== r.undo[k])) out = { ...out, undo };
            }
            return out;
        }

        function serialize() {
            return {
                version: VERSION,
                settings,
                layers: E.layers,
                results: E.results.map((r) => mapWithUndo(r, packRequest)),
                stats: E.stats,
                reviewing: E.reviewing,
                cardInfo: E.cardInfo || null,
                wbEdits: E.wbEdits || [],
            };
        }

        function restore(data) {
            if (!data) return;
            E.layers = data.layers || [];
            E.results = (data.results || []).map((r) => (r && r.status === 'running' ? null : dropParaLabels(settleChangeMarks(mapWithUndo(r, unpackRequest)))));
            E.stats = data.stats || E.stats;
            E.reviewing = data.reviewing ?? null;
            E.cardInfo = data.cardInfo || null;
            E.wbEdits = Array.isArray(data.wbEdits) ? data.wbEdits : [];
            E.wbEditsVer = (E.wbEditsVer || 0) + 1;
        }

        // ============================================
        // 整理世界书：历史版本、回退、AI 合并、同一角色合并
        // ============================================

        function doneCount() {
            let n = 0;
            while (n < E.layers.length && E.results[n] && E.results[n].status === 'done') n++;
            return n;
        }

        /** 界面上显示的条目名（主角名会换成 {{user}}）对回内部条目名 */
        function resolveEntry(category, displayName) {
            const st = finalState();
            const items = (st.worldbook || {})[category] || {};
            if (items[displayName]) return { name: displayName, entry: items[displayName] };
            for (const [n, e] of Object.entries(items)) if (outText(n, st) === displayName) return { name: n, entry: e };
            return null;
        }

        function addWbEdit(ed) {
            const n = doneCount();
            if (!n) throw new Error('还没有处理完的层');
            E.wbEdits.push({ ...ed, layer: n - 1, time: Date.now() });
            E.wbEditsVer = (E.wbEditsVer || 0) + 1;
            emit('wb-edited', { edit: E.wbEdits[E.wbEdits.length - 1] });
        }

        /**
         * 一条世界书在每一层处理完后的样子（只列有变化的层）。
         * kind：new 新建、replace 整条替换、append 接在后面、edit 手动修改。
         */
        function entryHistory(category, displayName) {
            const hit = resolveEntry(category, displayName);
            if (!hit) return [];
            const keys = hit.entry.关键词 || [];
            const out = [];
            let prev = null;
            const n = doneCount();
            for (let k = 0; k < n; k++) {
                const st = replay(k + 1);
                const found = findEntryByKey(st.worldbook || {}, category, hit.name, keys);
                if (!found) continue;
                const e = st.worldbook[category][found];
                const content = String(e.内容 || '');
                if (prev !== null && content === prev) continue;
                const edited = (E.wbEdits || []).some((ed) => ed.layer === k && ed.category === category);
                const kind = prev === null ? 'new' : edited ? 'edit' : content.startsWith(prev) ? 'append' : 'replace';
                out.push({ layer: k, name: found, keys: e.关键词 || [], content, kind });
                prev = content;
            }
            return out;
        }

        /** 把这条改成指定内容（回退到某个版本就传那个版本的内容），后面的层在这个基础上接着改 */
        function setEntryContent(category, displayName, content) {
            const hit = resolveEntry(category, displayName);
            if (!hit) throw new Error('找不到这条');
            addWbEdit({ type: 'set', category, name: hit.name, keys: hit.entry.关键词 || [], content: String(content || '') });
        }

        async function callTool(prompt, system) {
            const messages = [
                { role: 'system', content: system },
                { role: 'user', content: prompt },
            ];
            return callAndLog(null, messages, { layer: -1, attempt: 0, prompt, purpose: 'wb-tool' });
        }

        /** 拿第 fromLayer 层那个版本当底，加上之后各层的新信息，让 AI 合成完整一条（不保存，返回内容给界面确认） */
        async function aiMergeEntry(category, displayName, fromLayer) {
            const hist = entryHistory(category, displayName);
            const base = hist.find((h) => h.layer === fromLayer);
            if (!base) throw new Error('找不到这个版本');
            const later = hist.filter((h) => h.layer > fromLayer);
            if (!later.length) return base.content;
            const pieces = later.map((h, k) => {
                const prevContent = k === 0 ? base.content : later[k - 1].content;
                const part = h.kind === 'append' && h.content.startsWith(prevContent) ? h.content.slice(prevContent.length).trim() : h.content;
                return `【第 ${h.layer + 1} 层之后${h.kind === 'append' ? '接上的' : '的版本'}】\n${part}`;
            });
            const prompt = `下面是世界书里一个条目的一个完整版本，以及它之后各层得到的内容（有的是新信息，有的是 AI 当时写的版本，可能只写了新的部分）。请合成这个条目最新的完整一条：
- 完整版本里仍然成立的信息都保留，和后来的信息冲突的以后来的为准
- 后来各层的新信息都合进去，同样的信息不要重复
- 格式、写法照完整版本，不要写「本层新增」「更新」这类字样
- 只输出合成后的条目内容，不要写别的

【完整版本（第 ${base.layer + 1} 层之后）】
${base.content}

${pieces.join('\n\n')}`;
            const text = await callTool(prompt, '你是世界书条目整理工具。只输出合成后的完整条目内容，不写任何别的话。');
            const out = String(text || '').replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
            if (!out) throw new Error('AI 没有回内容');
            return out;
        }

        /** 疑似同一个的条目：关键词有交集、名字互相包含、或者名字后两个字一样（和 TXT 转世界书一样的规则） */
        function findDuplicateGroups(categories) {
            const st = finalState();
            const wb = st.worldbook || {};
            const cats = categories && categories.length ? categories : Object.keys(wb);
            const shortMatch = (a, b) => {
                const sh = (x) => (x.length <= 3 ? x : x.slice(-2));
                return sh(a) === sh(b) || a.includes(sh(b)) || b.includes(sh(a));
            };
            const groups = [];
            for (const cat of cats) {
                const items = wb[cat] || {};
                const names = Object.keys(items);
                const done = new Set();
                for (let i = 0; i < names.length; i++) {
                    if (done.has(names[i])) continue;
                    const g = [names[i]];
                    const ka = new Set(items[names[i]].关键词 || []);
                    for (let j = i + 1; j < names.length; j++) {
                        if (done.has(names[j])) continue;
                        const kb = items[names[j]].关键词 || [];
                        if (kb.some((k) => ka.has(k)) || names[i].includes(names[j]) || names[j].includes(names[i]) || shortMatch(names[i], names[j])) {
                            g.push(names[j]);
                            done.add(names[j]);
                        }
                    }
                    if (g.length > 1) {
                        g.forEach((n) => done.add(n));
                        groups.push({ category: cat, names: g });
                    }
                }
            }
            return groups;
        }

        /** 让 AI 判断每组是不是同一个人/东西，返回确认是同一个的组（names、mainName、reason） */
        async function verifyDuplicateGroups(groups) {
            if (!groups.length) return [];
            const wb = finalState().worldbook || {};
            const st = finalState();
            const show = (cat, n) => {
                const e = (wb[cat] || {})[n] || {};
                const c = String(e.内容 || '');
                return `【${outText(n, st)}】关键词：${(e.关键词 || []).map((k) => outText(k, st)).join('、') || '无'}\n内容：${outText(c.slice(0, 300), st)}${c.length > 300 ? '…' : ''}`;
            };
            const prompt = `下面每组是世界书里名字或关键词相近的条目，请判断每组里哪些是同一个人（或同一个事物）：全名和简称、别名、昵称、代号、知道真名前后的两种叫法都算同一个；名字像但身份、经历明显不同的不算。

${groups.map((g, k) => `### 第 ${k + 1} 组（${g.category}）\n${g.names.map((n) => show(g.category, n)).join('\n')}`).join('\n\n')}

只输出 JSON：{"results": [{"组": 1, "同一个": ["条目名", "条目名"], "保留名": "更完整或更常用的名字", "理由": "一句话"}]}。条目名照上面【】里的原样抄；一组里没有同一个的就不写这一组；一组里有两拨不同的人就各写一条。`;
            const text = await callTool(prompt, '你是世界书去重工具。只输出 JSON，不写任何别的话。');
            const data = parseLooseJson(text);
            const list = Array.isArray(data) ? data : data.results || [];
            const out = [];
            for (const x of list) {
                const g = groups[Number(x.组 ?? x.group ?? x.pair) - 1];
                if (!g) continue;
                const back = (dn) => g.names.find((n) => n === dn || outText(n, st) === dn);
                const names = uniq((x.同一个 || x.names || []).map(back).filter(Boolean));
                if (names.length < 2) continue;
                const main = back(x.保留名 || x.mainName || '') || names.slice().sort((a, b) => String(((wb[g.category] || {})[b] || {}).内容 || '').length - String(((wb[g.category] || {})[a] || {}).内容 || '').length)[0];
                out.push({ category: g.category, names, mainName: names.includes(main) ? main : names[0], reason: String(x.理由 || x.reason || ''), display: names.map((n) => outText(n, st)) });
            }
            return out;
        }

        /** 把同一个人的几条合成一条：AI 合并内容（失败就按顺序拼起来），存成手动修改 */
        /** AI 拒绝合并时常见的说法 */
        const MERGE_REFUSED_RE = /(并?不是同一个|不是同一人|完全不同的角色|不做合并|不进行合并|无法合并|不能合并|分别保留|保持原样不变)/;

        async function mergeDuplicateGroup(group) {
            const wb = finalState().worldbook || {};
            const items = wb[group.category] || {};
            const names = group.names.filter((n) => items[n]);
            if (names.length < 2) throw new Error('这几条已经不在了');
            let content = '';
            const prompt = `下面几条世界书条目已经确认是同一个人（或同一个事物），请合成完整的一条，条目名用「${group.mainName}」：
- 是不是同一个已经由用户确认过了（常见情况：知道真名前后的两种叫法、伪装或换了身份、代号和本名），不要再判断、不要质疑，也不要分开写
- 看起来矛盾的地方（名字、身份、种族、外貌不同）按剧情先后写成前后变化，比如「起初以黑袍精灵身份出现，后来揭露是……」
- 每条里的信息都保留，重复的只写一次；格式、写法照最完整的那条，不要写「合并」「补充」这类字样
- 只输出合成后的一条条目内容，不要写解释、不要写别的

${names.map((n) => `【${n}】\n${items[n].内容 || ''}`).join('\n\n')}`;
            const system = '你是世界书条目整理工具。用户已确认这几条是同一个，只输出合成后的完整一条，不写任何解释。';
            for (let attempt = 0; attempt < 2 && !content; attempt++) {
                try {
                    const text = String((await callTool(attempt ? `${prompt}\n\n（上一次你没有合并，而是说它们不是同一个。用户已经确认是同一个，这次必须合成一条。）` : prompt, system)) || '').trim();
                    // AI 不肯合（说不是同一个、分别保留），这次结果不能用
                    if (!MERGE_REFUSED_RE.test(text)) content = text;
                } catch (e) {
                    if (String(e.message || e) === 'ABORTED') throw e;
                    break;
                }
            }
            if (!content && group.manual) throw new Error('AI 两次都不肯合成一条（它认为不是同一个），没有改动；可以换个模型再试，或者用「修改」自己写');
            if (!content) content = names.map((n) => items[n].内容 || '').filter(Boolean).join('\n\n');
            addWbEdit({ type: 'merge', category: group.category, names, mainName: group.mainName, content });
            return content;
        }

        /** 改一条：内容、条目名、关键词（关键词整组换掉），哪个没传就不动 */
        function editEntry(category, displayName, { content, newName, newKeys } = {}) {
            const hit = resolveEntry(category, displayName);
            if (!hit) throw new Error('找不到这条');
            const st = finalState();
            const ed = { type: 'edit', category, name: hit.name, keys: hit.entry.关键词 || [] };
            if (content !== undefined) ed.content = String(content);
            // 界面上看到的是换过主角名的写法；没改的就原样留着内部名字
            const nn = String(newName || '').trim();
            if (nn && nn !== displayName && nn !== outText(hit.name, st)) ed.newName = nn;
            if (newKeys !== undefined) {
                const shownKeys = (hit.entry.关键词 || []).map((k) => outText(k, st));
                const back = (k) => {
                    const i = shownKeys.indexOf(k);
                    return i >= 0 ? hit.entry.关键词[i] : k;
                };
                const keys = splitKeys(newKeys).map(back);
                if (keys.join('\u0001') !== (hit.entry.关键词 || []).join('\u0001')) ed.newKeys = keys;
            }
            if (ed.content === undefined && !ed.newName && !ed.newKeys) return false;
            addWbEdit(ed);
            return true;
        }

        function deleteEntry(category, displayName) {
            const hit = resolveEntry(category, displayName);
            if (!hit) throw new Error('找不到这条');
            addWbEdit({ type: 'delete', category, name: hit.name, keys: hit.entry.关键词 || [] });
        }

        /** 单条的酒馆设置：constant 常驻（蓝灯）/ false 关键词触发（绿灯）、position、depth、order、disable；传空对象就是恢复按分类 */
        function setEntryConfig(category, displayName, cfg2) {
            const hit = resolveEntry(category, displayName);
            if (!hit) throw new Error('找不到这条');
            addWbEdit({ type: 'config', category, name: hit.name, keys: hit.entry.关键词 || [], cfg: { ...(cfg2 || {}) } });
        }

        function entryConfig(category, displayName) {
            const hit = resolveEntry(category, displayName);
            const cat = normalizeCategories(settings.worldbookCategories).find((c) => c.name === category) || normalizeCategory({ name: category });
            return { own: (hit && hit.entry._cfg) || {}, category: { constant: !!cat.constant, position: cat.defaultPosition, depth: cat.defaultDepth, order: cat.defaultOrder } };
        }

        /** 手动挑几条合成一条（同一个分类） */
        async function mergeEntries(category, displayNames, mainDisplay) {
            const names = uniq(displayNames.map((d) => (resolveEntry(category, d) || {}).name).filter(Boolean));
            if (names.length < 2) throw new Error('至少选两条');
            const main = (resolveEntry(category, mainDisplay) || {}).name;
            return mergeDuplicateGroup({ category, names, mainName: names.includes(main) ? main : names[0], manual: true });
        }

        /** 这条出现、改动过的那几层原文（新的在前，总字数有上限），重新生成时给 AI 看 */
        function entrySources(category, displayName, maxChars = 40000) {
            const hist = entryHistory(category, displayName);
            const layers = [...new Set(hist.map((h) => h.layer))].sort((a, b) => b - a);
            const out = [];
            let used = 0;
            for (const i of layers) {
                const text = (E.layers[i].paras || []).map((p) => p.text).join('\n');
                if (used && used + text.length > maxChars) break;
                out.push({ layer: i, text: used + text.length > maxChars ? text.slice(0, maxChars) : text });
                used += text.length;
            }
            return out.sort((a, b) => a.layer - b.layer);
        }

        /** 按这条出现过的几层原文和用户的要求重写这一条（不保存，返回内容给界面确认，可以多次重来） */
        async function rerollEntry(category, displayName, requirement = '') {
            const hit = resolveEntry(category, displayName);
            if (!hit) throw new Error('找不到这条');
            const st = finalState();
            const src = entrySources(category, displayName);
            if (!src.length) throw new Error('找不到这条出现过的层');
            const isChar = /角色|人物/.test(category);
            const prompt = `请根据下面的原文，重新写世界书「${category}」分类里的条目「${outText(hit.name, st)}」，写成完整的一条。
- 只写原文里有的信息，不要编造；原文没写的就不写
- 以原文最新的情况为准；前后有变化的写清楚现在的状态
- 现有内容里原文能对上的信息保留，写错的改掉，漏掉的补上
${isChar ? PERSONA_GUIDE.replace(/^- 角色条目多给一个[^\n]*\n/, '') + '\n' : ''}- 主角写成 ${aliasTargetOf(settings)}
- 只输出条目内容，不要写条目名、标签、JSON 或别的话
${String(requirement || '').trim() ? `
## 用户的要求（最优先）
${String(requirement).trim()}
` : ''}
## 现有内容
关键词：${(hit.entry.关键词 || []).map((k) => outText(k, st)).join('、') || '无'}
${outText(String(hit.entry.内容 || ''), st)}

## 原文（这条出现、改动过的几层）
${src.map((x) => `【第 ${x.layer + 1} 层】\n${x.text}`).join('\n\n')}`;
            const text = await callTool(prompt, '你是世界书条目编写工具。只输出条目内容，不写任何别的话。');
            const out = String(text || '').replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
            if (!out) throw new Error('AI 没有回内容');
            return out;
        }

        /** 关键词精简：AI 只留能直接叫出来的称呼（和 TXT 转世界书同样的规则），返回有变化的条目，界面勾选后再应用 */
        async function simplifyKeywords(categories) {
            const st = finalState();
            const wb = st.worldbook || {};
            const cats = (categories && categories.length ? categories : Object.keys(wb)).filter((c) => wb[c] && Object.keys(wb[c]).length);
            const out = [];
            for (const cat of cats) {
                const all = Object.entries(wb[cat]).filter(([, e]) => (e.关键词 || []).length > 1);
                const isChar = /角色|人物/.test(cat);
                const rules = isChar
                    ? `- 保留：本名、姓、名、全名、简称、小名、外号、绰号、代号、称号、别名
- 删除：外貌（银发、红瞳）、身份职业（学生、队长）、性格（冷酷）、关系描述（主角的妹妹）、所属组织、能力，以及任何不能直接当称呼喊出来的词`
                    : `- 保留：正式名称、简称、别称、俗称、旧称、代号
- 删除：属性和状态描写、功能用途、所属关系，以及任何不能直接指代它的描述性词`;
                for (let b = 0; b < all.length; b += 25) {
                    const batch = all.slice(b, b + 25);
                    const shown = batch.map(([n, e]) => ({ n, e, dn: outText(n, st), dk: (e.关键词 || []).map((k) => outText(k, st)) }));
                    const prompt = `下面是世界书「${cat}」分类的条目，请精简每条的关键词。关键词用来在正文里触发这一条，只该留能直接指代${isChar ? '这个人' : '这个东西'}的称呼，描述性的词会乱触发。
${rules}
- 每条留 2 到 6 个，宁缺毋滥；不要新造原来没有的词；条目名必须留着；已经很干净的原样返回

${shown.map((x, k) => `${k + 1}. 【${x.dn}】\n现有关键词：${x.dk.join('、')}\n内容摘要：${String(outText(x.e.内容 || '', st)).slice(0, 150)}`).join('\n\n')}

只输出 JSON：{"results": [{"name": "条目名", "keywords": ["关键词1", "关键词2"]}]}`;
                    const data = parseLooseJson(await callTool(prompt, '你是世界书关键词整理工具。只输出 JSON，不写任何别的话。'));
                    const list = Array.isArray(data) ? data : (data && data.results) || [];
                    for (const r of list) {
                        const x = shown.find((y) => y.dn === String(r.name || r.条目名 || '').trim());
                        if (!x) continue;
                        // 只认原来就有的词，条目名必须留着；没变少就当没精简
                        const picked = uniq((r.keywords || r.关键词 || []).map((k) => String(k).trim())).filter((k) => x.dk.includes(k));
                        const keep = uniq([x.dn, ...picked]);
                        if (keep.length >= x.dk.length || !keep.length) continue;
                        out.push({ category: cat, name: x.dn, before: x.dk, after: keep, removed: x.dk.filter((k) => !keep.includes(k)) });
                    }
                }
            }
            return out;
        }

        /** 应用精简结果（items 是 simplifyKeywords 返回的那几条），一次算一条修改，可以整体撤销 */
        function applyKeywordSimplify(items) {
            const st = finalState();
            const edits = [];
            for (const it of items || []) {
                const hit = resolveEntry(it.category, it.name);
                if (!hit) continue;
                const shownKeys = (hit.entry.关键词 || []).map((k) => outText(k, st));
                const keys = uniq(it.after.map((k) => {
                    const i = shownKeys.indexOf(k);
                    return i >= 0 ? hit.entry.关键词[i] : k;
                }));
                edits.push({ type: 'edit', category: it.category, name: hit.name, keys: hit.entry.关键词 || [], newKeys: uniq([hit.name, ...keys]) });
            }
            if (!edits.length) return 0;
            addWbEdit({ type: 'batch', label: `精简关键词 ${edits.length} 条`, edits });
            return edits.length;
        }

        /** 整理一条：去掉重复信息、合并相似描述（不保存，返回整理后的内容给界面确认） */
        async function consolidateEntry(category, displayName, template) {
            const hit = resolveEntry(category, displayName);
            if (!hit) throw new Error('找不到这条');
            const st = finalState();
            const tpl = String(template || settings.wbConsolidatePrompt || '').trim() || DEFAULT_CONSOLIDATE_PROMPT;
            const content = outText(String(hit.entry.内容 || ''), st);
            const prompt = tpl.includes('{CONTENT}') ? tpl.replace('{CONTENT}', () => content) : `${tpl}\n\n## 原始内容\n${content}`;
            let out = String((await callTool(prompt, '你是世界书条目整理工具。只输出整理后的条目内容，不写任何别的话。')) || '').trim();
            const fenced = out.match(/```(?:markdown|md|text|txt)?\s*([\s\S]*?)```/i);
            if (fenced) out = fenced[1].trim();
            out = out.replace(/^整理后的内容[:：]\s*/, '').trim();
            if (!out) throw new Error('AI 没有回内容');
            return { before: content, after: out };
        }

        /** 应用整理结果（[{category, name, content}]），一次算一条修改，可以整体撤销 */
        function applyConsolidated(items) {
            const edits = [];
            for (const it of items || []) {
                const hit = resolveEntry(it.category, it.name);
                if (!hit || !String(it.content || '').trim()) continue;
                edits.push({ type: 'edit', category: it.category, name: hit.name, keys: hit.entry.关键词 || [], content: String(it.content) });
            }
            if (!edits.length) return 0;
            addWbEdit({ type: 'batch', label: `整理条目 ${edits.length} 条`, edits });
            return edits.length;
        }

        /** 条目里有这些标签的（比如 AI 把 <thinking> 写进了内容），列出来；apply 为 true 就直接删掉 */
        function cleanEntryTags(tags, apply = false) {
            const st = finalState();
            const list = splitKeys(tags).map((t) => t.replace(/^<\/?|>$/g, ''));
            const out = [];
            const edits = [];
            for (const [cat, items] of Object.entries(st.worldbook || {})) {
                for (const [n, e] of Object.entries(items || {})) {
                    const before = String(e.内容 || '');
                    const after = stripTagBlocks(before, list);
                    if (after === before.trim() || after === before) continue;
                    out.push({ category: cat, name: outText(n, st), removedChars: before.length - after.length });
                    edits.push({ type: 'edit', category: cat, name: n, keys: e.关键词 || [], content: after });
                }
            }
            if (apply && edits.length) addWbEdit({ type: 'batch', label: `清理标签 ${edits.length} 条`, edits });
            return out;
        }

        /** 手动修改列表（新的在后），可以撤销 */
        function listWbEdits() {
            return (E.wbEdits || []).map((ed, k) => ({ index: k, ...ed }));
        }

        function removeWbEdit(k) {
            if (!E.wbEdits[k]) return;
            E.wbEdits.splice(k, 1);
            E.wbEditsVer = (E.wbEditsVer || 0) + 1;
            emit('wb-edited', {});
        }

        return Object.assign(E, {
            prepare,
            run,
            accept,
            reject,
            rejectSmart,
            editLayer,
            editLayerRange,
            redoWithPrompt,
            redoWithFeedback,
            regenJson,
            regenJsonRange,
            applyReplaceToResults,
            previewReplaceInResults,
            setLayerNote,
            rerollLayer,
            adoptCall,
            estimateRemaining,
            resetFrom,
            replay,
            renderFloors,
            markedBody,
            finalState,
            exportWorldbook,
            exportTables,
            exportPersona,
            listHeroines,
            buildCardInfoRequest,
            generateCardInfo,
            serialize,
            restore,
            requestPause() {
                E.pauseRequested = true;
            },
            pauseAfterCurrentLayer() {
                E.pauseAfterCurrent = true;
            },
            stop() {
                E.stopRequested = true;
            },
            /**
             * 用户手动确认没对上的补丁：只放行「超过字数」的那些（锚点对不上的放行了也打不上去）。
             * k 是 patchStats.failed 里的下标，不传就全部放行。返回放行了几条。
             */
            forcePatches,
            retryFailedPatches,
            dropFailedPatches,
            revertFix,
            compareFor,
            compareInfo,
            entryHistory,
            setEntryContent,
            aiMergeEntry,
            findDuplicateGroups,
            verifyDuplicateGroups,
            mergeDuplicateGroup,
            listWbEdits,
            removeWbEdit,
            undoLayer,
            appendText,
            manualEditLayer,
            layerTagBlocks,
            editEntry,
            deleteEntry,
            setEntryConfig,
            entryConfig,
            mergeEntries,
            rerollEntry,
            entrySources,
            simplifyKeywords,
            applyKeywordSimplify,
            cleanEntryTags,
            consolidateEntry,
            applyConsolidated,
            buildRequestFor(i) {
                return buildRequest(i, replay(i));
            },
        });
    }

    // ============================================
    // 酒馆预设解析（与小说翻译模块同一规则，精简版）
    // ============================================
    const ST_MARKERS = ['chatHistory', 'worldInfoBefore', 'worldInfoAfter', 'charDescription', 'charPersonality', 'scenario', 'personaDescription', 'dialogueExamples'];

    function parseTavernPreset(json) {
        if (!json || !Array.isArray(json.prompts)) throw new Error('不是有效的酒馆对话补全预设（缺少 prompts 数组）');
        const byId = {};
        for (const p of json.prompts) if (p && p.identifier) byId[p.identifier] = p;
        let order = null;
        if (Array.isArray(json.prompt_order) && json.prompt_order.length) {
            const global =
                json.prompt_order.find((o) => o.character_id === 100001) ||
                json.prompt_order.slice().sort((a, b) => (b?.order?.length || 0) - (a?.order?.length || 0))[0];
            order = Array.isArray(global && global.order) ? global.order : null;
        }
        if (!order) order = json.prompts.map((p) => ({ identifier: p.identifier, enabled: p.enabled !== false }));
        const chain = [];
        let hasSlot = false;
        for (const item of order) {
            const p = byId[item.identifier];
            if (!p) continue;
            if (p.marker === true || ST_MARKERS.includes(p.identifier)) {
                if (p.identifier === 'chatHistory') {
                    chain.push({ role: 'user', content: '{PROMPT}', enabled: true });
                    hasSlot = true;
                }
                continue;
            }
            const content = (p.content || '').trim();
            if (!content) continue;
            let role = p.role || 'system';
            if (!['system', 'user', 'assistant'].includes(role)) role = 'system';
            chain.push({ role, content, enabled: item.enabled !== false });
        }
        if (!hasSlot) chain.push({ role: 'user', content: '{PROMPT}', enabled: true });
        const num = (v) => (typeof v === 'number' && !isNaN(v) ? v : null);
        return {
            chain,
            params: {
                temperature: num(json.temperature),
                maxTokens: num(json.openai_max_tokens) ?? num(json.max_tokens),
            },
        };
    }

    // ============================================
    // 酒馆预设（条目可开关、排序、编辑；和柏宝绘的重型提示词同一套规则）
    // ============================================

    // 每层提示词的占位条目，相当于酒馆预设里「聊天记录」的位置
    const PRESET_SLOT_ID = 'nim-layer-prompt';

    function presetSlotEntry() {
        return { id: PRESET_SLOT_ID, name: '本层提示词（小说正文和任务）', role: 'user', content: '', enabled: true, position: 'relative', depth: 0, order: 100 };
    }

    function presetDefaults() {
        return { name: '', entries: [presetSlotEntry()], squash: false };
    }

    const normRole = (v) => (v === 'user' || v === 'assistant' ? v : 'system');
    const finiteInt = (v, fb, min = 0) => {
        const n = typeof v === 'number' ? v : Number(v);
        return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : fb;
    };

    function normalizePresetEntry(id, e) {
        return {
            id,
            name: typeof e.name === 'string' ? e.name : id,
            role: normRole(e.role),
            content: typeof e.content === 'string' ? e.content : '',
            enabled: typeof e.enabled === 'boolean' ? e.enabled : true,
            position: e.position === 'depth' ? 'depth' : 'relative',
            depth: finiteInt(e.depth, 4),
            order: finiteInt(e.order, 100, Number.MIN_SAFE_INTEGER),
        };
    }

    /** 设置兜底：占位条目缺了补到末尾、重复的只留一个（旧版存的 extras 不再保留） */
    function normalizePreset(raw) {
        const r = raw && typeof raw === 'object' ? raw : {};
        const seen = new Set();
        const entries = [];
        for (const e of Array.isArray(r.entries) ? r.entries : []) {
            if (!e || typeof e !== 'object') continue;
            const id = typeof e.id === 'string' && e.id ? e.id : '';
            if (!id || seen.has(id)) continue;
            seen.add(id);
            entries.push(id === PRESET_SLOT_ID ? presetSlotEntry() : normalizePresetEntry(id, e));
        }
        if (!seen.has(PRESET_SLOT_ID)) entries.push(presetSlotEntry());
        return { name: typeof r.name === 'string' ? r.name : '', entries, squash: r.squash === true };
    }

    /** 旧版的消息链（{role, content, enabled}，{PROMPT} 处放提示词）转成条目 */
    function presetFromMessageChain(chain) {
        const entries = [];
        let slot = false;
        (Array.isArray(chain) ? chain : []).forEach((m, i) => {
            const content = String((m && m.content) || '');
            if (!slot && content.includes('{PROMPT}')) {
                const [before, after] = content.split('{PROMPT}');
                if (before.trim()) entries.push(normalizePresetEntry(`nim-chain-${i}a`, { name: `消息 ${i + 1}（前半）`, role: m.role, content: before.trim(), enabled: m.enabled !== false }));
                entries.push(presetSlotEntry());
                if ((after || '').trim()) entries.push(normalizePresetEntry(`nim-chain-${i}b`, { name: `消息 ${i + 1}（后半）`, role: m.role, content: after.trim(), enabled: m.enabled !== false }));
                slot = true;
            } else if (content.trim()) {
                entries.push(normalizePresetEntry(`nim-chain-${i}`, { name: `消息 ${i + 1}`, role: m.role, content, enabled: m.enabled !== false }));
            }
        });
        return normalizePreset({ entries });
    }

    /** 和 TXT转世界书 一样取酒馆列表：全局的 100001，没有就取最后一份（酒馆最后存的那份）；提示词管理器导出的是平铺的一份 */
    function pickPromptOrder(raw) {
        if (!Array.isArray(raw) || !raw.length) return null;
        if (raw.every((x) => x && typeof x === 'object' && 'identifier' in x)) return raw;
        const lists = raw.filter((x) => x && typeof x === 'object' && Array.isArray(x.order));
        const g = lists.find((x) => Number(x.character_id) === 100001) || lists[lists.length - 1];
        return g ? g.order : null;
    }

    /**
     * 解析酒馆聊天补全预设（整份预设，或提示词管理器单独导出的 {data:{prompts, prompt_order}}）。
     * 和 TXT转世界书 一样只按酒馆的条目列表（prompt_order）走，顺序和开关跟酒馆里看到的一致；
     * 条目库里有、列表里没放的条目酒馆里看不到也不发送，这里同样不导入（没有 prompt_order 时按 prompts 原顺序）；
     * 角色卡、世界书等标记条目不导入；「聊天记录」换成本层提示词。
     */
    function parseSTPreset(json) {
        const root = json && typeof json === 'object' ? json : null;
        const data = root && root.data && typeof root.data === 'object' ? root.data : root;
        const prompts = data && data.prompts;
        if (!Array.isArray(prompts) || !prompts.length) throw new Error('没有找到预设条目（prompts），请导入酒馆的聊天补全预设 JSON');
        const byId = new Map();
        for (const p of prompts) if (p && typeof p.identifier === 'string' && p.identifier && !byId.has(p.identifier)) byId.set(p.identifier, p);
        const order = pickPromptOrder(data.prompt_order);
        const seq = [];
        const placed = new Set();
        for (const it of order || []) {
            const id = it && typeof it.identifier === 'string' ? it.identifier : '';
            if (!id || placed.has(id) || !byId.has(id)) continue;
            placed.add(id);
            seq.push({ id, enabled: typeof it.enabled === 'boolean' ? it.enabled : true });
        }
        if (!order) for (const id of byId.keys()) if (!placed.has(id)) seq.push({ id, enabled: null });
        const toEntry = (id, p, enabled) => {
            const self = typeof p.enabled === 'boolean' ? p.enabled : true;
            return {
                id,
                name: typeof p.name === 'string' && p.name.trim() ? p.name : id,
                role: normRole(p.role),
                content: typeof p.content === 'string' ? p.content : '',
                enabled: enabled ?? self,
                position: Number(p.injection_position) === 1 ? 'depth' : 'relative',
                depth: finiteInt(p.injection_depth, 4),
                order: finiteInt(p.injection_order, 100, Number.MIN_SAFE_INTEGER),
            };
        };
        const entries = [];
        let slotPlaced = false;
        let droppedMarkers = 0;
        for (const { id, enabled } of seq) {
            const p = byId.get(id);
            if (id === 'chatHistory') {
                if (!slotPlaced) entries.push(presetSlotEntry());
                slotPlaced = true;
                continue;
            }
            if (p.marker === true || ST_MARKERS.includes(id)) {
                droppedMarkers++;
                continue;
            }
            entries.push(toEntry(id, p, enabled));
        }
        if (!slotPlaced) entries.push(presetSlotEntry());
        const imported = entries.filter((e) => e.id !== PRESET_SLOT_ID);
        const num = (v) => (typeof v === 'number' && !isNaN(v) ? v : null);
        return {
            entries,
            skipped: order ? byId.size - placed.size : 0,
            squash: data.squash_system_messages === true || root.squash_system_messages === true,
            promptCount: imported.length,
            enabledCount: imported.filter((e) => e.enabled).length,
            droppedMarkers,
            hadChatHistory: slotPlaced,
            params: { temperature: num(root.temperature), maxTokens: num(root.openai_max_tokens) ?? num(root.max_tokens) },
        };
    }

    /**
     * 按条目拼消息：相对条目按列表顺序，占位条目换成本层提示词；
     * 深度条目按酒馆规则插在本层提示词前后（深度 0 在最后，同深度按顺序从小到大，同顺序同身份合并）；
     * 关闭的、空的条目跳过；squash 时相邻的 system 合并。
     */
    function assemblePresetMessages(preset, prompt, substitute) {
        const sub = typeof substitute === 'function' ? substitute : (t) => t;
        const p = normalizePreset(preset);
        const live = p.entries
            .filter((e) => e.id === PRESET_SLOT_ID || e.enabled)
            .map((e) => (e.id === PRESET_SLOT_ID ? e : { ...e, content: sub(e.content) }))
            .filter((e) => e.id === PRESET_SLOT_ID || e.content.trim());
        const depthEntries = live.filter((e) => e.id !== PRESET_SLOT_ID && e.position === 'depth');
        // 和酒馆一样在倒序的「聊天」里按深度插入再翻回来；这里聊天只有本层提示词这一条
        const rev = [{ role: 'user', content: prompt }];
        let ins = 0;
        for (const depth of [...new Set(depthEntries.map((e) => e.depth))].sort((a, b) => a - b)) {
            const atDepth = depthEntries.filter((e) => e.depth === depth);
            for (const order of [...new Set(atDepth.map((e) => e.order))].sort((a, b) => b - a)) {
                const group = atDepth.filter((e) => e.order === order);
                const msgs = [];
                for (const role of ['system', 'user', 'assistant']) {
                    const content = group.filter((e) => e.role === role).map((e) => e.content).join('\n');
                    if (content) msgs.push({ role, content });
                }
                if (!msgs.length) continue;
                rev.splice(Math.min(depth + ins, rev.length), 0, ...msgs);
                ins += msgs.length;
            }
        }
        const chatBlock = rev.reverse();
        const ordered = [];
        for (const e of live) {
            if (e.id === PRESET_SLOT_ID) ordered.push(...chatBlock);
            else if (e.position === 'relative') ordered.push({ role: e.role, content: e.content });
        }
        if (!p.squash) return ordered;
        const out = [];
        for (const m of ordered) {
            const prev = out[out.length - 1];
            if (prev && prev.role === 'system' && m.role === 'system') prev.content += `\n\n${m.content}`;
            else out.push({ ...m });
        }
        return out;
    }

    /** 读取「TXT转世界书」导出的世界书（酒馆格式或内部格式）作为初始世界书 */
    function importWorldbook(json) {
        if (!json || typeof json !== 'object') return {};
        const entries = json.entries ? (Array.isArray(json.entries) ? json.entries : Object.values(json.entries)) : null;
        if (!entries) return clone(json); // 已经是内部格式
        const out = {};
        for (const e of entries) {
            const comment = String(e.comment || '');
            const m = /^(.+?)\s*-\s*(.+)$/.exec(comment);
            const category = m ? m[1] : '未分类';
            const name = m ? m[2] : comment || (e.key || [])[0] || `条目${e.uid}`;
            out[category] = out[category] || {};
            out[category][name] = { 关键词: uniq(e.key || []), 内容: String(e.content || '') };
        }
        return out;
    }

    // ============================================
    // 多卷小说：一次选多个分卷文件，按卷号排好再合成一本
    // ============================================

    /** 中文数字转阿拉伯数字：三、十二、一百零五，也认逐位写的「一二」 */
    function parseCnNumber(s) {
        s = String(s || '');
        if (s && !/[十百千万]/.test(s) && [...s].every((ch) => ch in CN_DIGIT)) return Number([...s].map((ch) => CN_DIGIT[ch]).join(''));
        return cnToInt(s);
    }

    const volNum = (s) => (/^[\d.]+$/.test(s) ? Number(s) : parseCnNumber(s));
    const VOL_CN = '[零〇一二两三四五六七八九十百千]+';

    /**
     * 从分卷文件名里认卷号：「八男？别闹了！ 01.epub」「29.epub」「第十二卷」「Vol.3」「卷五」「03（上）」。
     * 全角数字按半角算。返回 { base, num, sub, label }：num 认不出是 NaN；sub 是上中下 / 前后篇的先后（0 没有）
     */
    function volumeInfo(fileName) {
        const raw = String(fileName || '');
        const base = raw.replace(/\.(txt|epub|rar|zip|7z)$/i, '');
        let s = base.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/．/g, '.');
        // 手机重复下载会在后面加「(1)」：前面还有别的数字时才去掉，不然它可能就是卷号
        const dup = /\s*[(（]\d{1,2}[)）]\s*$/;
        if (dup.test(s) && /\d/.test(s.replace(dup, ''))) s = s.replace(dup, '');
        let sub = 0;
        const subM = /(?:^|[\s_\-—·(（[【])(上|中|下|前|后|後)(?:卷|册|冊|篇|部|集)?[)）\]】]?\s*$/.exec(s) || /(上|中|下|前|后|後)(?:卷|册|冊|篇|部)/.exec(s);
        if (subM) sub = { 上: 1, 前: 1, 中: 2, 下: 3, 后: 3, 後: 3 }[subM[1]];
        // 「第二季 03」「第一部 第5卷」：季、部后面还跟着卷号时，季/部是大的一级（major），卷号在它后面找；
        // 后面没有别的数字（「第二季.epub」）就还当卷号
        let major = 0;
        let unit = '';
        let body = s;
        const big = new RegExp(`第\\s*(\\d+|${VOL_CN})\\s*([季部])`).exec(s);
        if (big) {
            const rest = s.slice(big.index + big[0].length);
            const n = volNum(big[1]);
            if (Number.isFinite(n) && (/\d/.test(rest) || new RegExp(`第\\s*${VOL_CN}\\s*[卷册冊集本辑輯]|[卷册冊]\\s*${VOL_CN}`).test(rest))) {
                major = n;
                unit = big[2];
                body = rest;
            }
        }
        let num = NaN;
        const pats = [
            new RegExp(`第\\s*(\\d+(?:\\.\\d+)?|${VOL_CN})\\s*[卷册冊部集本季辑輯]`),
            // v、vol 前面不能紧挨着字母：「Lv999的村民 01」里的 v999 不是卷号
            /(?:^|[^a-z])(?:vol(?:ume)?|v)\s*\.?\s*(\d+(?:\.\d+)?)/i,
            new RegExp(`[卷册冊]\\s*(\\d+(?:\\.\\d+)?|${VOL_CN})(?![\\d章节話话回])`),
        ];
        for (const p of pats) {
            const m = p.exec(body);
            if (m) {
                num = volNum(m[1]);
                if (Number.isFinite(num)) break;
            }
        }
        if (!Number.isFinite(num)) {
            // 没写「第X卷」：取最后一个数字（书名里自带的数字在前面，卷号一般在最后）
            const all = body.match(/\d+(?:\.\d+)?/g);
            if (all) num = Number(all[all.length - 1]);
        }
        const subLabel = ['', '上', '中', '下'][sub];
        const label = Number.isFinite(num) ? `${major ? `第 ${major} ${unit} ` : ''}第 ${num} 卷${sub ? `（${subLabel}）` : ''}` : subLabel;
        return { base, num, sub, label, major };
    }

    const volCollator = typeof Intl !== 'undefined' && Intl.Collator ? new Intl.Collator('zh', { numeric: true, sensitivity: 'base' }) : null;
    function naturalCompare(a, b) {
        const na = String(a).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
        const nb = String(b).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
        return volCollator ? volCollator.compare(na, nb) : na < nb ? -1 : na > nb ? 1 : 0;
    }

    /** 分卷排序：认出卷号的按卷号（同号再按上中下），认不出的放最后按文件名自然排序（10 排在 9 后面） */
    function sortVolumes(items, getName = (x) => (x && typeof x === 'object' ? x.name : x)) {
        return items
            .map((it, i) => ({ it, i, name: String(getName(it) || ''), info: volumeInfo(getName(it)) }))
            .sort((a, b) => {
                const ha = Number.isFinite(a.info.num);
                const hb = Number.isFinite(b.info.num);
                if (ha !== hb) return ha ? -1 : 1;
                if (ha && a.info.major !== b.info.major) return a.info.major - b.info.major;
                if (ha && a.info.num !== b.info.num) return a.info.num - b.info.num;
                if (a.info.sub !== b.info.sub) return a.info.sub - b.info.sub;
                return naturalCompare(a.name, b.name) || a.i - b.i;
            })
            .map((x) => x.it);
    }

    /** 卷号检查：重复的卷号、中间缺的卷号（最多列 1000 个） */
    function checkVolumes(names) {
        const infos = names.map((n) => volumeInfo(n));
        const seen = new Map();
        for (const v of infos) {
            if (!Number.isFinite(v.num)) continue;
            const k = `${v.num}|${v.sub}|${v.major}`;
            seen.set(k, (seen.get(k) || 0) + 1);
        }
        const dup = [...seen.entries()].filter(([, c]) => c > 1).map(([k]) => Number(k.split('|')[0]));
        // 缺卷按季 / 部各自查：第一季 1 到 12、第二季 1 到 12 放在一起不算缺
        const missing = new Set();
        for (const major of new Set(infos.map((v) => v.major))) {
            const ints = [...new Set(infos.filter((v) => v.major === major && Number.isInteger(v.num)).map((v) => v.num))].sort((a, b) => a - b);
            if (ints.length < 2) continue;
            for (let n = ints[0] + 1; n < ints[ints.length - 1] && missing.size < 1000; n++) if (!ints.includes(n)) missing.add(n);
        }
        return { duplicates: [...new Set(dup)], missing: [...missing].sort((a, b) => a - b), unknown: infos.filter((v) => !Number.isFinite(v.num)).length };
    }

    /** 几卷合成一本时的书名：去掉卷号后出现最多的那个名字（「29.epub」这种光秃秃的不算） */
    function volumeBookName(names) {
        const count = new Map();
        for (const n of names) {
            const t = volumeInfo(n)
                .base.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
                .replace(new RegExp(`第\\s*(\\d+(?:\\.\\d+)?|${VOL_CN})\\s*[卷册冊部集本季辑輯]`, 'g'), '')
                .replace(/(^|[^a-z])(?:vol(?:ume)?|v)\s*\.?\s*\d+(?:\.\d+)?/gi, '$1')
                .replace(/\s*[(（]\d{1,2}[)）]\s*$/, '')
                .replace(/[(（[【]?(?:上|中|下)(?:卷|册|篇)?[)）\]】]?\s*$/, '')
                .replace(/\d+(?:\.\d+)?\s*$/, '')
                .replace(/[\s_\-—·.,，、:：]+$/, '')
                .trim();
            if (t && !/^\d*$/.test(t)) count.set(t, (count.get(t) || 0) + 1);
        }
        let best = '';
        let bestN = 0;
        for (const [t, c] of count) if (c > bestN) [best, bestN] = [t, c];
        if (best) return best;
        const infos = names.map((n) => volumeInfo(n));
        const nums = infos.map((v) => v.num).filter(Number.isFinite);
        if (nums.length) return nums.length > 1 ? `小说 第${Math.min(...nums)}-${Math.max(...nums)}卷` : `小说 第${nums[0]}卷`;
        const first = (infos[0] && infos[0].base) || '小说';
        return names.length > 1 ? `${first}等${names.length}卷` : first;
    }

    /** 把几卷读出来的正文接成一本：插图编号顺延，〔插图N〕跟着改，不会撞号 */
    function mergeVolumeTexts(parts) {
        let text = '';
        const images = [];
        let off = 0;
        for (const p of parts) {
            let t = String((p && p.text) || '');
            const imgs = (p && p.images) || [];
            if (off) t = t.replace(/〔插图(\d+)〕/g, (_, n) => `〔插图${Number(n) + off}〕`);
            for (const im of imgs) images.push({ ...im, id: Number(im.id) + off });
            off = Math.max(off, ...images.map((im) => Number(im.id) || 0));
            t = t.replace(/^\s+|\s+$/g, '');
            if (!t) continue;
            text = text ? `${text}\n\n${t}` : t;
        }
        return { text, images };
    }

    root.NovelImporterCore = {
        VERSION,
        parseCnNumber,
        volumeInfo,
        sortVolumes,
        checkVolumes,
        volumeBookName,
        mergeVolumeTexts,
        DEFAULT_SETTINGS,
        DEFAULT_CHAPTER_REGEX,
        LEGACY_CHAPTER_REGEXES: [LEGACY_CHAPTER_REGEX_1],
        DEFAULT_AD_PATTERNS,
        adPatternsFor,
        DEFAULT_INLINE_AD_PATTERNS,
        DEFAULT_REWRITE_PROMPT,
        dropOldSpeakerRule,
        expansionText,
        DEFAULT_DIVERGENCE_RULES,
        DEFAULT_DIVERGENCE_DIRECTION,
        DEFAULT_WORLDBOOK_CATEGORIES,
        normalizeCategory,
        normalizeCategories,
        DEFAULT_TABLE_ROLES,
        OUTPUT_FORMAT,
        cnToInt,
        parseChapterTitle,
        detectChapterUnit,
        formatHeading,
        formatBodyHeadings,
        splitBodyBlocks,
        parseTagBlocks,
        fixSeparators,
        parseWordReplace,
        REPLACE_SCOPES,
        applyWordReplace,
        marksToHtml,
        detectForeign,
        IMAGE_MARKER_RE,
        ensureImageMarkers,
        condenseMessageTemplate,
        normalizeGlossary,
        mergeGlossary,
        factList,
        mergeFacts,
        parseGlossaryLines,
        selectGlossary,
        buildOutputRules,
        tailText,
        splitTagList,
        parseCustomTags,
        parseEditResponse,
        describeEditOps,
        mergeTableOps,
        layerDelayMs,
        applyEditOps,
        outputRuleItems,
        stripEchoedSource,
        protagonistOf,
        TOXIC_JUDGE_NOTES,
        aliasTargetOf,
        aiAliasesOf,
        isAmbiguousAlias,
        cleanCell,
        estimateTokens,
        normalizeText,
        cleanText,
        splitParagraphs,
        splitLayers,
        buildLayerPrompt,
        buildUserPlanSection,
        isChapterTitle,
        safeRegex,
        applyMessageChain,
        PRESET_SLOT_ID,
        presetDefaults,
        normalizePreset,
        presetFromMessageChain,
        parseSTPreset,
        assemblePresetMessages,
        extractTag,
        parseLooseJson,
        replaceTag,
        stripMarks,
        findWordReplaceHits,
        isPartialWbUpdate,
        promptBreakdown,
        parsePatchLines,
        parseFixLines,
        findPlaceholderLines,
        stripParaLabels,
        dropThinking,
        findDoubtsIn,
        FIX_TYPES,
        parseLayerResponse,
        applyPatches,
        mergeAliases,
        isGenericTitle,
        applyAliases,
        buildUserNameSection,
        selectRelevantEntries,
        mergeWorldbook,
        findEntryByKey,
        worldbookToST,
        stripTagBlocks,
        splitKeys,
        DEFAULT_CONSOLIDATE_PROMPT,
        importWorldbook,
        parseTableTemplate,
        createTableState,
        planTableActions,
        multiRowIdCol,
        simulateTableActions,
        renderTableEdit,
        buildFloorText,
        buildChatArray,
        splitResumeChat,
        buildResumeChat,
        worldbookPrints,
        mergeResumeWorldbook,
        chatToJsonl,
        bbiHash,
        carryBbiImages,
        parseChatJsonl,
        buildCharacterCard,
        parseTavernPreset,
        createEngine,
    };
})(typeof window !== 'undefined' ? window : globalThis);
