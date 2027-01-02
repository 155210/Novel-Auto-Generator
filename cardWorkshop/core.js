// ============================================================
// cardWorkshop/core.js - 写卡工坊：纯逻辑层
//
// 不碰 DOM、不碰酒馆，只做：角色卡拆成条目、逆向成写卡助手格式、拼提示词、
// 解析 AI 的改动、对比、体检、改名、版本、角色卡 PNG 读写。
// 浏览器里挂到 window.CardWorkshopCore，测试里直接 eval 后取 globalThis.CardWorkshopCore。
//
// 设计要点：
// - 所有条目统一存成酒馆世界书的格式（raw），改的时候只动内容和关键字，其余属性原样跟着走
// - 每次请求都是独立的：只带这次选中的条目，不带聊天记录、旧版本和上次的对话
// - 改条目时每行标行号，AI 只回要改的行，程序换进去
// ============================================================

(function (root) {
    'use strict';

    const VERSION = '1.2.0';

    // ============================================
    // 常量
    // ============================================

    const TYPES = {
        worldview: '世界观',
        main: '主角',
        side: '配角',
        rule: '规则',
        greeting: '开场白',
        field: '角色字段',
        status: '状态栏',
        other: '其他',
    };
    const TYPE_ORDER = ['worldview', 'main', 'side', 'rule', 'other', 'status', 'field', 'greeting'];

    /** 写卡助手认的标签；规则两种都认，写回时用原来那种 */
    const TAG_OF = {
        worldview: 'world_view',
        main: 'character_design_complex',
        side: 'character_design_simple',
        rule: 'rule_setting_simple',
    };
    const TYPE_OF_TAG = {
        world_view: 'worldview',
        character_design_complex: 'main',
        character_design_simple: 'side',
        rule_setting_simple: 'rule',
        rule_setting_complex: 'rule',
    };
    const TAG_RE = /<(world_view|character_design_complex|character_design_simple|rule_setting_simple|rule_setting_complex)>([\s\S]*?)<\/\1>/i;

    /** 状态栏、格式增强这类工具条目：默认锁住，不让 AI 改 */
    const TOOL_ENTRY_RE = /(状态栏|格式增强|抗绝望|视角和文风|元数据模板|标签数据源)/;

    const FIELDS = [
        ['description', '角色描述'],
        ['personality', '性格'],
        ['scenario', '场景'],
        ['mes_example', '对话示例'],
        ['system_prompt', '主提示词'],
        ['post_history_instructions', '历史后提示词'],
        ['creator_notes', '作者备注'],
    ];
    /** 不会进聊天上下文的字段 */
    const NOT_SENT_FIELDS = ['creator_notes'];

    const POSITIONS = [
        [0, '角色定义之前'],
        [1, '角色定义之后'],
        [2, '作者注释之前'],
        [3, '作者注释之后'],
        [4, '按深度插入'],
        [5, '示例消息之前'],
        [6, '示例消息之后'],
    ];

    const MAX_VERSIONS = 30;

    // ============================================
    // 小工具
    // ============================================

    const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
    const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const str = (v) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
    const nl = (s) => str(s).replace(/\r\n?/g, '\n');
    let idSeq = 0;
    const newId = (p = 'i') => `${p}${Date.now().toString(36)}${(idSeq++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

    function estimateTokens(text) {
        if (!text) return 0;
        const s = String(text);
        const cjk = (s.match(/[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/g) || []).length;
        return Math.ceil(cjk * 1.1 + (s.length - cjk) / 4);
    }

    function uniq(arr) {
        return [...new Set((arr || []).map((x) => str(x).trim()).filter(Boolean))];
    }

    /** 关键字输入框：中英文逗号、换行都当分隔；/正则/ 里的逗号不拆 */
    function splitKeys(text) {
        const out = [];
        let rest = str(text);
        rest = rest.replace(/(^|[,，\n])\s*(\/(?:\\.|[^/\n])+\/[a-z]*)\s*(?=[,，\n]|$)/g, (m, a, re) => {
            out.push(re);
            return a;
        });
        return uniq([...out, ...rest.split(/[,，\n]/)]);
    }

    // ============================================
    // 世界书条目格式互转
    // ============================================

    const WI_EXT = [
        // [世界书字段, 卡内 extensions 字段, 默认值]
        ['excludeRecursion', 'exclude_recursion', false],
        ['preventRecursion', 'prevent_recursion', false],
        ['delayUntilRecursion', 'delay_until_recursion', false],
        ['probability', 'probability', 100],
        ['useProbability', 'useProbability', true],
        ['depth', 'depth', 4],
        ['selectiveLogic', 'selectiveLogic', 0],
        ['outletName', 'outlet_name', ''],
        ['group', 'group', ''],
        ['groupOverride', 'group_override', false],
        ['groupWeight', 'group_weight', 100],
        ['scanDepth', 'scan_depth', null],
        ['caseSensitive', 'case_sensitive', null],
        ['matchWholeWords', 'match_whole_words', null],
        ['useGroupScoring', 'use_group_scoring', null],
        ['automationId', 'automation_id', ''],
        ['role', 'role', 0],
        ['vectorized', 'vectorized', false],
        ['sticky', 'sticky', null],
        ['cooldown', 'cooldown', null],
        ['delay', 'delay', null],
        ['matchPersonaDescription', 'match_persona_description', false],
        ['matchCharacterDescription', 'match_character_description', false],
        ['matchCharacterPersonality', 'match_character_personality', false],
        ['matchCharacterDepthPrompt', 'match_character_depth_prompt', false],
        ['matchScenario', 'match_scenario', false],
        ['matchCreatorNotes', 'match_creator_notes', false],
        ['triggers', 'triggers', []],
        ['ignoreBudget', 'ignore_budget', false],
    ];

    const arr = (v) => (Array.isArray(v) ? v.map(str) : typeof v === 'string' && v.trim() ? splitKeys(v) : []);

    /** 卡内世界书条目（character_book）→ 世界书文件条目 */
    function bookEntryToWI(e, index = 0) {
        const ext = (e && e.extensions) || {};
        const out = {
            uid: e.id ?? index,
            key: arr(e.keys ?? e.key),
            keysecondary: arr(e.secondary_keys ?? e.keysecondary),
            comment: Array.isArray(e.comment) ? e.comment.filter(Boolean).join(',') : str(e.comment || e.name),
            content: nl(e.content),
            constant: !!e.constant,
            selective: e.selective !== undefined ? !!e.selective : true,
            order: e.insertion_order ?? e.order ?? 100,
            position: ext.position ?? (e.position === 'before_char' ? 0 : typeof e.position === 'number' ? e.position : 1),
            disable: e.enabled === undefined ? !!e.disable : !e.enabled,
            addMemo: !!(e.comment || e.name),
            displayIndex: ext.display_index ?? index,
            extensions: clone(ext),
        };
        for (const [k, x, d] of WI_EXT) out[k] = clone(ext[x] !== undefined ? ext[x] : d);
        return out;
    }

    /** 世界书文件条目 → 卡内世界书条目，和酒馆导出时的写法一致 */
    function wiToBookEntry(w) {
        const ext = { ...clone(w.extensions || {}), position: w.position ?? 0, display_index: w.displayIndex };
        for (const [k, x, d] of WI_EXT) ext[x] = clone(w[k] !== undefined ? w[k] : d);
        return {
            id: w.uid,
            keys: arr(w.key),
            secondary_keys: arr(w.keysecondary),
            comment: str(w.comment),
            content: str(w.content),
            constant: !!w.constant,
            selective: w.selective !== undefined ? !!w.selective : true,
            insertion_order: w.order ?? 100,
            enabled: !w.disable,
            position: Number(w.position) === 0 ? 'before_char' : 'after_char',
            use_regex: true,
            extensions: ext,
        };
    }

    function entryList(x) {
        const e = x && x.entries;
        if (Array.isArray(e)) return e.filter((y) => y && typeof y === 'object');
        if (e && typeof e === 'object') return Object.values(e).filter((y) => y && typeof y === 'object');
        return [];
    }

    /** 世界书文件（entries 是对象，key 是数组）还是卡内世界书 */
    const isWIEntry = (e) => e && (Array.isArray(e.key) || 'disable' in e || 'keysecondary' in e) && !Array.isArray(e.keys);

    function normalizeEntries(book) {
        return entryList(book).map((e, i) => (isWIEntry(e) ? { ...bookEntryToWI({ enabled: !e.disable, ...e }, i), ...clone(e), content: nl(e.content), uid: e.uid ?? i } : bookEntryToWI(e, i)));
    }

    // ============================================
    // 条目识别
    // ============================================

    function tagOfContent(content) {
        const m = TAG_RE.exec(str(content));
        return m ? m[1].toLowerCase() : '';
    }

    /** 去掉 [start][end]、代码块围栏和标签壳，只留正文 */
    function stripWrapper(content) {
        const s = nl(content)
            .replace(/\[start\]|\[end\]/gi, '')
            .replace(/^\s*```[\w]*\s*\n/, '')
            .replace(/\n\s*```\s*$/, '')
            .trim();
        const m = TAG_RE.exec(s);
        return m ? m[2].replace(/^\n+|\s+$/g, '') : s;
    }

    function classifyEntry(w) {
        const tag = tagOfContent(w.content);
        if (tag) return TYPE_OF_TAG[tag];
        const label = str(w.comment);
        if (TOOL_ENTRY_RE.test(label)) return 'status';
        const c = str(w.content);
        if (/(^|\n)\s*(rule_name|规则名称)\s*[:：]/.test(c) || /规则|机制|系统/.test(label)) return 'rule';
        if (/(^|\n)\s*(世界名称|基础信息)\s*[:：]/.test(c) || /世界观|世界设定|背景设定|地理|历史/.test(label)) return 'worldview';
        if (/主角/.test(label)) return 'main';
        const person = /(^|\n)\s*[-*]?\s*(性别|年龄|gender|age|外貌|appearance|性格|personality|身份|identities)\s*[:：]/i.test(c);
        if (/配角|人物|角色|NPC/i.test(label) || person) return w.constant ? 'main' : 'side';
        return 'other';
    }

    const NAME_KEYS = {
        worldview: ['世界名称', 'name', '名称', '世界观名称'],
        main: ['name', '名称', '姓名', '角色名称'],
        side: ['name', '名称', '姓名', '角色名称'],
        rule: ['rule_name', '规则名称', 'name', '名称'],
    };
    const unquote = (v) => str(v).trim().replace(/^["'“]|["'”]$/g, '').trim();

    /** 正文里写的名字；世界观的名字允许缩进在「基础信息」下面 */
    function nameInContent(content, type) {
        const body = stripWrapper(content);
        for (const k of NAME_KEYS[type] || []) {
            const m = new RegExp(`^${type === 'worldview' ? '\\s*' : ''}${escapeRegExp(k)}\\s*[:：]\\s*(.+)$`, 'm').exec(body);
            if (m && unquote(m[1])) return unquote(m[1]);
        }
        return '';
    }

    function cleanLabel(s) {
        const t = str(s).trim();
        return t.replace(/[[【][^\]】]*[\]】]\s*$/g, '').trim() || t;
    }

    function makeEntryItem(w, type) {
        const t = type || classifyEntry(w);
        return {
            id: newId('e'),
            kind: 'entry',
            type: t,
            name: str(w.comment).trim() || nameInContent(w.content, t) || arr(w.key)[0] || '未命名条目',
            content: nl(w.content),
            keys: arr(w.key),
            constant: !!w.constant,
            enabled: !w.disable,
            locked: t === 'status',
            raw: clone(w),
        };
    }

    const makeGreetingItem = (text, name) => ({ id: newId('g'), kind: 'greeting', type: 'greeting', name, content: nl(text), keys: [], locked: false });
    const makeFieldItem = (field, text) => ({ id: newId('f'), kind: 'field', type: 'field', field, name: (FIELDS.find((f) => f[0] === field) || [field, field])[1], content: nl(text), keys: [], locked: false });

    /** 新建条目：各类型默认的灯和位置，和写卡助手导出时的习惯一致（配角绿灯，其余蓝灯） */
    function newEntry(type, name, content, keys) {
        const green = type === 'side' || type === 'other';
        const preset = { worldview: { order: 10 }, main: { order: 20 }, side: { order: 50 }, rule: { position: 4, depth: 1, order: 90 }, other: { order: 60 }, status: { position: 4, depth: 0, order: 99 } }[type] || {};
        const w = bookEntryToWI({ id: null, keys: keys || [], comment: name, content, constant: !green, enabled: true, insertion_order: preset.order ?? 100, extensions: { position: preset.position ?? 0, depth: preset.depth ?? 4, exclude_recursion: true, prevent_recursion: true } });
        w.uid = null;
        return makeEntryItem(w, type);
    }

    // ============================================
    // 角色卡 → 工程
    // ============================================

    /** v1 的平铺卡也整理成 v2/v3 的样子，data 里没有的字段不动外层 */
    function normalizeCard(json) {
        const c = clone(json) || {};
        if (!c.data || typeof c.data !== 'object') {
            const d = {};
            for (const k of ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator_notes', 'system_prompt', 'post_history_instructions', 'alternate_greetings', 'tags', 'creator', 'character_version', 'character_book', 'extensions']) if (c[k] !== undefined) d[k] = c[k];
            c.data = d;
        }
        const d = c.data;
        d.name = str(d.name || c.name || c.char_name);
        d.extensions = d.extensions && typeof d.extensions === 'object' ? d.extensions : {};
        d.alternate_greetings = Array.isArray(d.alternate_greetings) ? d.alternate_greetings.map(str) : [];
        // V2 规范里这些字段必须有，缺了酒馆会拒绝写回
        for (const k of ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator_notes', 'system_prompt', 'post_history_instructions', 'creator', 'character_version']) d[k] = str(d[k]);
        if (!Array.isArray(d.tags)) d.tags = [];
        if (!c.spec) {
            c.spec = 'chara_card_v2';
            c.spec_version = '2.0';
        }
        return c;
    }

    /** 判断导入的 JSON 是什么：角色卡 / 世界书 / 酒馆预设 / 都不是 */
    function detectJson(json) {
        if (!json || typeof json !== 'object') return '';
        if (json.project && json.type === 'card-workshop') return 'project';
        if (Array.isArray(json.prompts) || (json.data && Array.isArray(json.data.prompts))) return 'preset';
        if (json.spec || (json.data && (json.data.first_mes !== undefined || json.data.character_book || json.data.description !== undefined)) || json.first_mes !== undefined || json.char_name) return 'card';
        if (json.entries) return 'worldbook';
        return '';
    }

    /**
     * 角色卡拆成条目。worldEntries：绑定的世界书文件里的条目（有就以它为准，没有用卡里内嵌的）
     */
    function itemsFromCard(card, worldEntries) {
        const d = card.data || {};
        const items = [];
        const list = worldEntries ? normalizeEntries({ entries: worldEntries }) : normalizeEntries(d.character_book);
        for (const w of list) items.push(makeEntryItem(w));
        for (const [f] of FIELDS) if (str(d[f]).trim()) items.push(makeFieldItem(f, d[f]));
        const greets = [d.first_mes, ...(d.alternate_greetings || [])];
        let n = 0;
        for (const g of greets) {
            if (!str(g).trim()) continue;
            n++;
            const m = /<name>\s*([\s\S]*?)\s*<\/name>/i.exec(str(g));
            items.push(makeGreetingItem(g, m && m[1].length <= 40 ? m[1].trim() : `开场白 ${n}`));
        }
        return sortItems(items);
    }

    function sortItems(items) {
        const rank = new Map(items.map((x, i) => [x.id, i]));
        return [...items].sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || rank.get(a.id) - rank.get(b.id));
    }

    function createProject({ name, card, items, source }) {
        const c = normalizeCard(card || { name });
        const p = {
            id: newId('p'),
            name: name || c.data.name || '未命名',
            card: c,
            source: source || { type: 'blank' },
            items: items || itemsFromCard(c),
            modes: {},
            versions: [],
            pending: null,
            issues: null,
            tryChat: null,
            updated: Date.now(),
        };
        pushVersion(p, '导入时的样子');
        return p;
    }

    // ============================================
    // 工程 → 角色卡
    // ============================================

    /** 世界书文件的 entries；uid 重复或没有的重新编 */
    function buildWorldEntries(items) {
        const out = {};
        const used = new Set();
        const list = items.filter((x) => x.kind === 'entry');
        for (const it of list) {
            const u = it.raw && it.raw.uid;
            const ok = u !== null && u !== undefined && u !== '' && !used.has(String(u));
            if (ok) used.add(String(u));
        }
        let next = 0;
        const done = new Set();
        for (const it of list) {
            const w = clone(it.raw) || {};
            let u = w.uid;
            if (u === null || u === undefined || u === '' || done.has(String(u))) {
                while (used.has(String(next))) next++;
                u = next;
                used.add(String(u));
            }
            done.add(String(u));
            w.uid = u;
            w.key = [...it.keys];
            // 条目名没改过就不动原来的备注
            if (it.name !== str(w.comment).trim()) w.comment = it.name;
            w.content = it.content;
            w.constant = !!it.constant;
            w.disable = it.enabled === false;
            w.addMemo = true;
            if (w.displayIndex === undefined) w.displayIndex = done.size - 1;
            out[u] = w;
        }
        return out;
    }

    function buildBook(items, name) {
        return { name: name || '', extensions: {}, entries: Object.values(buildWorldEntries(items)).map(wiToBookEntry) };
    }

    function cardFields(items) {
        const out = {};
        for (const [f] of FIELDS) {
            const it = items.find((x) => x.kind === 'field' && x.field === f);
            out[f] = it ? it.content : '';
        }
        const greets = items.filter((x) => x.kind === 'greeting').map((x) => x.content);
        out.first_mes = greets[0] || '';
        out.alternate_greetings = greets.slice(1);
        return out;
    }

    /** 整张卡（导出 JSON / PNG 用）；没动过的字段、扩展数据照原样 */
    function buildCard(project, { name, worldName } = {}) {
        const c = clone(project.card);
        const d = c.data;
        const fields = cardFields(project.items);
        Object.assign(d, fields);
        if (name) d.name = name;
        const wn = worldName !== undefined ? worldName : str(d.extensions.world);
        const book = buildBook(project.items, wn || d.name);
        if (book.entries.length) {
            const old = d.character_book && typeof d.character_book === 'object' ? d.character_book : {};
            d.character_book = { ...old, ...book };
        } else delete d.character_book;
        if (worldName !== undefined) d.extensions.world = worldName;
        // 外层的 v1 兼容字段跟着 data 走，免得两处不一样
        for (const k of ['description', 'personality', 'scenario', 'first_mes', 'mes_example']) c[k] = d[k];
        c.name = d.name;
        if (c.creatorcomment !== undefined) c.creatorcomment = d.creator_notes;
        return c;
    }

    // ============================================
    // 写卡助手格式（[start] … [end]）互转
    // ============================================

    /** 正文顶格补一行名字，写卡助手靠它认条目 */
    function injectName(body, type, name) {
        const key = { worldview: 'name', main: 'name', side: 'name', rule: 'rule_name' }[type];
        const nm = str(name).trim();
        if (!key || !nm || /^\s*-\s/.test(body)) return body;
        const q = /[:#"'\n{}[\]&*!|>%@`]/.test(nm) ? `"${nm.replace(/"/g, '\\"')}"` : nm;
        return `${key}: ${q}\n${body}`;
    }

    /** 配角的关键字写回 nicknames：写卡助手导出时从这里生成绿灯关键字 */
    function injectNicknames(body, keys) {
        const out = [];
        let base = -1;
        for (const line of body.split('\n')) {
            const ind = line.length - line.trimStart().length;
            if (base >= 0) {
                if (!line.trim() || ind > base || (ind === base && /^\s*-\s/.test(line))) continue;
                base = -1;
            }
            if (/^\s*nicknames\s*[:：]/i.test(line)) {
                base = ind;
                continue;
            }
            out.push(line);
        }
        const list = uniq(keys).map((k) => `"${k.replace(/"/g, '\\"')}"`);
        const rest = out.join('\n').replace(/^\n+/, '');
        return list.length ? `nicknames: [${list.join(', ')}]\n${rest}` : rest;
    }

    function toHelperBlock(it, order = 1) {
        if (it.type === 'greeting') {
            if (/\[start\]/i.test(it.content)) return it.content;
            const sb = /<Status_block>[\s\S]*?<\/Status_block>/i.exec(it.content);
            let main = (sb ? it.content.replace(sb[0], '') : it.content).trim();
            if (!/<maintext>/i.test(main)) main = `<maintext>\n${main}\n</maintext>`;
            return ['[start]', `<index>${order}</index>`, /<name>/i.test(main) ? '' : `<name>${it.name}</name>`, `<Status_type>${sb ? '纯文字状态栏' : '不需要状态栏'}</Status_type>`, main, sb ? sb[0].trim() : '', '[end]'].filter(Boolean).join('\n');
        }
        const tag = tagOfContent(it.content) || TAG_OF[it.type];
        if (!tag) return '';
        let body = stripWrapper(it.content);
        if (!nameInContent(it.content, it.type)) body = injectName(body, it.type, cleanLabel(it.name));
        if (it.type === 'side' && it.keys.length) body = injectNicknames(body, it.keys);
        return `[start]\n<${tag}>\n${body}\n</${tag}>\n[end]`;
    }

    /** 返回 [{ id, type, title, text }]，顺序和写卡助手的创作顺序一致 */
    function toHelperBlocks(items) {
        const out = [];
        let n = 0;
        for (const t of ['worldview', 'main', 'side', 'rule', 'greeting'])
            for (const it of items.filter((x) => x.type === t)) {
                const text = toHelperBlock(it, t === 'greeting' ? ++n : 1);
                if (text) out.push({ id: it.id, type: t, title: `${TYPES[t]}：${cleanLabel(it.name)}`, text });
            }
        return out;
    }

    const readList = (body, key) => {
        const m = new RegExp(`^\\s*${key}\\s*[:：]\\s*(.*)$`, 'im').exec(body);
        if (!m) return [];
        if (m[1].trim()) return uniq(m[1].replace(/#.*$/, '').replace(/^\s*\[|\]\s*$/g, '').split(/[,，、]/).map(unquote));
        const out = [];
        for (const line of body.slice(m.index + m[0].length + 1).split('\n')) {
            const x = /^\s*-\s*(.+)$/.exec(line);
            if (!x) break;
            out.push(unquote(x[1]));
        }
        return uniq(out);
    };

    /** 一段写卡助手格式的文字（聊天楼层、AI 回复）里的所有条目 */
    function parseHelperBlocks(text) {
        const out = [];
        const s = nl(text);
        const re = new RegExp(TAG_RE.source, 'gi');
        let m;
        while ((m = re.exec(s))) {
            const tag = m[1].toLowerCase();
            const type = TYPE_OF_TAG[tag];
            const body = m[2].replace(/^\n+|\s+$/g, '');
            if (!body.trim()) continue;
            const content = `<${tag}>\n${body}\n</${tag}>`;
            const name = nameInContent(content, type) || `未命名${TYPES[type]}`;
            const ver = /^\s*version\s*[:：]\s*["']?(\d+)/m.exec(body);
            const nick = readList(body, 'nicknames');
            out.push({ type, name, content, keys: type === 'side' ? uniq([name, ...nick]) : nick, version: ver ? Number(ver[1]) : 0, at: m.index });
        }
        // 开场白：<maintext>，名字和状态栏在同一个 [start]…[end] 里
        const gre = /<maintext>([\s\S]*?)<\/maintext>/gi;
        while ((m = gre.exec(s))) {
            const a = Math.max(s.lastIndexOf('[start]', m.index), s.lastIndexOf('[end]', m.index), 0);
            const e = s.indexOf('[end]', m.index);
            const block = s.slice(a, e < 0 ? s.length : e);
            const name = /<name>\s*([\s\S]*?)\s*<\/name>/i.exec(block);
            const sb = /<Status_block>[\s\S]*?<\/Status_block>/i.exec(block.slice(block.indexOf(m[0])));
            const ver = /<version>\s*(\d+)/i.exec(block);
            out.push({ type: 'greeting', name: name ? name[1].trim() : '开场白', content: m[0] + (sb ? `\n${sb[0]}` : ''), keys: [], version: ver ? Number(ver[1]) : 0, at: m.index });
        }
        return out.sort((x, y) => x.at - y.at);
    }

    /** 聊天里同名条目改过好几版：只留版本号最大的，版本号一样留最后出现的 */
    function latestBlocks(blocks) {
        const map = new Map();
        for (const b of blocks) {
            const k = `${b.type}\u0000${b.name}`;
            const old = map.get(k);
            if (!old || b.version >= old.version) map.set(k, b);
        }
        return [...map.values()];
    }

    function itemFromBlock(b) {
        return b.type === 'greeting' ? makeGreetingItem(b.content, b.name) : newEntry(b.type, b.name, b.content, b.keys);
    }

    // ============================================
    // 条目分段、摘要
    // ============================================

    /** 正文按顶格字段（YAML）或空行分段，返回 [{ key, from, to, text }]，行号从 1 开始 */
    function segments(content) {
        const lines = nl(content).split('\n');
        const isTag = (l) => /^\s*<\/?[\w-]+>\s*$/.test(l) || /^\s*\[(start|end)\]\s*$/i.test(l) || /^\s*```/.test(l);
        const top = (l) => /^([^\s#\-<>[\]{}"'][^:：]{0,24})[:：](\s|$|\S)/.exec(l);
        const body = lines.map((l, i) => ({ l, n: i + 1 })).filter((x) => !isTag(x.l));
        const yaml = body.filter((x) => top(x.l)).length >= 2;
        const out = [];
        let cur = null;
        for (const { l, n } of body) {
            const t = yaml ? top(l) : null;
            if (t || (!yaml && l.trim() && (!cur || cur.gap)) || (yaml && !cur && l.trim())) {
                cur = { key: t ? t[1].trim() : l.trim().slice(0, 16), from: n, to: n, gap: false };
                out.push(cur);
            } else if (cur) {
                if (l.trim()) {
                    cur.to = n;
                    cur.gap = false;
                } else cur.gap = true;
            }
        }
        return out.map((x) => ({ key: x.key, from: x.from, to: x.to, text: lines.slice(x.from - 1, x.to).join('\n') }));
    }

    /** 一句话摘要：本地截取，不花 token */
    function summaryOf(it, max = 46) {
        const body = stripWrapper(it.content)
            .replace(/<[^>]+>/g, ' ')
            .split('\n')
            .map((l) => l.replace(/^\s*[-#*]+\s*/, '').replace(/^(version|name|nicknames|rule_name)\s*[:：].*$/i, '').trim())
            .filter(Boolean)
            .join('；')
            .replace(/["'\s]+/g, ' ');
        return body.length > max ? `${body.slice(0, max)}…` : body;
    }

    // ============================================
    // 每次请求发什么
    // ============================================

    /** modes：{ 条目id: 'edit' | 'ref' | 'off' }，没写的算不发；锁住的最多只能参考 */
    function modeOf(modes, it) {
        const m = (modes || {})[it.id] || 'off';
        return m === 'edit' && it.locked ? 'ref' : m;
    }

    function selection(items, modes) {
        const edit = [];
        const ref = [];
        const off = [];
        for (const it of items) ({ edit, ref, off })[modeOf(modes, it)].push(it);
        return { edit, ref, off };
    }

    const attrs = (it) => `类型="${TYPES[it.type]}" 名称="${it.name.replace(/"/g, '”')}"${it.kind === 'entry' ? ` 触发="${it.constant ? '常驻' : `关键字：${it.keys.join('、') || '无'}`}"` : ''}`;

    /** 每行标行号，AI 按行号说要改哪里 */
    const numbered = (text) => nl(text).split('\n').map((l, i) => `${i + 1}| ${l}`).join('\n');

    /** 带了附图时，在作者的要求后面说明图片怎么用 */
    function withImages(text, count) {
        if (!count) return text;
        return `${str(text).trim() || '根据附图来写。'}\n\n随消息附了 ${count} 张图片，按上面的要求参考。写外貌、发型、衣着、配饰、体态和气质时以图片为准，写具体看得到的细节；图上看不出的（身世、性格、经历）按要求和已有设定来补，不要写「图中」「图片里」这类话。`;
    }

    function refSection(ref, refSummary) {
        if (!ref.length) return '';
        return `## 参考设定（只能看，不要改）\n${ref.map((it) => (refSummary ? `- ${TYPES[it.type]}「${it.name}」：${summaryOf(it, 160)}` : `<参考 ${attrs(it)}>\n${it.content}\n</参考>`)).join('\n')}`;
    }

    function dirSection(off) {
        const list = off.filter((x) => x.type !== 'status');
        if (!list.length) return '';
        return `## 卡里的其他条目（只列名称和摘要，不要改）\n${list.map((it) => `- ${TYPES[it.type]}「${it.name}」：${summaryOf(it)}`).join('\n')}`;
    }

    /** 只改一段时，别的行锁住 */
    function editSection(edit, ranges) {
        return edit
            .map((it, i) => {
                const r = ranges && ranges[it.id];
                return `<条目 id="${i + 1}" ${attrs(it)}${r ? ` 只能改="${r.map((x) => `${x[0]}-${x[1]}`).join(',')} 行"` : ''}>\n${numbered(it.content)}\n</条目>`;
            })
            .join('\n\n');
    }

    const EDIT_FORMAT = `## 输出格式
每个要改的条目输出一个 <edit> 块，id 用上面条目的 id。正文每行开头的「行号| 」只是标记，新内容里不要写行号。只写要改的行，没改的行不要重复输出：
<edit id="1">
<replace lines="3-5">
换成的新内容
</replace>
<insert after="8">
插到第 8 行后面的内容
</insert>
<delete lines="10-11"></delete>
<keys>新的关键字，用逗号分隔（关键字要变时才写）</keys>
<name>新的条目名（名字要变时才写）</name>
</edit>
整条都要重写时，改用：
<edit id="1">
<full>
完整的新内容
</full>
</edit>
不需要改的条目写 <keep id="2">一句理由</keep>。
如果改了人名、地名、物品名或称呼，最后列出来，一行一个：
<renamed>
旧说法 => 新说法
</renamed>
保持原有的字段结构、缩进和标签。除了这些标签，不要输出别的内容。`;

    function unifySection(unify) {
        return unify && unify.length ? `## 全卡统一的说法\n${unify.map((x) => `- ${x.old} → ${x.neu}`).join('\n')}` : '';
    }

    const join = (...parts) => parts.filter((x) => x && String(x).trim()).join('\n\n');

    /** 改条目的提示词。plan：统一改时每条的做法；unify：统一的说法 */
    function buildEditPrompt({ edit, ref = [], off = [], instr, ranges, plan, unify, refSummary, dir = true }) {
        const how = plan ? edit.map((it, i) => (plan[it.id] ? `- 条目 ${i + 1}「${it.name}」：${plan[it.id]}` : '')).filter(Boolean).join('\n') : '';
        return join(
            '# 任务：修改角色卡条目',
            refSection(ref, refSummary),
            dir ? dirSection(off) : '',
            `## 要修改的条目\n${editSection(edit, ranges)}`,
            `## 修改要求\n${instr}`,
            unifySection(unify),
            how ? `## 这几条的改法（已经确认）\n${how}` : '',
            EDIT_FORMAT,
        );
    }

    /** 统一改的第一步：读完全部条目，先列计划 */
    function buildPlanPrompt({ edit, ref = [], off = [], instr, refSummary, dir = true }) {
        return join(
            '# 任务：先列出全卡的改动计划，这一步不写正文',
            refSection(ref, refSummary),
            dir ? dirSection(off) : '',
            `## 可以修改的条目\n${edit.map((it, i) => `<条目 id="${i + 1}" ${attrs(it)}>\n${it.content}\n</条目>`).join('\n\n')}`,
            `## 修改要求\n${instr}`,
            `## 输出格式
读完所有条目，判断每一条要不要改、怎么改，并定好全卡统一的说法（人名、地名、物品、称呼、年代等），保证各条之间不矛盾。只输出一个 JSON，不要写别的：
{
  "统一": [{"旧": "旧说法", "新": "新说法"}],
  "条目": [{"id": 1, "改": true, "做法": "一两句话说清改什么"}, {"id": 2, "改": false, "做法": "不用改的理由"}]
}`,
        );
    }

    function buildCreatePrompt({ types, template, idea, tags = [], ref = [], off = [], refSummary, dir = true, count }) {
        return join(
            `# 任务：新写角色卡条目（${types.map((t) => TYPES[t]).join('、')}）`,
            refSection(ref, refSummary),
            dir ? dirSection(off) : '',
            tags.length ? `## 选中的标签\n${tags.map((t) => `- ${t.name}${t.description ? `：${t.description}` : ''}`).join('\n')}` : '',
            `## 要求\n${idea || '没有额外要求，按标签和已有设定自由发挥。'}${count > 1 ? `\n写 ${count} 个。` : ''}`,
            `## 输出格式\n每个条目单独用 [start] 和 [end] 包起来，照下面的模板填写。没提到的内容合理补全，给确定的内容，不要写「可能」「待定」。\n\n${template}`,
        );
    }

    const TIDY_FORMAT = (templates) => `## 输出格式
每个条目单独用 [start] 和 [end] 包起来，照下面对应的模板填写。原文有的信息全部保留，不删减、不改意思；模板里放不下的内容加一个合适的字段写进去；原文没有的字段直接省略，不要编。
放不进任何一类的内容，用 <other name="条目名" keys="关键字1,关键字2"> … </other> 原样保留。

${templates}`;

    /** 别人的卡：把散文式的设定整理成模板格式 */
    function buildTidyPrompt({ source, templates, others = [] }) {
        return join(
            '# 任务：把角色卡里的设定整理成规定的格式',
            others.length ? `## 已经有的条目（不要重复整理）\n${others.map((x) => `- ${TYPES[x.type]}「${x.name}」`).join('\n')}` : '',
            `## 原文（来自「${source.name}」${source.keys.length ? `，关键字：${source.keys.join('、')}` : ''}）\n${source.content}`,
            '先看原文讲的是什么：世界背景归世界观，人物各写一条（主要人物用主角模板，次要人物用配角模板），运行机制归规则。一段原文里有几个人物就拆成几条。',
            TIDY_FORMAT(templates),
        );
    }

    function buildExtractPrompt({ text, templates, others = [], idea }) {
        return join(
            '# 任务：从一段文字里提取角色卡设定',
            others.length ? `## 已经有的条目（不要重复写）\n${others.map((x) => `- ${TYPES[x.type]}「${x.name}」`).join('\n')}` : '',
            `## 原文\n${text}`,
            idea ? `## 要求\n${idea}` : '',
            '只提取文字里有根据的人物、地点、势力和规则，龙套不用写。',
            TIDY_FORMAT(templates),
        );
    }

    /**
     * 先聊想法：给 AI 看的角色卡。full：哪些条目发全文（id 列表），其余只有名称和摘要。
     * 条目编号就是在 items 里的顺序，整理要求时靠它认条目
     */
    function buildTalkPrompt({ items, full = [] }) {
        const lock = (it) => (it.locked ? ' 锁定="作者不让改"' : '');
        const rows = items.map((it, i) => ({ it, n: i + 1 }));
        const a = rows.filter((x) => full.includes(x.it.id));
        const b = rows.filter((x) => !full.includes(x.it.id));
        return join(
            '# 任务：和作者商量怎么写、怎么改这张角色卡',
            a.length ? `## 条目全文\n${a.map(({ it, n }) => `<条目 id="${n}" ${attrs(it)}${lock(it)}>\n${it.content}\n</条目>`).join('\n\n')}` : '',
            b.length ? `## ${a.length ? '其余' : '已有'}条目（只有名称和摘要）\n${b.map(({ it, n }) => `- ${n}. ${TYPES[it.type]}「${it.name}」${it.locked ? '（锁定）' : ''}：${summaryOf(it)}`).join('\n')}` : '',
            `## 怎么聊
现在只商量，不动手改，不要输出改好的条目全文。
- 顺着作者的想法往下推：指出会牵动哪些条目、和哪些设定冲突，给两三个具体的做法让作者挑，说明你推荐哪个。
- 想法不清楚时，一次只问一两个最关键的问题。
- 需要看某条的全文才能判断时，直接说要看哪一条。
- 像平常聊天那样说话，简短具体，不用 Markdown 标题和表格。提到条目时写名称，不写编号。`,
        );
    }

    /** 聊完以后，让 AI 把聊定的内容整理成一份要求 */
    const TALK_DONE = `聊到这里。把我们聊定的内容整理出来，接下来会按它动手改。动手的人看不到这段对话，所以要求要写完整，具体到改哪里、改成什么。
- 只写已经定下来的，我否掉的、还没定的都不要写进去。
- 「改」列出要改的条目编号，「参考」列出改的时候需要对照的条目编号，锁定的条目不能放进「改」。
- 要新写的条目放进「新建」，类型从 世界观、主角、配角、规则、开场白、状态栏 里选；没有就给空数组。
只输出一个 JSON，不要写别的：
{"要求": "分条写清楚", "改": [1], "参考": [2], "新建": [{"类型": "配角", "想法": "这个条目要写什么"}]}`;

    function parseTalkReply(text, items) {
        const j = parseJson(dropThinking(text)) || {};
        const pick = (x) => uniq((Array.isArray(x) ? x : [x]).map((n) => items[Number(n) - 1]).filter(Boolean).map((it) => it.id));
        const locked = (id) => items.find((x) => x.id === id).locked;
        const want = pick(j.改);
        const edit = want.filter((id) => !locked(id));
        const say = (x) => (Array.isArray(x) ? x.map(str).join('\n') : str(x)).trim();
        const made = (Array.isArray(j.新建) ? j.新建 : []).map((x) => ({ kind: ['worldview', 'main', 'side', 'rule', 'greeting', 'status'].find((k) => TYPES[k] === str(x && x.类型).trim()) || 'side', idea: say(x && x.想法) })).filter((x) => x.idea);
        const instr = say(j.要求);
        if (!instr && !made.length) throw new Error('还没聊出能动手的内容，再多聊几句');
        return { instr, edit, ref: uniq([...pick(j.参考), ...want.filter(locked)]).filter((id) => !edit.includes(id)), made };
    }

    function buildCheckPrompt(items) {
        return join(
            '# 任务：检查角色卡设定有没有矛盾',
            `## 全部条目\n${items.map((it, i) => `<条目 id="${i + 1}" ${attrs(it)}>\n${it.content}\n</条目>`).join('\n\n')}`,
            `## 输出格式
找出条目之间互相矛盾、同一件事写了两遍、时间线或年龄对不上、人物关系两边说法不同的地方。只报有依据的问题，没有就给空数组。只输出一个 JSON，不要写别的：
{"问题": [{"id": [1, 3], "说明": "哪里对不上，引用原文", "改法": "建议改哪一条、怎么改", "要改": [3]}]}`,
        );
    }

    function buildPostPrompt({ items, author, options }) {
        const o = options || {};
        const want = [
            '标题（15 字以内）和一句副标题',
            `作者：${author || '未填写'}`,
            `二改：${o.allowEdit ? '可以，需标注出处' : '不可以'}`,
            '商业用途：不可以',
            o.intro !== false ? '简介（100 字左右，讲故事看点，不剧透）' : '',
            o.chars !== false ? '人物介绍（每人一行，30 字以内）' : '',
            o.greetings !== false ? '开场白列表（每个一行，40 字以内说明场景）' : '',
            o.usage ? '使用说明（世界书、正则要不要开）' : '',
        ].filter(Boolean);
        return join(
            '# 任务：给这张角色卡写发布用的帖子',
            `## 角色卡内容\n${items.map((it) => `<条目 ${attrs(it)}>\n${it.content}\n</条目>`).join('\n\n')}`,
            `## 帖子要包含\n${want.map((x) => `- ${x}`).join('\n')}`,
            '只用角色卡里有的内容，不要编没提到的人物和情节。用纯文本加简单的 Markdown 直接输出帖子，不要写别的话。',
        );
    }

    // ============================================
    // 解析回复
    // ============================================

    /** 去掉思考块，避免把里面的草稿当成正式输出 */
    function dropThinking(text) {
        return nl(text)
            .replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '')
            .replace(/^[\s\S]*?<\/(think|thinking)>/i, '');
    }

    const trimBlock = (s) => str(s).replace(/^[ \t]*\n/, '').replace(/\n[ \t]*$/, '');
    const unlabel = (s) => {
        const lines = s.split('\n');
        const live = lines.filter((l) => l.trim());
        // 每行都带行号才当成抄来的标记去掉
        return live.length && live.every((l) => /^\s*\d+\|/.test(l)) ? lines.map((l) => l.replace(/^\s*\d+\| ?/, '')).join('\n') : s;
    };
    const parseRange = (s) => {
        const m = /^\s*(\d+)\s*(?:[-~–—到]\s*(\d+))?\s*$/.exec(str(s));
        return m ? [Number(m[1]), Number(m[2] || m[1])] : null;
    };

    /** 把按行的改动套进正文。出错抛异常，由调用方把这一条标成失败 */
    function applyLineOps(content, ops, allowed) {
        const lines = nl(content).split('\n');
        const total = lines.length;
        const inAllowed = (a, b) => !allowed || allowed.some(([x, y]) => a >= x && b <= y);
        const taken = new Set();
        const before = new Map(); // 第 n 行前插入
        const drop = new Set();
        let skipped = 0;
        let used = 0;
        for (const op of ops) {
            if (op.type === 'insert') {
                if (op.after < 0 || op.after > total) throw new Error(`插入位置 ${op.after} 超出范围（共 ${total} 行）`);
                if (allowed && !allowed.some(([x, y]) => op.after >= x - 1 && op.after <= y)) {
                    skipped++;
                    continue;
                }
                used++;
                before.set(op.after + 1, [...(before.get(op.after + 1) || []), { rank: 0, text: op.text }]);
                continue;
            }
            const [a, b] = op.range;
            if (a < 1 || b < a || b > total) throw new Error(`行号 ${a}-${b} 超出范围（共 ${total} 行）`);
            if (!inAllowed(a, b)) {
                skipped++;
                continue;
            }
            for (let i = a; i <= b; i++) {
                if (taken.has(i)) throw new Error(`第 ${i} 行被改了两次`);
                taken.add(i);
                drop.add(i);
            }
            used++;
            if (op.type === 'replace') before.set(a, [...(before.get(a) || []), { rank: 1, text: op.text }]);
        }
        const out = [];
        for (let i = 1; i <= total + 1; i++) {
            for (const x of (before.get(i) || []).sort((p, q) => p.rank - q.rank)) out.push(x.text);
            if (i <= total && !drop.has(i)) out.push(lines[i - 1]);
        }
        return { text: out.join('\n'), skipped, used };
    }

    /**
     * 解析改条目的回复。edit 是这次发出去的条目（顺序就是 id）。
     * 返回 { results: [{ id, status: 'changed'|'same'|'failed', content, keys, name, note }], renamed }
     */
    function parseEditReply(text, edit, ranges) {
        const s = dropThinking(text);
        const results = [];
        const blocks = new Map();
        const re = /<edit\s+id\s*=\s*["']?(\d+)["']?\s*>([\s\S]*?)<\/edit>/gi;
        let m;
        while ((m = re.exec(s))) {
            const k = Number(m[1]);
            blocks.set(k, (blocks.get(k) || '') + m[2]);
        }
        const keeps = new Map();
        const kre = /<keep\s+id\s*=\s*["']?(\d+)["']?\s*(?:\/>|>([\s\S]*?)<\/keep>)/gi;
        while ((m = kre.exec(s))) keeps.set(Number(m[1]), trimBlock(m[2] || '').trim());
        edit.forEach((it, i) => {
            const k = i + 1;
            const b = blocks.get(k);
            if (b === undefined) {
                if (keeps.has(k)) results.push({ id: it.id, status: 'same', note: keeps.get(k) || '不用改' });
                else results.push({ id: it.id, status: 'failed', note: new RegExp(`<edit\\s+id\\s*=\\s*["']?${k}\\b`, 'i').test(s) ? '回复没写完就断了' : '回复里没有这一条' });
                return;
            }
            try {
                const allowed = ranges && ranges[it.id];
                let content = it.content;
                let note = '';
                const full = /<full>([\s\S]*?)<\/full>/i.exec(b);
                if (full) {
                    if (allowed) throw new Error('只让改一段，AI 却整条重写了');
                    content = unlabel(trimBlock(full[1]));
                    if (!content.trim()) throw new Error('新内容是空的');
                } else {
                    const ops = [];
                    const ore = /<(replace|delete)\s+lines\s*=\s*["']([^"']+)["']\s*(?:\/>|>([\s\S]*?)<\/\1>)|<insert\s+after\s*=\s*["']?(\d+)["']?\s*>([\s\S]*?)<\/insert>/gi;
                    let o;
                    while ((o = ore.exec(b))) {
                        if (o[1]) {
                            const range = parseRange(o[2]);
                            if (!range) throw new Error(`看不懂行号「${o[2]}」`);
                            const t = unlabel(trimBlock(o[3] || ''));
                            ops.push(o[1].toLowerCase() === 'delete' || !t.trim() ? { type: 'delete', range } : { type: 'replace', range, text: t });
                        } else ops.push({ type: 'insert', after: Number(o[4]), text: unlabel(trimBlock(o[5])) });
                    }
                    const r = applyLineOps(it.content, ops, allowed);
                    content = r.text;
                    if (r.skipped) note = `有 ${r.skipped} 处改到了没选中的段落，已忽略`;
                }
                const km = /<keys>([\s\S]*?)<\/keys>/i.exec(b);
                const nm = /<name>([\s\S]*?)<\/name>/i.exec(b.replace(/<(full|replace|insert)\b[\s\S]*?<\/\1>/gi, ''));
                const keys = km && it.kind === 'entry' && !allowed ? splitKeys(km[1]) : null;
                const name = nm && !allowed && nm[1].trim() ? nm[1].trim() : null;
                const changed = content !== it.content || (keys && keys.join('\n') !== it.keys.join('\n')) || (name && name !== it.name);
                results.push(changed ? { id: it.id, status: 'changed', content, keys: keys && keys.length ? keys : null, name, note } : { id: it.id, status: 'same', note: note || '没有变化' });
            } catch (e) {
                results.push({ id: it.id, status: 'failed', note: e.message });
            }
        });
        const renamed = [];
        const rm = /<renamed>([\s\S]*?)<\/renamed>/i.exec(s);
        if (rm)
            for (const line of rm[1].split('\n')) {
                const x = /^\s*[-*]?\s*(.+?)\s*(?:=>|→|->)\s*(.+?)\s*$/.exec(line);
                if (x && unquote(x[1]) !== unquote(x[2])) renamed.push({ old: unquote(x[1]), neu: unquote(x[2]) });
            }
        return { results, renamed };
    }

    /** 宽松 JSON：去代码块、中文标点、尾逗号 */
    function parseJson(text) {
        let t = dropThinking(text).trim();
        const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
        if (fence) t = fence[1].trim();
        const a = t.search(/[{[]/);
        const b = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
        if (a < 0 || b < a) throw new Error('回复里没有 JSON');
        t = t.slice(a, b + 1);
        const tries = [t, t.replace(/,\s*([}\]])/g, '$1')];
        // 字符串外的中文标点换掉，字符串里的裸换行转义
        let out = '';
        let inStr = false;
        for (let i = 0; i < t.length; i++) {
            const c = t[i];
            if (inStr) {
                if (c === '\\') out += c + (t[++i] || '');
                else if (c === '"' && !/^\s*([,}\]:]|$)/.test(t.slice(i + 1))) out += '\\"';
                else {
                    if (c === '"') inStr = false;
                    out += c === '\n' ? '\\n' : c;
                }
            } else {
                if (c === '"') inStr = true;
                out += c === '，' ? ',' : c === '：' ? ':' : c;
            }
        }
        tries.push(out.replace(/,\s*([}\]])/g, '$1'));
        for (const x of tries) {
            try {
                return JSON.parse(x);
            } catch (e) {
                /* 下一种 */
            }
        }
        throw new Error('回复里的 JSON 格式不对');
    }

    function parsePlanReply(text, edit) {
        const j = parseJson(text);
        const unify = (Array.isArray(j.统一) ? j.统一 : []).map((x) => ({ old: str(x && x.旧).trim(), neu: str(x && x.新).trim() })).filter((x) => x.old && x.neu && x.old !== x.neu);
        const list = Array.isArray(j.条目) ? j.条目 : [];
        if (!list.length) throw new Error('计划里没有条目');
        const plan = edit.map((it, i) => {
            const x = list.find((y) => Number(y && y.id) === i + 1);
            // 计划漏掉的条目默认要改，免得悄悄少改一条
            return { id: it.id, change: x ? x.改 !== false && x.改 !== 'false' : true, how: x ? str(x.做法) : '计划里没提到，按要求检查一遍' };
        });
        return { unify, plan };
    }

    function parseCheckReply(text, items) {
        const j = parseJson(text);
        const at = (n) => items[Number(n) - 1];
        return (Array.isArray(j.问题) ? j.问题 : [])
            .map((x) => {
                const ids = [].concat(x.id || []).map(at).filter(Boolean).map((y) => y.id);
                const fix = [].concat(x.要改 || []).map(at).filter(Boolean).map((y) => y.id);
                return { ids, fix: fix.length ? fix : ids, text: str(x.说明), how: str(x.改法) };
            })
            .filter((x) => x.ids.length && x.text);
    }

    /** 新建、整理、提取的回复 → 新条目 */
    function parseCreateReply(text) {
        const s = dropThinking(text);
        const items = parseHelperBlocks(s).map(itemFromBlock);
        const re = /<other\s+([^>]*)>([\s\S]*?)<\/other>/gi;
        let m;
        while ((m = re.exec(s))) {
            const name = /name\s*=\s*["']([^"']*)["']/i.exec(m[1]);
            const keys = /keys\s*=\s*["']([^"']*)["']/i.exec(m[1]);
            const body = trimBlock(m[2]);
            if (body.trim()) items.push(newEntry('other', name ? name[1] : '其他设定', body, keys ? splitKeys(keys[1]) : []));
        }
        return items;
    }

    // ============================================
    // 统一改：分批
    // ============================================

    /** 按大小分批，每批不超过 limit 个 token（一条本身超了就单独一批） */
    function makeBatches(items, limit = 5000) {
        const out = [];
        let cur = [];
        let size = 0;
        for (const it of items) {
            const t = estimateTokens(it.content);
            if (cur.length && size + t > limit) {
                out.push(cur);
                cur = [];
                size = 0;
            }
            cur.push(it.id);
            size += t;
        }
        if (cur.length) out.push(cur);
        return out;
    }

    // ============================================
    // 待审的改动
    // ============================================

    /**
     * changes: [{ id, op: 'edit'|'add'|'remove', itemId?, item?, content?, keys?, name?, note, accept }]
     * 返回新的 items，不改原来的
     */
    function applyChanges(items, changes) {
        let out = clone(items);
        for (const c of changes) {
            if (!c.accept) continue;
            if (c.op === 'add') out.push(clone(c.item));
            else if (c.op === 'remove') out = out.filter((x) => x.id !== c.itemId);
            else {
                const it = out.find((x) => x.id === c.itemId);
                if (!it || it.locked) continue;
                if (c.content !== undefined && c.content !== null) it.content = c.content;
                if (c.keys) it.keys = [...c.keys];
                if (c.name) it.name = c.name;
            }
        }
        return sortItems(out);
    }

    // ============================================
    // 版本
    // ============================================

    /** 存一版。merge：和上一版是同一种小改动（手动编辑）且隔得不久时，直接更新上一版 */
    function pushVersion(project, note, { merge = false } = {}) {
        const v = project.versions;
        const last = v[v.length - 1];
        const snap = { items: clone(project.items), regex: clone(regexOf(project)) };
        if (merge && last && last.merge && last.note === note && Date.now() - last.time < 600000) Object.assign(last, snap, { time: Date.now() });
        else v.push({ n: last ? last.n + 1 : 1, time: Date.now(), note, merge, ...snap });
        // 第 1 版是原卡，一直留着
        while (v.length > MAX_VERSIONS) v.splice(1, 1);
        project.updated = Date.now();
        return v[v.length - 1];
    }

    const regexOf = (p) => (Array.isArray(p.card.data.extensions.regex_scripts) ? p.card.data.extensions.regex_scripts : []);

    function setRegex(p, list) {
        if (list.length || p.card.data.extensions.regex_scripts) p.card.data.extensions.regex_scripts = clone(list);
    }

    const sameItem = (a, b) => a.content === b.content && a.name === b.name && a.keys.join('\n') === b.keys.join('\n') && !!a.constant === !!b.constant && (a.enabled !== false) === (b.enabled !== false) && JSON.stringify(a.raw || null) === JSON.stringify(b.raw || null);

    /** 那一版和现在比，哪些条目不一样 */
    function compareVersion(items, old) {
        const out = [];
        for (const o of old) {
            const n = items.find((x) => x.id === o.id);
            if (!n) out.push({ id: o.id, kind: 'removed', old: o });
            else if (!sameItem(o, n)) out.push({ id: o.id, kind: 'changed', old: o, now: n });
        }
        for (const n of items) if (!old.some((x) => x.id === n.id)) out.push({ id: n.id, kind: 'added', now: n });
        return out;
    }

    function restoreItem(items, diff) {
        if (diff.kind === 'added') return items.filter((x) => x.id !== diff.id);
        if (diff.kind === 'removed') return sortItems([...items, clone(diff.old)]);
        return items.map((x) => (x.id === diff.id ? clone(diff.old) : x));
    }

    // ============================================
    // 文字对比
    // ============================================

    /** 按行对比，返回 [{ t: '='|'-'|'+', s }] */
    function diffLines(a, b) {
        const x = nl(a).split('\n');
        const y = nl(b).split('\n');
        let p = 0;
        while (p < x.length && p < y.length && x[p] === y[p]) p++;
        let q = 0;
        while (q < x.length - p && q < y.length - p && x[x.length - 1 - q] === y[y.length - 1 - q]) q++;
        const mx = x.slice(p, x.length - q);
        const my = y.slice(p, y.length - q);
        const out = x.slice(0, p).map((s) => ({ t: '=', s }));
        if (mx.length * my.length > 4000000) {
            mx.forEach((s) => out.push({ t: '-', s }));
            my.forEach((s) => out.push({ t: '+', s }));
        } else {
            const w = my.length + 1;
            const dp = new Uint32Array((mx.length + 1) * w);
            for (let i = mx.length - 1; i >= 0; i--) for (let j = my.length - 1; j >= 0; j--) dp[i * w + j] = mx[i] === my[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
            let i = 0;
            let j = 0;
            while (i < mx.length || j < my.length) {
                if (i < mx.length && j < my.length && mx[i] === my[j]) {
                    out.push({ t: '=', s: mx[i++] });
                    j++;
                } else if (i < mx.length && (j >= my.length || dp[(i + 1) * w + j] >= dp[i * w + j + 1])) out.push({ t: '-', s: mx[i++] });
                else out.push({ t: '+', s: my[j++] });
            }
        }
        x.slice(x.length - q).forEach((s) => q && out.push({ t: '=', s }));
        return out;
    }

    /** 一行里真正变了的那一段：[相同前缀, 变化, 相同后缀] */
    function inlineDiff(a, b) {
        let p = 0;
        while (p < a.length && p < b.length && a[p] === b[p]) p++;
        let q = 0;
        while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
        return [
            [a.slice(0, p), a.slice(p, a.length - q), a.slice(a.length - q)],
            [b.slice(0, p), b.slice(p, b.length - q), b.slice(b.length - q)],
        ];
    }

    // ============================================
    // 触发测试、体检、连带提醒、改名
    // ============================================

    function keyMatches(key, text, raw) {
        const m = /^\/([\s\S]+)\/([a-z]*)$/.exec(key);
        if (m) {
            try {
                return new RegExp(m[1], m[2].replace(/[gy]/g, '')).test(text);
            } catch (e) {
                return false;
            }
        }
        const cs = raw && raw.caseSensitive;
        const t = cs ? text : text.toLowerCase();
        const k = cs ? key : key.toLowerCase();
        if (raw && raw.matchWholeWords && !/\s/.test(k)) return new RegExp(`(?:^|\\W)${escapeRegExp(k)}(?:$|\\W)`).test(t);
        return t.includes(k);
    }

    /** 一段文字会带出哪些世界书条目。只看关键字和次要关键字，不算概率、分组和递归 */
    function triggered(items, text) {
        const out = [];
        for (const it of items) {
            if (it.kind !== 'entry' || it.enabled === false) continue;
            if (it.constant) {
                out.push({ id: it.id, why: '常驻' });
                continue;
            }
            const hit = it.keys.find((k) => keyMatches(k, text, it.raw));
            if (!hit) continue;
            const sec = (it.raw && it.raw.selective && arr(it.raw.keysecondary)) || [];
            if (sec.length) {
                const n = sec.filter((k) => keyMatches(k, text, it.raw)).length;
                // 0 任一 1 不全有 2 全没有 3 全有
                const ok = [n > 0, n < sec.length, n === 0, n === sec.length][Number(it.raw.selectiveLogic) || 0];
                if (!ok) continue;
            }
            out.push({ id: it.id, why: `命中「${hit}」` });
        }
        return out;
    }

    /** 本地体检，不花 token */
    function localCheck(items) {
        const out = [];
        const add = (kind, ids, title, text) => out.push({ kind, ids, title, text });
        const entries = items.filter((x) => x.kind === 'entry' && x.enabled !== false);
        for (const it of entries) {
            if (!it.constant && !it.keys.length && !(it.raw && it.raw.vectorized)) add('nokey', [it.id], `缺关键字：${it.name}`, '它是绿灯，没有关键字就永远不会触发。');
            for (const k of it.keys) {
                if (/，|、/.test(k) && !/^\//.test(k)) add('badkey', [it.id], `关键字写法不对：${it.name}`, `「${k}」里用了中文逗号或顿号，酒馆会把它当成一整个词。`);
                const m = /^\/([\s\S]+)\/([a-z]*)$/.exec(k);
                if (m) {
                    try {
                        new RegExp(m[1], m[2]);
                    } catch (e) {
                        add('badkey', [it.id], `正则关键字写错了：${it.name}`, `${k} 不是合法的正则。`);
                    }
                }
            }
            if (!it.content.trim()) add('empty', [it.id], `内容是空的：${it.name}`, '启用着，但没有正文。');
        }
        const byKey = new Map();
        for (const it of entries) if (!it.constant) for (const k of uniq(it.keys)) byKey.set(k.toLowerCase(), [...(byKey.get(k.toLowerCase()) || []), it]);
        const pairs = new Map();
        for (const [k, list] of byKey)
            if (list.length > 1) {
                const id = list.map((x) => x.id).join();
                const p = pairs.get(id) || { list, keys: [] };
                p.keys.push(k);
                pairs.set(id, p);
            }
        for (const { list, keys } of pairs.values()) add('conflict', list.map((x) => x.id), `关键字冲突：${keys.slice(0, 4).join('、')}`, `${list.map((x) => `「${x.name}」`).join('和')}都用它，会一起触发。`);
        // 重复：同名，或者有一整行长句子一模一样
        const seen = new Map();
        const dup = new Map();
        for (const it of items.filter((x) => x.enabled !== false && x.type !== 'greeting' && x.type !== 'status'))
            for (const l of new Set(stripWrapper(it.content).split('\n').map((x) => x.trim()))) {
                if (l.length < 16 || l.startsWith('#')) continue;
                const o = seen.get(l);
                if (o && o !== it) {
                    const id = `${o.id},${it.id}`;
                    const d = dup.get(id) || { a: o, b: it, lines: [] };
                    d.lines.push(l);
                    dup.set(id, d);
                } else seen.set(l, it);
            }
        for (const d of dup.values()) add('dup', [d.a.id, d.b.id], `重复：${d.a.name} 和 ${d.b.name}`, `有 ${d.lines.length} 行一模一样，比如「${d.lines[0].slice(0, 40)}」。`);
        const names = new Map();
        for (const it of entries) {
            const k = `${it.type}\u0000${it.name}`;
            if (names.has(k)) add('dup', [names.get(k).id, it.id], `同名条目：${it.name}`, '有两个同名条目，确认一下是不是忘了删旧的。');
            else names.set(k, it);
        }
        const cons = entries.filter((x) => x.constant);
        const sum = cons.reduce((a, x) => a + estimateTokens(x.content), 0);
        if (sum > 6000) {
            const top = [...cons].sort((a, b) => b.content.length - a.content.length).slice(0, 3);
            add('long', top.map((x) => x.id), '常驻条目偏长', `${cons.length} 条蓝灯共约 ${sum.toLocaleString('en-US')} token，聊天时每次都会发。最长的是${top.map((x) => `「${x.name}」`).join('、')}。`);
        }
        return out;
    }

    /** 改完以后，还有哪些没改的条目写着旧说法，或者提到了改动的人物 */
    function findRelated(items, { changedIds, renamed }) {
        const changed = items.filter((x) => changedIds.includes(x.id));
        const names = uniq(changed.filter((x) => x.type === 'main' || x.type === 'side').map((x) => nameInContent(x.content, x.type) || cleanLabel(x.name))).filter((x) => x.length > 1);
        const out = [];
        for (const it of items) {
            if (changedIds.includes(it.id) || it.type === 'status') continue;
            const text = `${it.name}\n${it.keys.join('\n')}\n${it.content}`;
            // 新说法里包含旧说法时（码头 → 新码头），先去掉新说法再找
            const olds = uniq((renamed || []).filter((r) => r.old.length > 1 && text.split(r.neu).join('\u0000').includes(r.old)).map((r) => r.old));
            const hit = names.filter((n) => text.includes(n));
            if (olds.length) out.push({ id: it.id, strong: true, why: `还写着${olds.slice(0, 4).map((x) => `「${x}」`).join('')}` });
            else if (hit.length) out.push({ id: it.id, strong: false, why: `提到了${hit.slice(0, 4).join('、')}` });
        }
        return out.sort((a, b) => Number(b.strong) - Number(a.strong));
    }

    const countOf = (s, x) => (x ? str(s).split(x).length - 1 : 0);

    /** 全卡改名：先数一遍每个地方有几处 */
    function renameCount(project, from) {
        const out = [];
        for (const it of project.items) {
            const n = countOf(it.content, from) + countOf(it.name, from) + it.keys.reduce((a, k) => a + countOf(k, from), 0);
            if (n) out.push({ id: it.id, name: it.name, type: TYPES[it.type], n });
        }
        for (const r of regexOf(project)) {
            const n = countOf(r.findRegex, from) + countOf(r.replaceString, from);
            if (n) out.push({ id: null, name: r.scriptName || '未命名正则', type: '正则', n });
        }
        const c = countOf(project.card.data.name, from);
        if (c) out.push({ id: null, name: '角色卡名字', type: '卡名', n: c });
        return out;
    }

    function renameAll(project, from, to) {
        const rep = (s) => str(s).split(from).join(to);
        for (const it of project.items) {
            it.content = rep(it.content);
            it.name = rep(it.name);
            it.keys = uniq(it.keys.map(rep));
        }
        setRegex(project, regexOf(project).map((r) => ({ ...r, findRegex: rep(r.findRegex), replaceString: rep(r.replaceString) })));
        project.card.data.name = rep(project.card.data.name);
    }

    // ============================================
    // 试聊
    // ============================================

    const expand = (s, { user, char }) => str(s).replace(/\{\{user\}\}|<user>/gi, user).replace(/\{\{char\}\}|<char>/gi, char);

    /** 试聊要发的消息：角色字段 + 常驻和触发的条目 + 对话 */
    function buildTryChat(items, history, { user = '用户', char = '角色' } = {}) {
        const recent = history.slice(-4).map((m) => m.text).join('\n');
        const hits = triggered(items, recent);
        const live = hits.map((h) => items.find((x) => x.id === h.id));
        const fields = items.filter((x) => x.kind === 'field' && !NOT_SENT_FIELDS.includes(x.field) && x.content.trim());
        const pos = (x) => Number((x.raw && x.raw.position) ?? 0);
        const order = (a, b) => Number((a.raw && a.raw.order) ?? 100) - Number((b.raw && b.raw.order) ?? 100);
        const head = [...live.filter((x) => pos(x) !== 4).sort(order), ...fields.filter((x) => x.field !== 'post_history_instructions')];
        const tail = [...live.filter((x) => pos(x) === 4).sort(order), ...fields.filter((x) => x.field === 'post_history_instructions')];
        const o = { user, char };
        const messages = [{ role: 'system', content: join(`你在扮演「${char}」，和「${user}」进行角色扮演。按下面的设定写，不要替「${user}」说话或行动。`, ...head.map((x) => expand(x.content, o))) }];
        for (const m of history) messages.push({ role: m.user ? 'user' : 'assistant', content: expand(m.text, o) });
        if (tail.length) messages.splice(Math.max(1, messages.length - 1), 0, { role: 'system', content: join(...tail.map((x) => expand(x.content, o))) });
        return { messages, hits };
    }

    /** 哪句话不对时，猜最可能相关的条目 */
    function guessItem(items, hitIds, text) {
        let best = null;
        let score = 0;
        for (const it of items) {
            if (it.kind === 'greeting' || it.locked) continue;
            const nm = nameInContent(it.content, it.type) || cleanLabel(it.name);
            let s = hitIds.includes(it.id) ? 1 : 0;
            if (nm.length > 1) s += countOf(text, nm) * 3;
            if (s && (it.type === 'main' || it.type === 'side')) s += 1;
            if (s > score) {
                score = s;
                best = it;
            }
        }
        return best;
    }

    // ============================================
    // 正则预览
    // ============================================

    function parseFindRegex(s) {
        const m = /^\/([\s\S]+)\/([a-z]*)$/i.exec(str(s));
        return m ? new RegExp(m[1], m[2]) : new RegExp(str(s));
    }

    /** 照酒馆的规则把局部正则套到一段文字上（只算显示用的），返回 { text, applied, errors } */
    function applyRegexScripts(scripts, text, { user = '用户', char = '角色', only } = {}) {
        let out = str(text);
        const applied = [];
        const errors = [];
        scripts.forEach((r, i) => {
            if (!r || (only !== undefined ? only !== i : r.disabled) || r.promptOnly) return;
            if (Array.isArray(r.placement) && r.placement.length && !r.placement.includes(2)) return;
            try {
                const re = parseFindRegex(r.findRegex);
                const next = out.replace(re, (...args) => {
                    const named = typeof args[args.length - 1] === 'object' ? args[args.length - 1] : null;
                    const groups = args.slice(0, args.length - (named ? 3 : 2));
                    const trim = (s) => (r.trimStrings || []).reduce((a, t) => (t ? a.split(t).join('') : a), str(s));
                    return str(r.replaceString)
                        .replace(/\{\{match\}\}/gi, '$0')
                        .replace(/\$(\d+)|\$<([^>]+)>/g, (_, n, g) => trim(n !== undefined ? groups[Number(n)] : named && named[g]));
                });
                if (next !== out) applied.push(r.scriptName || `正则 ${i + 1}`);
                out = next;
            } catch (e) {
                errors.push(`${r.scriptName || `正则 ${i + 1}`}：${e.message}`);
            }
        });
        return { text: expand(out, { user, char }), applied, errors };
    }

    /** 结果里有整页 HTML（酒馆助手会渲染的那种）就单独取出来 */
    function extractHtml(text) {
        const f = /```[\w]*\s*\n([\s\S]*?)```/g;
        let m;
        while ((m = f.exec(text))) if (/<(!doctype|html|body|head)\b/i.test(m[1])) return { before: text.slice(0, m.index), html: m[1], after: text.slice(m.index + m[0].length) };
        const i = text.search(/<!doctype html|<html\b/i);
        if (i >= 0) return { before: text.slice(0, i), html: text.slice(i), after: '' };
        return null;
    }

    // ============================================
    // 角色卡 PNG
    // ============================================

    let crcTable = null;
    function crc32(bytes) {
        if (!crcTable) {
            crcTable = new Uint32Array(256);
            for (let n = 0; n < 256; n++) {
                let c = n;
                for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
                crcTable[n] = c >>> 0;
            }
        }
        let c = 0xffffffff;
        for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 255] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    }

    const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
    const isPng = (b) => b.length > 8 && PNG_SIG.every((x, i) => b[i] === x);

    function pngChunks(bytes) {
        if (!isPng(bytes)) throw new Error('这不是 PNG 图片');
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const out = [];
        let p = 8;
        while (p + 12 <= bytes.length) {
            const len = dv.getUint32(p);
            if (p + 12 + len > bytes.length) break;
            const type = String.fromCharCode(...bytes.subarray(p + 4, p + 8));
            out.push({ type, data: bytes.subarray(p + 8, p + 8 + len) });
            p += 12 + len;
            if (type === 'IEND') break;
        }
        return out;
    }

    const latin = (b) => {
        let s = '';
        for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
        return s;
    };
    const textChunk = (c) => {
        const z = c.data.indexOf(0);
        return { key: latin(c.data.subarray(0, z)).toLowerCase(), value: c.data.subarray(z + 1) };
    };

    /** 读 PNG 里的角色卡，ccv3 优先 */
    function readCardPng(bytes) {
        const t = pngChunks(bytes).filter((c) => c.type === 'tEXt').map(textChunk);
        const c = t.find((x) => x.key === 'ccv3') || t.find((x) => x.key === 'chara');
        if (!c) throw new Error('这张图片里没有角色卡数据。可能是保存时被压缩过，要用原图');
        const bin = atob(latin(c.value).trim());
        return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (x) => x.charCodeAt(0))));
    }

    /** 把角色卡写进 PNG，去掉旧数据，chara 和 ccv3 各写一份，和酒馆一样 */
    function writeCardPng(bytes, card) {
        const keep = pngChunks(bytes).filter((c) => !(c.type === 'tEXt' && ['chara', 'ccv3'].includes(textChunk(c).key)) && c.type !== 'IEND');
        const enc = new TextEncoder();
        const b64 = (o) => btoa(latin(enc.encode(JSON.stringify(o))));
        const mk = (k, o) => ({ type: 'tEXt', data: enc.encode(`${k}\u0000${b64(o)}`) });
        const all = [...keep, mk('chara', { ...card, spec: 'chara_card_v2', spec_version: '2.0' }), mk('ccv3', { ...card, spec: 'chara_card_v3', spec_version: '3.0' }), { type: 'IEND', data: new Uint8Array(0) }];
        const out = new Uint8Array(8 + all.reduce((a, c) => a + 12 + c.data.length, 0));
        const dv = new DataView(out.buffer);
        out.set(PNG_SIG, 0);
        let p = 8;
        for (const c of all) {
            dv.setUint32(p, c.data.length);
            for (let i = 0; i < 4; i++) out[p + 4 + i] = c.type.charCodeAt(i);
            out.set(c.data, p + 8);
            dv.setUint32(p + 8 + c.data.length, crc32(out.subarray(p + 4, p + 8 + c.data.length)));
            p += 12 + c.data.length;
        }
        return out;
    }

    // ============================================
    // 模板和标签
    // ============================================

    const TEMPLATES = {
        worldview: `[start]
<world_view>
基础信息:
  世界名称: 名称
  version: 1
  世界类型: 题材
  核心设定: 一句话概括最特别的地方
地理环境:
  整体形态: 世界的基本构造
  主要地点:
    - 地点名：特点和用途
势力:
  - 势力名：立场、目标、和其他势力的关系
力量体系:
  来源: 力量从哪来（普通世界省略这一段）
  等级: 怎么划分
社会规则:
  法律和道德: 大家默认遵守的东西
  日常习俗: 能在剧情里用上的细节
历史背景:
  - 影响到现在的关键事件
</world_view>
[end]`,
        main: `[start]
<character_design_complex>
name: 名字
nicknames: [名字, 小名, 别人对 TA 的称呼]
version: 1
age: 数字
gender: 性别
identities:
  - 身份
background:
  成长经历: 关键经历和转折
  现状: 现在的处境和目标
relationships:
  - 和谁：什么关系，怎么相处
appearance:
  整体印象: 第一眼的感觉
  体型: 身高体型
  五官发型: 具体特征
  穿着: 平时的打扮
personality:
  核心性格:
    - 性格特点：表现在什么行为上
  弱点: 怕什么、逃避什么
  习惯动作:
    - 紧张、高兴、生气时各会做什么
speech:
  说话方式: 语气、用词、口头禅
  例句:
    - 平时会说的话
    - 生气时会说的话
lifestyle: 爱好、作息、擅长和不擅长的事
secrets: 不轻易告诉别人的事
</character_design_complex>
[end]`,
        side: `[start]
<character_design_simple>
name: 名字
nicknames: [名字, 小名, 别人对 TA 的称呼]
version: 1
age: 数字
gender: 性别
identities:
  - 身份
background: 80 字以内的经历
relationships:
  - 和谁：什么关系
appearance: 60 字以内的外貌和穿着
personality:
  - 性格特点：表现在什么行为上
speech: 说话方式，附一句例句
</character_design_simple>
[end]`,
        rule: `[start]
<rule_setting_simple>
rule_name: 规则名字
version: 1
适用范围: 对谁、在什么场景生效
核心描述: 一两句话说清规则
具体要点:
  - 触发条件
  - 运行方式
  - 产生的结果
例外: 什么情况不适用
</rule_setting_simple>
[end]`,
        greeting: `[start]
<name>15 字以内的开场白名字</name>
<version>1</version>
<maintext>
开场白正文，1000 字左右。写清环境、正在发生的事和人物的动作、对话；用第三人称，把用户写成 <user>，不替 <user> 说话或做决定；不总结、不升华，停在需要 <user> 回应的地方。
</maintext>
[end]`,
        status: `[start]
<rule_setting_simple>
rule_name: 状态栏
version: 1
适用范围: 每次回复的末尾
核心描述: 回复正文写完后，输出一段 <Status_block>，写在场角色的当前状态
格式: |-
  <Status_block>
  日期时间：…
  地点：…
  角色名：正在做什么 / 穿着 / 心情
  </Status_block>
</rule_setting_simple>
[end]`,
    };

    const DEFAULT_RULES = `你是角色卡设计助手，帮作者写和修改角色卡、世界书。
- 作者的要求优先，没提到的部分合理补全，给确定的内容。
- 修改时只动要求涉及的地方，其他内容一字不改。
- 新内容要和参考设定一致，不能互相矛盾。
- 人物用具体的行为、习惯和说话方式来写，少用空泛的形容词。
- 双花括号包着的 user、char 和 <user> 这类占位符原样保留，不要换成名字。
- 涉及恋爱或性内容的角色必须是成年人。
- 用中文写，作者另有要求时除外。
- 严格按任务里的输出格式回复，不加寒暄和解释。`;

    const TAGS = {
        worldview: ['现代都市', '校园日常', '古代宫廷', '江湖武侠', '修真仙侠', '西方奇幻', '末日废土', '近未来科幻', '赛博都市', '民国旧事', '无限流副本', '灵异悬疑', '架空历史', '星际航行'].map((name) => ({ name })),
        character: ['青梅竹马', '冷静上司', '落魄贵族', '神秘房客', '嘴硬心软', '温柔年上', '话少可靠', '精明商人', '失忆的人', '宿敌', '非人种族', '双重身份', '一对搭档', '一家人'].map((name) => ({ name })),
        rule: ['分阶段好感度', '时间流逝', '资源和金钱', '力量的代价', '不能说的禁忌', '势力声望', '随机事件', '生存压力', '隐藏身份暴露'].map((name) => ({ name })),
        greeting: ['初次见面', '久别重逢', '误会现场', '共处一室', '雨夜求助', '被迫合作', '日常清晨', '危机当前'].map((name) => ({ name })),
        style: [
            { name: '白描', description: '短句、动作和细节为主，少用比喻和形容词' },
            { name: '轻松日常', description: '口语化，对话多，节奏轻快' },
            { name: '细腻抒情', description: '感官和心理描写充分，节奏慢' },
            { name: '冷峻悬疑', description: '信息克制，留悬念，氛围压抑' },
            { name: '网文爽感', description: '冲突密集，节奏快，段落短' },
            { name: '古典雅致', description: '用词典雅，半文半白' },
        ],
    };

    /** 从写卡助手的世界书里读世界观、规则、文风标签 */
    function readHelperTags(entries) {
        const out = {};
        const find = (re) => entryList({ entries }).find((e) => re.test(str(e.comment)));
        const list = (e, key) => {
            try {
                const j = parseJson(e.content);
                const a = Array.isArray(j) ? j : j[key];
                return (Array.isArray(a) ? a : []).filter((x) => x && x.name && !/自定义|不使用/.test(x.name));
            } catch (err) {
                return [];
            }
        };
        const short = (x) => ({ name: str(x.name).replace(/^生成(一个)?/, ''), description: str(x.description).slice(0, 400) });
        const w = find(/^世界观标签数据源/);
        const r = find(/^规则标签数据源/);
        const s = find(/^文风标签数据源/);
        if (w) out.worldview = list(w, 'worldview_list').map(short);
        if (r) out.rule = list(r, 'rule_list').map(short);
        if (s) out.style = list(s, 'writing_style_list').map((x) => ({ name: str(x.name), description: uniq([x.write_point, ...(Array.isArray(x.核心原则) ? x.核心原则 : [])]).join('；').slice(0, 600) }));
        return out;
    }

    root.CardWorkshopCore = {
        VERSION, TYPES, TYPE_ORDER, FIELDS, POSITIONS, TEMPLATES, DEFAULT_RULES, TAGS,
        clone, newId, uniq, splitKeys, estimateTokens,
        bookEntryToWI, wiToBookEntry, normalizeEntries, entryList, classifyEntry, nameInContent, cleanLabel, stripWrapper,
        normalizeCard, detectJson, itemsFromCard, createProject, newEntry, makeFieldItem, makeGreetingItem, sortItems,
        buildWorldEntries, buildBook, cardFields, buildCard,
        toHelperBlocks, parseHelperBlocks, latestBlocks, itemFromBlock,
        segments, summaryOf, modeOf, selection, withImages, refSection, dirSection,
        buildEditPrompt, buildPlanPrompt, buildCreatePrompt, buildTidyPrompt, buildExtractPrompt, buildCheckPrompt, buildPostPrompt, buildTalkPrompt, TALK_DONE, parseTalkReply,
        parseEditReply, parsePlanReply, parseCheckReply, parseCreateReply, parseJson, applyLineOps,
        makeBatches, applyChanges, pushVersion, regexOf, setRegex, compareVersion, restoreItem,
        diffLines, inlineDiff, triggered, localCheck, findRelated, renameCount, renameAll,
        buildTryChat, guessItem, applyRegexScripts, extractHtml, readCardPng, writeCardPng, readHelperTags,
    };
})(typeof window !== 'undefined' ? window : globalThis);
