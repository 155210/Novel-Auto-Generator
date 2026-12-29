// ============================================================
// novelImporter/stBridge.js - 小说导入改写：酒馆对接层
//
// 只做和酒馆打交道的事：存世界书、建角色卡、写聊天、打开聊天、
// 让记忆表格插件按楼层重建表格并核对结果、写用户人设。
// 挂到 window.NovelImporterST。
// ============================================================

(function (root) {
    'use strict';

    function ctx() {
        if (!root.SillyTavern || typeof root.SillyTavern.getContext !== 'function') throw new Error('找不到酒馆上下文');
        return root.SillyTavern.getContext();
    }

    function sleep(ms) {
        return new Promise((r) => setTimeout(r, ms));
    }

    function humanDate(d) {
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}@${p(d.getHours())}h${p(d.getMinutes())}m${p(d.getSeconds())}s`;
    }

    /** 存世界书文件（同名覆盖） */
    async function saveWorldbook(name, data) {
        const c = ctx();
        if (typeof c.saveWorldInfo === 'function') {
            await c.saveWorldInfo(name, data, true);
        } else {
            const resp = await fetch('/api/worldinfo/edit', {
                method: 'POST',
                headers: c.getRequestHeaders(),
                body: JSON.stringify({ name, data }),
            });
            if (!resp.ok) throw new Error(`保存世界书失败：HTTP ${resp.status}`);
        }
        if (typeof c.updateWorldInfoList === 'function') await c.updateWorldInfoList();
        return name;
    }

    /**
     * 酒馆里现在有哪些世界书（名字）。查不到返回 null。
     * 一键导入存世界书是同名覆盖，导入前拿它看一眼会不会盖掉别的世界书。
     */
    async function listWorldbookNames() {
        const c = ctx();
        try {
            const resp = await fetch('/api/settings/get', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({}) });
            if (resp.ok) {
                const data = await resp.json();
                if (data && Array.isArray(data.world_names)) return data.world_names.map(String);
            }
        } catch (e) {
            /* 换下面的办法 */
        }
        // 老一点的酒馆：世界书编辑器的下拉框里列着全部世界书
        try {
            const opts = root.document ? root.document.querySelectorAll('#world_editor_select option') : [];
            if (opts.length) return [...opts].filter((o) => o.value !== '').map((o) => String(o.textContent || '').trim());
        } catch (e) {
            /* 查不到 */
        }
        return null;
    }

    function findCharacterIndex(avatar) {
        const list = ctx().characters || [];
        return list.findIndex((ch) => ch && ch.avatar === avatar);
    }

    /**
     * 新建角色卡并绑定世界书。世界书要先存好，酒馆建卡时会把它嵌进卡里。
     * @returns {Promise<string>} 角色卡文件名（avatar）
     */
    async function createCharacter(opts) {
        const c = ctx();
        const fd = new FormData();
        fd.append('ch_name', opts.name);
        fd.append('description', opts.description || '');
        fd.append('personality', '');
        fd.append('scenario', opts.scenario || '');
        fd.append('first_mes', opts.firstMes || '');
        fd.append('mes_example', '');
        fd.append('creator_notes', opts.creatorNotes || '由小说导入改写模块生成');
        fd.append('system_prompt', '');
        fd.append('post_history_instructions', '');
        fd.append('tags', '小说导入');
        fd.append('creator', '');
        fd.append('character_version', '1.0');
        fd.append('talkativeness', '0.5');
        fd.append('fav', 'false');
        fd.append('world', opts.worldName || '');
        fd.append('depth_prompt_prompt', '');
        fd.append('depth_prompt_depth', '4');
        fd.append('depth_prompt_role', 'system');
        if (opts.avatarImage) fd.append('avatar', opts.avatarImage, 'avatar.png');
        const resp = await fetch('/api/characters/create', {
            method: 'POST',
            headers: c.getRequestHeaders({ omitContentType: true }),
            body: fd,
            cache: 'no-cache',
        });
        if (!resp.ok) throw new Error(`创建角色卡失败：HTTP ${resp.status}`);
        const avatar = (await resp.text()).trim();
        await c.getCharacters();
        return avatar;
    }

    /** 给已有的角色卡换头像（卡里的内容不动）。酒馆太旧没有这个接口时报错，由调用方提示手动换 */
    async function setCharacterAvatar(avatar, blob) {
        const c = ctx();
        const fd = new FormData();
        fd.append('avatar', blob, 'avatar.png');
        fd.append('avatar_url', avatar);
        const resp = await fetch('/api/characters/edit-avatar', { method: 'POST', headers: c.getRequestHeaders({ omitContentType: true }), body: fd, cache: 'no-cache' });
        if (!resp.ok) throw new Error(resp.status === 404 ? '这个版本的酒馆不支持直接换头像' : `HTTP ${resp.status}`);
        await c.getCharacters();
    }

    /** 角色卡头像的缩略图地址；卡不在了返回空 */
    function avatarThumb(avatar) {
        return avatar && findCharacterIndex(avatar) >= 0 ? `/thumbnail?type=avatar&file=${encodeURIComponent(avatar)}&t=${Date.now()}` : '';
    }

    /** 更新已有角色卡的简介和绑定的世界书（重新导入世界书时用） */
    async function updateCharacter(avatar, fields) {
        const c = ctx();
        const resp = await fetch('/api/characters/merge-attributes', {
            method: 'POST',
            headers: c.getRequestHeaders(),
            body: JSON.stringify({ avatar, ...fields }),
        });
        if (!resp.ok) throw new Error(`更新角色卡失败：HTTP ${resp.status}`);
        await c.getCharacters();
    }

    /** 把楼层写成聊天文件（新文件，不覆盖已有聊天） */
    async function saveChat(avatar, charName, fileName, chatArray) {
        const c = ctx();
        const resp = await fetch('/api/chats/save', {
            method: 'POST',
            headers: c.getRequestHeaders(),
            body: JSON.stringify({
                ch_name: charName,
                file_name: fileName,
                chat: chatArray,
                avatar_url: avatar,
                force: true,
            }),
        });
        if (!resp.ok) throw new Error(`保存聊天失败：HTTP ${resp.status}`);
        return fileName;
    }

    /** 列出一张角色卡的所有聊天（文件名不带 .jsonl），新的在前 */
    async function listChats(avatar) {
        const c = ctx();
        const resp = await fetch('/api/characters/chats', {
            method: 'POST',
            headers: c.getRequestHeaders(),
            body: JSON.stringify({ avatar_url: avatar }),
        });
        if (!resp.ok) throw new Error(`读取聊天列表失败：HTTP ${resp.status}`);
        const data = await resp.json();
        const list = Array.isArray(data) ? data : Object.values(data || {});
        return list
            .filter((x) => x && x.file_name)
            .map((x) => ({ name: String(x.file_name).replace(/\.jsonl$/i, ''), count: Number(x.chat_items) || 0, last: x.last_mes || '' }))
            .sort((a, b) => String(b.last).localeCompare(String(a.last)));
    }

    /** 读一张角色卡的某个聊天（整份，含第一行元数据） */
    async function getChat(avatar, charName, fileName) {
        const c = ctx();
        const resp = await fetch('/api/chats/get', {
            method: 'POST',
            headers: c.getRequestHeaders(),
            body: JSON.stringify({ ch_name: charName, file_name: String(fileName).replace(/\.jsonl$/i, ''), avatar_url: avatar }),
        });
        if (!resp.ok) throw new Error(`读取聊天失败：HTTP ${resp.status}`);
        const data = await resp.json();
        return Array.isArray(data) ? data : [];
    }

    /** 酒馆里的角色卡列表（搬插图时选旧卡用） */
    function listCharacters() {
        return (ctx().characters || []).filter((ch) => ch && ch.avatar).map((ch) => ({ avatar: ch.avatar, name: ch.name || ch.avatar }));
    }

    async function openChat(avatar, fileName) {
        const c = ctx();
        const idx = findCharacterIndex(avatar);
        if (idx < 0) throw new Error(`找不到角色卡 ${avatar}`);
        if (String(c.characterId) !== String(idx)) {
            await c.selectCharacterById(idx);
            await sleep(500);
        }
        if (ctx().getCurrentChatId() !== fileName) {
            await ctx().openCharacterChat(fileName);
            await sleep(500);
        }
    }

    // ============================================
    // 记忆表格
    // ============================================

    /**
     * 记忆表格插件有两个版本：原版（st-memory-enhancement）和 v2（st-memory-enhancement-v2），可以同时装。
     * 两者的设置、模板、楼层去重标记存在不同的键下，这里按「开着哪个」自动选：
     * 只开一个就用那个；两个都开时用 v2，重建表格期间临时关掉原版，免得两边各执行一遍。
     * v2 挂在 window.stMemoryEnhancementV2 上（老版本 v2 只挂 window.stMemoryEnhancement，带 isV2 标记）。
     */
    const MEMORY_PROFILES = {
        original: { id: 'original', label: '记忆表格（原版）', settings: 'muyoo_dataTable', templates: 'table_database_templates', matches: 'tableEditMatches', extFallback: true },
        v2: { id: 'v2', label: '记忆表格 v2', settings: 'muyoo_dataTable_v2', templates: 'table_database_templates_v2', matches: 'tableEditMatches_v2', extFallback: false },
    };

    const isTableApi = (p) => !!p && (typeof p.ext_getAllTables === 'function' || typeof p.ext_exportAllTablesAsJson === 'function');

    /** 已加载的插件：[{ ...profile, api }]，v2 在前 */
    function memoryPlugins() {
        const out = [];
        const legacy = root.stMemoryEnhancement;
        const v2 = isTableApi(root.stMemoryEnhancementV2) ? root.stMemoryEnhancementV2 : isTableApi(legacy) && legacy.isV2 ? legacy : null;
        const original = isTableApi(legacy) && !legacy.isV2 ? legacy : null;
        if (v2) {
            const keys = v2.storageKeys || {};
            out.push({
                ...MEMORY_PROFILES.v2,
                settings: keys.settings || MEMORY_PROFILES.v2.settings,
                templates: keys.templates || MEMORY_PROFILES.v2.templates,
                matches: keys.tableEditMatches || MEMORY_PROFILES.v2.matches,
                api: v2,
            });
        }
        if (original) out.push({ ...MEMORY_PROFILES.original, api: original });
        return out;
    }

    function settingsOf(profile) {
        if (!profile) return null;
        const c = ctx();
        const pu = c.powerUserSettings && c.powerUserSettings[profile.settings];
        const ext = profile.extFallback ? (c.extensionSettings || {})[profile.settings] : null;
        if (!pu && !ext) return null;
        return { ...(ext || {}), ...(pu || {}) };
    }

    const isEnabled = (profile) => (settingsOf(profile) || {}).isExtensionAble !== false;

    /**
     * 现在用哪个表格插件：开着的里面优先 v2；都关着时也按 v2 优先返回（让调用方报「插件处于关闭状态」）
     * @returns {{ id, label, settings, templates, matches, api, others: object[] } | null} others 是另外开着的版本
     */
    function memoryProfile() {
        const all = memoryPlugins();
        if (!all.length) return null;
        const enabled = all.filter(isEnabled);
        const chosen = enabled[0] || all[0];
        return { ...chosen, others: enabled.filter((p) => p.id !== chosen.id) };
    }

    /** 给界面看：{ id, label, both } 或 null */
    function memoryMode() {
        const p = memoryProfile();
        return p ? { id: p.id, label: p.label, both: p.others.length > 0 } : null;
    }

    function memoryPlugin() {
        const p = memoryProfile();
        return p ? p.api : null;
    }

    /**
     * 插件读设置的顺序：先 power_user 下的设置（新版存这里），原版再看 extension_settings（老版本），
     * 都没有才用插件默认值。改设置也写到 power_user 那份，插件才认。
     */
    function memorySettings(profile = memoryProfile()) {
        return settingsOf(profile);
    }

    function setMemorySetting(key, value, profile = memoryProfile()) {
        if (!profile) return;
        const c = ctx();
        const pu = c.powerUserSettings;
        if (pu) {
            if (!pu[profile.settings]) pu[profile.settings] = {};
            // 原来没设过的改回去时直接删掉，插件才会接着用默认值
            if (value === undefined) delete pu[profile.settings][key];
            else pu[profile.settings][key] = value;
        }
        const ext = profile.extFallback ? (c.extensionSettings || {})[profile.settings] : null;
        if (ext && key in ext && value !== undefined) ext[key] = value;
    }

    /** 插件当前启用的表（名字和列），用来确认模板对得上 */
    function readPluginTables() {
        const p = memoryPlugin();
        if (!p) return null;
        try {
            return p.ext_getAllTables() || [];
        } catch (e) {
            // 部分插件版本的 ext_getAllTables 调用了不存在的 getBody，改用导出接口：content 每行第一格是行号格
            try {
                return Object.values(p.ext_exportAllTablesAsJson() || {}).map((t) => ({
                    name: t.name,
                    data: (t.content || []).map((row) => row.slice(1)),
                }));
            } catch (e2) {
                return null;
            }
        }
    }

    /**
     * 插件里每张表的填写说明（note / 初始化、插入、更新、删除的触发条件）。
     * 新版插件存在 power_user.table_database_templates[].cellHistory 的 sheet_origin 里（v2 是 table_database_templates_v2），
     * 旧版存在 extension_settings.muyoo_dataTable.tableStructure 里。按表名返回。
     */
    function readPluginTemplateNotes() {
        const out = {};
        const pick = (d) => ({
            note: d.note || '',
            initNode: d.initNode || '',
            insertNode: d.insertNode || '',
            updateNode: d.updateNode || '',
            deleteNode: d.deleteNode || '',
        });
        try {
            const old = (memorySettings() || {}).tableStructure;
            if (Array.isArray(old)) for (const t of old) if (t && t.tableName) out[t.tableName] = pick(t);
        } catch (e) {
            /* 没有旧版设置 */
        }
        try {
            const profile = memoryProfile();
            const tpls = (ctx().powerUserSettings || {})[profile ? profile.templates : 'table_database_templates'];
            if (Array.isArray(tpls)) {
                for (const t of tpls) {
                    const origin = (t && Array.isArray(t.cellHistory) ? t.cellHistory : []).find((h) => h && h.type === 'sheet_origin');
                    if (t && t.name && origin && origin.data) out[t.name] = pick(origin.data);
                }
            }
        } catch (e) {
            /* 没有新版模板 */
        }
        return out;
    }

    /** 插件设置里的「消息模板」（给 AI 说明怎么用表格、怎么改表格的那段，带 {{tableData}}） */
    function readMessageTemplate() {
        const s = memorySettings();
        if (s && typeof s.message_template === 'string' && s.message_template.trim()) return s.message_template;
        // 没改过模板时插件用的是默认值，没存进设置；插件设置面板里的输入框里有
        const el = typeof document !== 'undefined' && document.querySelector('#dataTable_message_template');
        return (el && el.value) || '';
    }

    /**
     * 酒馆现在开着的世界书：全局选中的、当前角色绑定的（含附加的）、聊天绑定的、人设绑定的。
     * 返回 [{name, source}]，同名只留一个。
     */
    async function listActiveWorldbooks() {
        const c = ctx();
        const out = [];
        const add = (name, source) => {
            const n = typeof name === 'string' ? name.trim() : '';
            if (n && !out.some((x) => x.name === n)) out.push({ name: n, source });
        };
        let wi = null;
        try {
            wi = await import('/scripts/world-info.js');
        } catch (e) {
            /* 拿不到模块就只看上下文 */
        }
        const globalList = (wi && wi.selected_world_info) || c.selected_world_info || root.selected_world_info || [];
        for (const n of Array.isArray(globalList) ? globalList : []) add(n, '全局');
        const ch = c.characterId !== undefined && c.characters ? c.characters[c.characterId] : null;
        if (ch) {
            add(ch.data && ch.data.extensions && ch.data.extensions.world, '角色');
            const file = String(ch.avatar || '').replace(/\.[^.]+$/, '');
            const extra = wi && wi.world_info && Array.isArray(wi.world_info.charLore) ? wi.world_info.charLore.find((x) => x.name === file) : null;
            for (const n of (extra && extra.extraBooks) || []) add(n, '角色');
        }
        const meta = c.chatMetadata || c.chat_metadata || {};
        add(meta.world_info, '聊天');
        add(c.powerUserSettings && c.powerUserSettings.persona_description_lorebook, '人设');
        return out;
    }

    /** 读一本世界书的条目（世界书文件里的 entries 对象） */
    /** 和 loadWorldbookEntries 一样，但读不到时返回 null（接续导入要分清「空世界书」和「没读到」） */
    async function loadWorldbookEntriesStrict(name) {
        const c = ctx();
        let data = null;
        if (typeof c.loadWorldInfo === 'function') data = await c.loadWorldInfo(name);
        else {
            const resp = await fetch('/api/worldinfo/get', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ name }) });
            if (!resp.ok) return null;
            data = await resp.json();
        }
        return data && typeof data === 'object' ? data.entries || {} : null;
    }

    async function loadWorldbookEntries(name) {
        const c = ctx();
        let data = null;
        if (typeof c.loadWorldInfo === 'function') data = await c.loadWorldInfo(name);
        else {
            const resp = await fetch('/api/worldinfo/get', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ name }) });
            if (resp.ok) data = await resp.json();
        }
        return (data && data.entries) || {};
    }

    /** 上传一张图到 user/images/<角色名>/，返回酒馆里的路径 */
    async function uploadImage(chName, filename, base64, format) {
        const c = ctx();
        const resp = await fetch('/api/images/upload', {
            method: 'POST',
            headers: c.getRequestHeaders(),
            body: JSON.stringify({ image: base64, format, ch_name: chName, filename }),
        });
        if (!resp.ok) throw new Error(`上传插图失败：HTTP ${resp.status}`);
        const j = await resp.json();
        return j.path;
    }

    /** 模板表名、列数和插件里的是否一致；不一致时行号会错位 */
    function checkTemplate(expected) {
        const live = readPluginTables();
        if (!live) return { ok: false, reason: '没有检测到记忆表格插件（原版或 v2）' };
        if (!live.length) return { ok: true, unknown: true };
        const problems = [];
        if (live.length !== expected.length) problems.push(`插件里启用了 ${live.length} 张表，模板里是 ${expected.length} 张`);
        expected.forEach((t, i) => {
            const l = live[i];
            if (!l) return;
            if (l.name !== t.name) problems.push(`第 ${i} 张表：插件里是「${l.name}」，模板里是「${t.name}」`);
            else if ((l.data[0] || []).length !== t.data[0].length) problems.push(`「${t.name}」列数不一致`);
        });
        return { ok: problems.length === 0, problems };
    }

    // 插件执行 <tableEdit> 前酒馆会替换宏，所以 {{user}} 在插件里是 user 的名字
    function normCell(v) {
        const c = ctx();
        return String(v ?? '')
            .replace(/\{\{user\}\}/gi, c.name1 || '')
            .replace(/\{\{char\}\}/gi, c.name2 || '')
            .trim();
    }

    /** 逐表比较插件里的结果和本模块逐层模拟的结果 */
    function compareTables(expected, live) {
        const diffs = [];
        for (const t of expected) {
            const l = (live || []).find((x) => x.name === t.name);
            if (!l) {
                diffs.push({ table: t.name, reason: '插件里没有这张表' });
                continue;
            }
            const a = t.data.slice(1);
            const b = (l.data || []).slice(1);
            if (a.length !== b.length) {
                diffs.push({ table: t.name, reason: `行数不同：应为 ${a.length}，插件里是 ${b.length}` });
                continue;
            }
            for (let r = 0; r < a.length; r++) {
                const ra = a[r].map(normCell);
                const rb = (b[r] || []).map(normCell);
                const bad = ra.findIndex((v, k) => v !== (rb[k] ?? ''));
                if (bad >= 0) {
                    diffs.push({ table: t.name, reason: `第 ${r + 1} 行第 ${bad + 1} 列：应为「${ra[bad]}」，插件里是「${rb[bad] ?? ''}」` });
                    break;
                }
            }
        }
        return diffs;
    }

    /**
     * 让插件从第一层开始按顺序执行每层的 <tableEdit>。
     * 插件只在「消息被编辑」时执行旧楼层的表格指令，而且是基于上一层的表格，
     * 所以必须从前往后一层一层触发，并等每一层处理完。
     */
    async function rebuildTables(opts = {}) {
        const c = ctx();
        const profile = memoryProfile();
        if (!profile) throw new Error('没有检测到记忆表格插件（原版或 v2），无法重建表格');
        const ms = memorySettings(profile);
        if (ms && ms.isExtensionAble === false) throw new Error(`${profile.label}处于关闭状态，请先在插件设置里开启`);
        // 分步填表模式下插件会忽略消息编辑事件，重建期间临时关掉，结束后恢复；
        // 另一个版本也开着时临时关掉它，免得两边各执行一遍（原版还会白存一份每层快照）
        const restore = [];
        const change = (p, k, v) => {
            const cur = (memorySettings(p) || {})[k];
            if (cur === v) return;
            const had = Object.prototype.hasOwnProperty.call((c.powerUserSettings || {})[p.settings] || {}, k);
            restore.push([p, k, cur, had]);
            setMemorySetting(k, v, p);
        };
        change(profile, 'step_by_step', false);
        change(profile, 'isAiWriteTable', true);
        // v2 的大总结由它自己的程序管：最新一层里对大总结表的插入、对事件历史的删除它当成 AI 乱写的，不执行。
        // 重建到最后一层时正好是「最新一层」，那层写的大总结会丢、该删的事件还留着，接着它又自己发请求再总结一遍。
        // 重建期间临时关掉它的自动大总结（原版没有这项，不用管），这些指令才会照着执行；结束后恢复
        if (profile.id === 'v2') change(profile, 'v2_summary_enabled', false);
        for (const other of profile.others) change(other, 'isExtensionAble', false);
        if (opts.onMode) opts.onMode({ id: profile.id, label: profile.label, paused: profile.others.map((p) => p.label) });
        // 插件每执行一层都会 console.log 整个聊天和全部表格；开着开发者工具时这些对象不会被回收，
        // 上千层时内存一路涨到页面崩溃。重建期间先把普通日志静音，结束后恢复
        const quiet = opts.quietConsole !== false && root.console;
        const saved = quiet ? { log: root.console.log, info: root.console.info, debug: root.console.debug } : null;
        if (quiet) root.console.log = root.console.info = root.console.debug = () => {};
        try {
            const chat = c.chat;
            // opts.until：只重建前面这些层（接续导入时只重建小说层，玩出来的层交给记忆表格 v2 的剧情接回）
            const total = Number.isInteger(opts.until) ? Math.min(opts.until, chat.length) : chat.length;
            // opts.from：从这一层开始（接续导入退回从头重放时，第二遍只跑玩出来的层）
            for (let i = Number.isInteger(opts.from) ? Math.max(0, opts.from) : 0; i < total; i++) {
                if (opts.shouldStop && opts.shouldStop()) throw new Error('已停止');
                if (chat[i].is_user) continue;
                // 清掉插件的去重标记（原版和 v2 的都清），确保这一层会被重新执行
                delete chat[i].tableEditMatches;
                delete chat[i][profile.matches];
                // 最后一层前让插件把上一次的画面画完：它正在画时会丢掉新的刷新，表格页就停在旧的样子（要切换角色卡才正常）
                if (i === total - 1) await sleep(0);
                await c.eventSource.emit(c.eventTypes.MESSAGE_EDITED, i);
                if (opts.onProgress) opts.onProgress(i + 1, total);
                if (i % 20 === 19) await sleep(0);
            }
            await c.saveChat();
        } finally {
            if (saved) Object.assign(root.console, saved);
            for (const [p, k, v, had] of restore.reverse()) {
                // 原来 power_user 里没有这项的删掉，插件接着用默认值或老版本 extension_settings 里的值
                setMemorySetting(k, had ? v : undefined, p);
                const ext = p.extFallback ? (c.extensionSettings || {})[p.settings] : null;
                if (!had && ext && k in ext) ext[k] = v;
            }
            if (restore.length && typeof c.saveSettingsDebounced === 'function') c.saveSettingsDebounced();
        }
        const live = readPluginTables();
        const diffs = opts.expected ? compareTables(opts.expected, live) : [];
        return { live, diffs, ok: diffs.length === 0 };
    }

    // ============================================
    // 用户人设
    // ============================================

    /** 把主角人设写进当前用户人设的描述（会覆盖原描述，调用前要让用户确认） */
    async function writePersonaDescription(description) {
        const c = ctx();
        const pu = c.powerUserSettings;
        if (!pu) throw new Error('找不到用户人设设置');
        let avatar = '';
        try {
            const mod = await import('/scripts/personas.js');
            avatar = mod.user_avatar || '';
        } catch (e) {
            /* 拿不到当前头像就只改全局描述 */
        }
        pu.persona_description = description;
        if (avatar) {
            pu.persona_descriptions = pu.persona_descriptions || {};
            pu.persona_descriptions[avatar] = { ...(pu.persona_descriptions[avatar] || {}), description };
        }
        const desc = root.document && root.document.getElementById('persona_description');
        if (desc) desc.value = description;
        c.saveSettingsDebounced();
        return avatar;
    }

    /** 酒馆当前用户名：先读 name1，读不到再让酒馆自己展开 {{user}}，再不行看全局变量 */
    function currentUserName() {
        const ok = (v) => (typeof v === 'string' && v.trim() && !/\{\{\s*user\s*\}\}/i.test(v) ? v.trim() : '');
        let c = null;
        try {
            c = ctx();
        } catch (e) {
            c = null;
        }
        const tries = [
            () => c && c.name1,
            () => c && typeof c.substituteParams === 'function' && c.substituteParams('{{user}}'),
            () => root.name1,
            () => c && c.powerUserSettings && c.powerUserSettings.personas && c.powerUserSettings.personas[c.powerUserSettings.default_persona || ''],
        ];
        for (const t of tries) {
            try {
                const v = ok(t());
                if (v) return v;
            } catch (e) {
                /* 换下一个 */
            }
        }
        return '';
    }

    /**
     * 一键导入：存世界书 → 建卡绑世界书 → 写聊天 → 打开 → 重建表格 → 核对。
     * @param {object} p {cardName, worldName, worldbook, description, scenario, chatArray, expectedTables, onStep, onProgress}
     */
    /** 关掉当前打开的聊天：开着旧聊天导入时，酒馆/插件切聊天的过程中会把旧聊天前几层的内容写进新聊天 */
    async function closeCurrentChat() {
        const c = ctx();
        try {
            if (!c.getCurrentChatId || !c.getCurrentChatId()) return false;
            if (typeof c.closeCurrentChat === 'function') await c.closeCurrentChat();
            else if (typeof c.executeSlashCommandsWithOptions === 'function') await c.executeSlashCommandsWithOptions('/closechat');
            else if (typeof c.executeSlashCommands === 'function') await c.executeSlashCommands('/closechat');
            else return false;
            await sleep(500);
            return true;
        } catch (e) {
            return false;
        }
    }

    /**
     * 打开后核对楼层：和要写的不一样的层（被旧聊天的内容盖掉了）改回来并保存。
     * <tableEdit> 之后的部分不比（记忆插件会改写它）。返回改回来的层号（从 0 数）。
     */
    async function verifyFloors(chatArray) {
        const c = ctx();
        const live = c.chat || [];
        const want = (chatArray || []).slice(1);
        const head = (t) => String(t || '').split('<tableEdit>')[0].trim();
        const fixed = [];
        want.forEach((m, k) => {
            const cur = live[k];
            if (!cur || cur.is_user || head(cur.mes) === head(m.mes)) return;
            const tail = String(cur.mes || '').includes('<tableEdit>') ? '<tableEdit>' + String(cur.mes).split('<tableEdit>').slice(1).join('<tableEdit>') : '';
            const own = String(m.mes || '').includes('<tableEdit>');
            cur.mes = own ? m.mes : head(m.mes) + (tail ? '\n' + tail : '');
            if (Array.isArray(cur.swipes)) cur.swipes[cur.swipe_id || 0] = cur.mes;
            if (m.extra) cur.extra = { ...(cur.extra || {}), ...m.extra };
            fixed.push(k);
        });
        if (fixed.length) {
            if (typeof c.saveChat === 'function') await c.saveChat();
            if (typeof c.reloadCurrentChat === 'function') await c.reloadCurrentChat();
        }
        return fixed;
    }

    const RESUME_KEY = 'novel_importer_resume';

    /** 聊天头里启用的表：[{ name, cols }]，按顺序（cols 不算行号列） */
    function sheetSignature(sheets) {
        return (Array.isArray(sheets) ? sheets : [])
            .filter((sh) => sh && sh.enable !== false)
            .map((sh) => ({ name: String(sh.name || ''), cols: Math.max(0, ((sh.hashSheet && sh.hashSheet[0]) || []).length - 1) }));
    }

    /** 旧聊天的表格定义和这本小说的表格模板对不对得上（表名、顺序、列数）；对不上返回原因 */
    function sheetsMismatch(oldSheets, expected) {
        const sig = sheetSignature(oldSheets);
        const want = (expected || []).map((t) => ({ name: t.name, cols: ((t.data && t.data[0]) || []).length }));
        if (sig.length !== want.length) return `旧聊天里启用了 ${sig.length} 张表，这本小说的模板是 ${want.length} 张`;
        for (let k = 0; k < want.length; k++) {
            if (sig[k].name !== want[k].name) return `第 ${k} 张表：旧聊天里是「${sig[k].name}」，模板里是「${want[k].name}」`;
            if (sig[k].cols !== want[k].cols) return `「${want[k].name}」列数不一样（旧聊天 ${sig[k].cols} 列，模板 ${want[k].cols} 列）`;
        }
        return '';
    }

    /**
     * 接续导入写文件前：处理玩出来的楼层上的旧表格快照。返回 mode：
     * - 'v2'：开着记忆表格 v2.51 以上、旧聊天有 v2 的表格、和模板对得上：沿用旧聊天的表格定义（同一套 uid），
     *   调 v2 的 branchMerge.prepare 复制格子、偏移楼号、留接回标记（标了 driver，打开时它不弹窗，等这边重建完小说层再接）
     * - 'replay'：去掉玩出来的楼层上的快照和旧表格定义，分两遍重建：先小说层（核对），再玩出来的层的 <tableEdit>（行号可能错位，分步填表的改动会丢）
     * - 'none'：这次不重建表格：玩出来的层保留旧表格，小说层没有表格
     * @param {Array} chatArray 聊天文件（会被就地修改）
     * @param {object} r { oldChat, sourceStart, mergedStart, count, chatName }
     * @param {Array|null} expected 这本小说的表格（不重建表格时为 null）
     */
    function prepareResume(chatArray, r, expected) {
        const notes = [];
        const meta = (chatArray[0] && chatArray[0].chat_metadata) || {};
        const msgs = chatArray.slice(1);
        // 本插件自己的接续标记：之后在这个聊天里点「只在当前聊天重建表格」时知道怎么重建
        const own = (mode) => {
            meta[RESUME_KEY] = { mode, mergedStart: r.mergedStart, count: r.count, charOpsClean: 1 };
            return mode;
        };
        if (!expected) {
            notes.push('这次不重建表格：玩出来的楼层保留旧聊天的表格，小说层没有表格');
            delete meta.memory_enhancement_v2_branch_merge;
            return { mode: own('none'), notes };
        }
        const profile = memoryProfile();
        const api = profile && profile.id === 'v2' ? profile.api : null;
        const keys = (api && api.storageKeys) || {};
        const sheetsKey = keys.chatSheets || 'sheets_v2';
        const old = Array.isArray(r.oldChat) ? r.oldChat : [];
        const hasHead = old.length && old[0] && !('mes' in old[0]);
        const oldMeta = (hasHead && old[0].chat_metadata) || {};
        const oldMsgs = hasHead ? old.slice(1) : old;
        const bm = api && api.branchMerge;
        const fresh = !!bm && typeof bm.prepare === 'function' && typeof bm.autoReplay === 'function';
        const oldSheets = oldMeta[sheetsKey];
        const hasSheets = Array.isArray(oldSheets) && oldSheets.length > 0;
        const mismatch = hasSheets ? sheetsMismatch(oldSheets, expected) : '';
        if (fresh && hasSheets && !mismatch) {
            const res = bm.prepare(
                { metadata: meta, messages: msgs },
                {
                    sourceMetadata: oldMeta,
                    sourceMessages: oldMsgs,
                    branchPoint: Math.min(r.sourceStart, r.mergedStart) - 1,
                    sourceStart: r.sourceStart,
                    mergedStart: r.mergedStart,
                    count: r.count,
                    sourceChatName: r.chatName || null,
                },
            );
            const marker = meta[keys.branchMerge || 'memory_enhancement_v2_branch_merge'];
            if (res && res.ok && marker) {
                marker.driver = 'novel-importer';
                // 旧聊天的小说层没有表格快照（当时没建表）：重放的起点当成空表，不然会拿新小说层的表格当旧的比，删掉新行
                if (!marker.basePrev) marker.basePrev = Object.fromEntries(oldSheets.filter((sh) => sh && sh.uid && sh.hashSheet && sh.hashSheet[0]).map((sh) => [sh.uid, [[...sh.hashSheet[0]]]]));
                return { mode: own('v2'), notes };
            }
            notes.push(`记忆表格 v2 没接上旧表格（${((res && res.notes) || []).join('；') || '没有返回结果'}），改成从头重放玩出来的层的填表指令`);
        } else if (mismatch) {
            notes.push(`旧聊天里的表格和这本小说现在的模板对不上（${mismatch}）：玩出来的层的表格改成按现在的模板从头重放填表指令（行号可能错位）`);
        } else if (profile && profile.id === 'v2') {
            notes.push(!fresh ? '记忆表格 v2 版本太老（要 v2.51 以上）：玩出来的层的表格改成从头重放填表指令（行号可能错位，分步填表的改动会丢）' : '旧聊天里没有记忆表格 v2 的表格：玩出来的层的表格改成从头重放填表指令');
        } else if (profile) {
            notes.push(`${profile.label}不支持逐层接回：玩出来的层的表格改成从头重放填表指令（行号可能错位，分步填表的改动、大总结的楼层和资料卡记录会丢）`);
        }
        // 从头重放：去掉旧表格定义和玩出来的楼层上的快照、去重标记，插件按模板建表、逐层执行
        for (const k of ['sheets', 'sheets_v2', sheetsKey, 'memory_enhancement_v2_branch_merge']) delete meta[k];
        for (let i = r.mergedStart; i < msgs.length; i++) {
            const m = msgs[i];
            if (!m) continue;
            for (const k of ['hash_sheets', 'hash_sheets_v2', 'dataTable', 'tableEditMatches', 'tableEditMatches_v2', 'two_step_links_v2', 'two_step_waiting_v2']) delete m[k];
        }
        return { mode: own('replay'), notes };
    }

    /** 某一层的表格（记忆表格 v2 的 branchMerge.tablesAt；读不到返回 null） */
    function tablesAtFloor(i) {
        const profile = memoryProfile();
        const bm = profile && profile.api && profile.api.branchMerge;
        if (!bm || typeof bm.tablesAt !== 'function') return null;
        try {
            return bm.tablesAt(i) || null;
        } catch (e) {
            return null;
        }
    }

    /** 当前聊天是接续导入生成的、玩出来的层的表格还没接上：{ mergedStart, count } 或 null */
    function resumePending() {
        const profile = memoryProfile();
        const keys = (profile && profile.api && profile.api.storageKeys) || {};
        const meta = (ctx().chatMetadata || {})[keys.branchMerge || 'memory_enhancement_v2_branch_merge'];
        return meta && meta.status === 'pending' && meta.driver === 'novel-importer' ? { mergedStart: meta.mergedStart, count: meta.count } : null;
    }

    /** 当前聊天是接续导入生成的：{ mode, mergedStart, count }（mode 是 v2 / replay / none）或 null */
    function resumeInfo() {
        const m = (ctx().chatMetadata || {})[RESUME_KEY];
        return m && Number.isInteger(m.mergedStart) ? { mode: m.mode, mergedStart: m.mergedStart, count: m.count } : null;
    }

    /**
     * 退回从头重放的接续聊天里重建表格：先只跑小说层，核对小说最后一层，再跑玩出来的层。
     * 打开聊天时插件会在最新一层（玩出来的）写一份按模板建的空快照，核对前先去掉玩出来的层上的快照，第二遍会重新写
     */
    async function rebuildReplayTables(expected, mergedStart, opts = {}) {
        const base = await rebuildTables({ onProgress: opts.onProgress, onMode: opts.onMode, shouldStop: opts.shouldStop, until: mergedStart });
        const profile = memoryProfile();
        const chat = ctx().chat || [];
        const keys = profile && profile.id === 'v2' ? ['hash_sheets_v2', (profile.api.storageKeys || {}).pieceHash || 'hash_sheets_v2'] : ['hash_sheets'];
        for (let i = mergedStart; i < chat.length; i++) if (chat[i]) for (const k of keys) delete chat[i][k];
        const live = tablesAtFloor(mergedStart - 1) || readPluginTables();
        const diffs = !expected ? [] : live ? compareTables(expected, live) : [{ table: '全部', reason: '读不到小说最后一层的表格，没法核对' }];
        if (opts.onStep) opts.onStep('从头重放玩出来的楼层的填表指令');
        await rebuildTables({ onProgress: opts.onProgress, onMode: opts.onMode, shouldStop: opts.shouldStop, from: mergedStart });
        return { live: live || base.live, diffs, ok: diffs.length === 0 };
    }

    /** 当前聊天是接续导入生成的、玩出来的层的表格已经接好了 */
    function resumeDone() {
        const profile = memoryProfile();
        const keys = (profile && profile.api && profile.api.storageKeys) || {};
        const meta = (ctx().chatMetadata || {})[keys.branchMerge || 'memory_enhancement_v2_branch_merge'];
        return !!(meta && meta.status === 'done' && meta.driver === 'novel-importer');
    }

    /**
     * 接续导入的聊天里重建表格：只重建小说层（到 mergedStart 为止），核对小说最后一层，再让 v2 逐层接玩出来的层。
     * @returns {{ tables: {live, diffs, ok}, merge }}
     */
    async function rebuildResumeTables(expected, opts = {}) {
        const pending = resumePending();
        if (!pending) throw new Error('当前聊天不是待接上表格的接续导入聊天');
        const until = pending.mergedStart;
        const base = await rebuildTables({ expected: null, until, onProgress: opts.onProgress, onMode: opts.onMode, shouldStop: opts.shouldStop });
        // 小说层后面还有玩出来的层，核对只比小说最后一层
        const atNovel = tablesAtFloor(until - 1);
        const diffs = !expected ? [] : atNovel ? compareTables(expected, atNovel) : [{ table: '全部', reason: '读不到小说最后一层的表格，没法核对' }];
        const tables = { live: atNovel || base.live, diffs, ok: diffs.length === 0 };
        if (opts.onStep) opts.onStep('把玩出来的楼层逐层接上表格');
        const merge = await finishResumeTables();
        return { tables, merge };
    }

    /** 小说层重建完后：让 v2 按默认确认逐层重放玩出来的层 */
    async function finishResumeTables() {
        const profile = memoryProfile();
        const bm = profile && profile.api && profile.api.branchMerge;
        if (!bm || typeof bm.autoReplay !== 'function') throw new Error('记忆表格 v2 没有剧情接回');
        const r = await bm.autoReplay();
        const line = (x) => `第 ${x.floor} 层「${x.sheet}」${x.text}`;
        const patches = r.patches || [];
        return {
            stats: r.stats || {},
            // v2.51 把「认不出是哪一行的改动」（kind: info）也放在 skipped 里，那些不是跳过的指令，分开报
            skipped: (r.skipped || []).filter((x) => x.kind !== 'info').map(line),
            lost: [...(r.lost || []), ...(r.skipped || []).filter((x) => x.kind === 'info')].map(line),
            patched: patches.filter((x) => x.applied).length,
            // 按默认要补但没找到位置的；默认不补的（AI 指令在新表格上结果不同的地方）
            notApplied: patches.filter((x) => x.on && !x.applied).map(line),
            notOn: patches.filter((x) => !x.on).map(line),
        };
    }

    async function importAll(p) {
        const step = p.onStep || (() => {});
        if (await closeCurrentChat()) step('先关掉当前打开的聊天');
        step('保存世界书');
        await saveWorldbook(p.worldName, p.worldbook);
        // 世界书一存好就告诉界面：这个名字的世界书从现在起是这本小说的，下次导入不用再问会不会盖掉别人的
        if (p.onWorld) p.onWorld(p.worldName);
        let avatar = p.avatar;
        let avatarSet = false;
        let avatarError = '';
        if (avatar && findCharacterIndex(avatar) >= 0) {
            step('更新角色卡');
            await updateCharacter(avatar, {
                description: p.description || '',
                scenario: p.scenario || '',
                data: { description: p.description || '', scenario: p.scenario || '', extensions: { world: p.worldName } },
            });
            // 头像换不成不算导入失败：单独报，卡和聊天照常写
            if (p.avatarImage) {
                step('换角色卡头像');
                try {
                    await setCharacterAvatar(avatar, p.avatarImage);
                    avatarSet = true;
                } catch (e) {
                    avatarError = String((e && e.message) || e);
                }
            }
        } else {
            step('创建角色卡');
            avatar = await createCharacter({ name: p.cardName, description: p.description, scenario: p.scenario, worldName: p.worldName, avatarImage: p.avatarImage });
            avatarSet = !!p.avatarImage;
        }
        // 角色卡一建好就告诉界面记下来：后面哪一步失败了，重试时更新这张卡，不会再建一张重复的
        if (p.onCard) p.onCard(avatar);
        const fileName = p.chatFileName || `${p.cardName} - ${p.resume ? '接续' : '导入'} ${humanDate(new Date())}`;
        const wantTables = p.rebuildTables !== false && p.expectedTables && p.expectedTables.length ? p.expectedTables : null;
        const resume = p.resume ? prepareResume(p.chatArray, p.resume, wantTables) : null;
        if (resume) resume.notes.forEach((n) => step(n));
        step('写入聊天');
        await saveChat(avatar, p.cardName, fileName, p.chatArray);
        step('打开聊天');
        // 先把角色卡的当前聊天指向导入的聊天，选中角色时就不会再自动新建一个空聊天
        await updateCharacter(avatar, { chat: fileName });
        await openChat(avatar, fileName);
        const fixed = await verifyFloors(p.chatArray).catch(() => []);
        if (fixed.length) step(`第 ${fixed.map((k) => '#' + k).join('、')} 楼被旧聊天的内容盖掉了，已改回来`);
        let tables = null;
        let tableError = '';
        let merge = null;
        if (p.rebuildTables !== false && p.expectedTables && p.expectedTables.length) {
            step(resume && resume.mode === 'v2' ? '重建小说层的记忆表格' : '重建记忆表格');
            // 走到这里角色卡、世界书、聊天都已经写进酒馆了：表格这步出错不算整个导入失败，单独报
            try {
                const tpl = checkTemplate(p.expectedTables);
                if (!tpl.ok && !tpl.unknown) throw new Error((resume && resume.mode === 'v2' ? '旧聊天里的记忆表格和这本小说的模板对不上：' : '记忆表格模板对不上：') + (tpl.reason || tpl.problems.join('；')));
                const opts = { onProgress: p.onProgress, onMode: p.onMode, shouldStop: p.shouldStop };
                if (resume && resume.mode === 'v2') {
                    const r = await rebuildResumeTables(p.expectedTables, { ...opts, onStep: step });
                    tables = r.tables;
                    merge = r.merge;
                } else if (resume && resume.mode === 'replay') {
                    tables = await rebuildReplayTables(p.expectedTables, p.resume.mergedStart, { ...opts, onStep: step });
                } else tables = await rebuildTables({ ...opts, expected: p.expectedTables });
            } catch (e) {
                tableError = String((e && e.message) || e);
                if (resumePending()) tableError += '。解决后点「只在当前聊天重建表格」，会先重建小说层再接玩出来的层';
            }
        }
        return { avatar, fileName, tables, tableError, avatarSet, avatarError, resume: resume ? { mode: resume.mode, notes: resume.notes } : null, merge };
    }

    root.NovelImporterST = {
        listChats,
        getChat,
        listCharacters,
        ctx,
        saveWorldbook,
        listActiveWorldbooks,
        loadWorldbookEntries,
        loadWorldbookEntriesStrict,
        listWorldbookNames,
        createCharacter,
        updateCharacter,
        setCharacterAvatar,
        avatarThumb,
        saveChat,
        openChat,
        readPluginTables,
        readPluginTemplateNotes,
        readMessageTemplate,
        uploadImage,
        checkTemplate,
        compareTables,
        rebuildTables,
        writePersonaDescription,
        currentUserName,
        memorySettings,
        memoryMode,
        importAll,
        resumePending,
        resumeDone,
        resumeInfo,
        rebuildReplayTables,
        rebuildResumeTables,
        __test: { prepareResume },
        verifyFloors,
    };
})(typeof window !== 'undefined' ? window : globalThis);
