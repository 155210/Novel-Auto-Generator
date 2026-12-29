import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// 接续导入：新版小说层 + 旧聊天里玩出来的楼层；世界书合并；表格交给记忆表格 v2 的剧情接回
function loadCore() {
    const src = readFileSync(new URL('../../novelImporter/core.js', import.meta.url), 'utf8');
    // eslint-disable-next-line no-eval
    (0, eval)(src);
    return globalThis.NovelImporterCore;
}
const C = loadCore();
const BRIDGE = readFileSync(new URL('../../novelImporter/stBridge.js', import.meta.url), 'utf8');

const novel = (mes, layer) => ({ name: '书', is_user: false, mes, extra: { novel_importer: { layer, divergence: false } } });
const oldChat = () => [
    { user_name: 'fary', character_name: '书', chat_metadata: { note_prompt: '作者注释', variables: { a: 1 }, sheets_v2: [{ uid: 'sheet_x', name: '角色', enable: true, hashSheet: [['h0', 'h1']] }], integrity: 'old-id', memory_enhancement_v2_summary: { summaryFloors: [4] }, memory_enhancement_v2_character_card: { notes: { 林雪: '旧备注' } } } },
    novel('旧第一层', 0),
    novel('旧第二层', 1),
    { is_user: true, mes: '我去找林雪', name: 'fary' },
    { is_user: false, mes: '林雪回头', name: '书', hash_sheets_v2: { sheet_x: [['h']] }, extra: { bbiImage: { 0: {} } } },
    { is_user: true, mes: '继续', name: 'fary' },
    { is_user: false, mes: '后来', name: '书', swipes: ['后来', '另一版'], swipe_id: 0 },
];

describe('接续导入：认出玩出来的楼层', () => {
    it('最后一条小说层之后的都是玩出来的，和层数无关', () => {
        const sp = C.splitResumeChat(oldChat());
        expect(sp.ok).toBe(true);
        expect(sp.lastNovel).toBe(1);
        expect(sp.novelCount).toBe(2);
        expect(sp.played.map((m) => m.mes)).toEqual(['我去找林雪', '林雪回头', '继续', '后来']);
        expect(sp.strays).toBe(0);
    });

    it('小说层中间插进来的楼层算 strays（接续时丢掉）', () => {
        const chat = oldChat();
        chat.splice(2, 0, { is_user: true, mes: '插话' });
        const sp = C.splitResumeChat(chat);
        expect(sp.strays).toBe(1);
        expect(sp.lastNovel).toBe(2);
    });

    it('不是本插件导入的、没玩过的，给出原因', () => {
        expect(C.splitResumeChat([{ chat_metadata: {} }, { is_user: false, mes: 'x' }]).ok).toBe(false);
        expect(C.splitResumeChat(oldChat().slice(0, 3)).reason).toContain('没有玩出来的楼层');
    });

    it('拼新聊天：新版小说层在前（层数变了也行），玩出来的原样接上，聊天头沿用旧的、去掉按楼层算的', () => {
        const fresh = C.buildChatArray([{ mes: '新第一层', layer: 0 }, { mes: '新第二层', layer: 1 }, { mes: '新第三层', layer: 2 }], { charName: '书', userName: 'fary' });
        fresh[0].chat_metadata.memory_enhancement_v2_character_card = { avatars: { 林雪: 'data:image/png;base64,x' } };
        const old = oldChat();
        const r = C.buildResumeChat(fresh, old);
        expect(r.ok).toBe(true);
        expect(r.sourceStart).toBe(2);
        expect(r.mergedStart).toBe(3);
        expect(r.count).toBe(4);
        expect(r.chat.slice(1).map((m) => m.mes)).toEqual(['新第一层', '新第二层', '新第三层', '我去找林雪', '林雪回头', '继续', '后来']);
        const meta = r.chat[0].chat_metadata;
        expect(meta.note_prompt).toBe('作者注释');
        expect(meta.sheets_v2[0].uid).toBe('sheet_x');
        expect(meta.integrity).toBe(undefined);
        expect(meta.memory_enhancement_v2_summary).toBe(undefined);
        // 新聊天头里搬过来的资料卡头像优先，旧的资料卡交给 v2 接回时偏移楼号
        expect(meta.memory_enhancement_v2_character_card).toEqual({ avatars: { 林雪: 'data:image/png;base64,x' } });
        // 玩出来的楼层带着快照、插图、swipe，和旧聊天不是同一个对象
        expect(r.chat[5].hash_sheets_v2).toEqual({ sheet_x: [['h']] });
        expect(r.chat[7].swipes).toEqual(['后来', '另一版']);
        r.chat[5].mes = '改了';
        expect(old[4].mes).toBe('林雪回头');
    });
});

describe('接续导入：世界书合并', () => {
    const entry = (uid, comment, content, extra = {}) => ({ uid, comment, content, key: [comment], constant: false, disable: false, ...extra });
    const next = { entries: { 0: entry(0, '角色 - 林雪', '新林雪'), 1: entry(1, '地点 - 青云山', '新青云山') } };

    it('第一次接续（没有指纹）：同名用新版，本书分类里小说已经删掉的不留，玩的时候加的保留', () => {
        const live = { 0: entry(0, '角色 - 林雪', '旧林雪'), 1: entry(1, '角色 - 王五', '小说删掉的人'), 2: entry(2, '我的笔记', '玩的时候加的') };
        const m = C.mergeResumeWorldbook(next, live, { categories: ['角色', '地点'] });
        const byName = Object.fromEntries(Object.values(m.worldbook.entries).map((e) => [e.comment, e.content]));
        expect(byName).toEqual({ '角色 - 林雪': '新林雪', '地点 - 青云山': '新青云山', 我的笔记: '玩的时候加的' });
        expect(m.kept).toEqual(['我的笔记']);
        expect(m.dropped).toEqual(['角色 - 王五']);
        // 没有指纹时只凭分类判的，列出来让用户选；选保留就留着
        expect(m.unsure).toEqual(['角色 - 王五']);
        const keep = C.mergeResumeWorldbook(next, live, { categories: ['角色', '地点'], keepUnsure: true });
        expect(keep.kept).toEqual(['角色 - 王五', '我的笔记']);
        expect(keep.dropped).toEqual([]);
        // uid 连续、不撞
        expect(Object.keys(m.worldbook.entries)).toEqual(['0', '1', '2']);
        expect(Object.values(m.worldbook.entries).map((e) => e.uid)).toEqual([0, 1, 2]);
    });

    it('有指纹：酒馆里手改过、小说没改的留酒馆的；两边都改的算冲突，按选择来', () => {
        const before = { entries: { 0: entry(0, '角色 - 林雪', '旧林雪'), 1: entry(1, '地点 - 青云山', '新青云山'), 2: entry(2, '角色 - 王五', '王五') } };
        const prints = C.worldbookPrints(before);
        const live = { 0: entry(0, '角色 - 林雪', '我改的林雪'), 1: entry(1, '地点 - 青云山', '我改的青云山'), 2: entry(2, '角色 - 王五', '王五'), 3: entry(3, '角色 - 我加的人', '玩的时候加的') };
        const m = C.mergeResumeWorldbook(next, live, { prints, categories: ['角色', '地点'] });
        const byName = (w) => Object.fromEntries(Object.values(w.worldbook.entries).map((e) => [e.comment, e.content]));
        // 林雪两边都改了：默认用新版；青云山小说没改：留酒馆的；王五以前导出过、小说删了：去掉；我加的人不在指纹里：保留（同分类也留）
        expect(m.conflicts).toEqual(['角色 - 林雪']);
        expect(byName(m)).toEqual({ '角色 - 林雪': '新林雪', '地点 - 青云山': '我改的青云山', '角色 - 我加的人': '玩的时候加的' });
        expect(m.dropped).toEqual(['角色 - 王五']);
        const keep = C.mergeResumeWorldbook(next, live, { prints, categories: ['角色', '地点'], keepLive: new Set(['角色 - 林雪']) });
        expect(byName(keep)['角色 - 林雪']).toBe('我改的林雪');
    });
});

function setupBridge({ withAutoReplay = true, v2 = true } = {}) {
    const calls = [];
    const chat = [];
    const meta = {};
    delete globalThis.stMemoryEnhancement;
    delete globalThis.stMemoryEnhancementV2;
    const keys = { settings: 'muyoo_dataTable_v2', templates: 'table_database_templates_v2', tableEditMatches: 'tableEditMatches_v2', chatSheets: 'sheets_v2', branchMerge: 'memory_enhancement_v2_branch_merge' };
    const api = {
        isV2: true,
        storageKeys: keys,
        ext_getAllTables: () => [{ name: '角色', data: [['角色名']] }],
        branchMerge: {
            prepare: (merged, opts) => {
                calls.push({ prepare: opts });
                merged.metadata.memory_enhancement_v2_branch_merge = { status: 'pending', mergedStart: opts.mergedStart, count: opts.count };
                return { ok: true, notes: [] };
            },
            tablesAt: (i) => [{ name: '角色', data: [['角色名'], [`第${i}层`]] }],
        },
    };
    if (withAutoReplay)
        api.branchMerge.autoReplay = async () => {
            calls.push({ autoReplay: true });
            meta.memory_enhancement_v2_branch_merge.status = 'done';
            return { stats: { floors: 2, commands: 3, remapped: 1 }, skipped: [{ floor: 5, sheet: '角色', kind: 'skip', text: 'updateRow(0, 9) 找不到' }, { floor: 6, sheet: '关系', kind: 'info', text: '认不出' }], patches: [] };
        };
    if (v2) globalThis.stMemoryEnhancementV2 = api;
    else globalThis.stMemoryEnhancement = { ext_getAllTables: () => [] };
    const emitted = [];
    const ctx = {
        powerUserSettings: {},
        extensionSettings: {},
        chat,
        chatMetadata: meta,
        eventTypes: { MESSAGE_EDITED: 'edited' },
        eventSource: { emit: async (t, i) => emitted.push(i) },
        saveChat: async () => {},
        saveSettingsDebounced: () => {},
    };
    globalThis.SillyTavern = { getContext: () => ctx };
    // eslint-disable-next-line no-eval
    (0, eval)(BRIDGE);
    return { ST: globalThis.NovelImporterST, ctx, calls, emitted, meta, chat };
}

describe('接续导入：表格', () => {
    it('只重建小说层，核对小说最后一层，再让 v2 按默认确认接玩出来的层', async () => {
        const { ST, ctx, calls, emitted, meta, chat } = setupBridge();
        // 聊天：3 层小说 + 玩出来的 4 楼
        for (let i = 0; i < 3; i++) chat.push({ is_user: false, mes: `小说${i}` });
        chat.push({ is_user: true, mes: 'u' }, { is_user: false, mes: 'a' }, { is_user: true, mes: 'u' }, { is_user: false, mes: 'b' });
        meta.memory_enhancement_v2_branch_merge = { status: 'pending', driver: 'novel-importer', mergedStart: 3, count: 4 };
        expect(ST.resumePending()).toEqual({ mergedStart: 3, count: 4 });
        const steps = [];
        const r = await ST.rebuildResumeTables([{ name: '角色', data: [['角色名'], ['第2层']] }], { onStep: (s) => steps.push(s) });
        expect(emitted).toEqual([0, 1, 2]);
        expect(r.tables.ok).toBe(true);
        expect(calls).toEqual([{ autoReplay: true }]);
        expect(r.merge.skipped).toEqual(['第 5 层「角色」updateRow(0, 9) 找不到']);
        expect(r.merge.lost).toEqual(['第 6 层「关系」认不出']);
        expect(steps).toEqual(['把玩出来的楼层逐层接上表格']);
        expect(ST.resumePending()).toBe(null);
        expect(ctx.chatMetadata.memory_enhancement_v2_branch_merge.status).toBe('done');
    });

    it('不是接续导入的聊天不走这条路', async () => {
        const { ST } = setupBridge();
        expect(ST.resumePending()).toBe(null);
        await expect(ST.rebuildResumeTables([])).rejects.toThrow('不是待接上表格');
    });

    it('一键导入（接续）：写文件前调 v2 的 prepare，标上 driver，打开后先重建小说层再接', async () => {
        const { ST, ctx, calls, emitted } = setupBridge();
        const old = oldChat();
        const fresh = C.buildChatArray([{ mes: '新1', layer: 0 }, { mes: '新2', layer: 1 }, { mes: '新3', layer: 2 }], { charName: '书' });
        const rc = C.buildResumeChat(fresh, old);
        let saved = null;
        ctx.getRequestHeaders = () => ({});
        ctx.characters = [{ avatar: 'a.png', name: '书' }];
        ctx.characterId = 0;
        ctx.getCurrentChatId = () => saved && saved.file_name;
        ctx.getCharacters = async () => {};
        const oldFetch = globalThis.fetch;
        globalThis.fetch = async (url, init) => {
            if (url === '/api/chats/save') {
                saved = JSON.parse(init.body);
                // 酒馆打开聊天：ctx.chat 是去掉聊天头的楼层，chatMetadata 是聊天头里的
                ctx.chat.splice(0, ctx.chat.length, ...saved.chat.slice(1));
                Object.keys(ctx.chatMetadata).forEach((k) => delete ctx.chatMetadata[k]);
                Object.assign(ctx.chatMetadata, saved.chat[0].chat_metadata);
            }
            return { ok: true, json: async () => ({}) };
        };
        try {
            const res = await ST.importAll({
                cardName: '书',
                worldName: '书',
                worldbook: { entries: {} },
                avatar: 'a.png',
                chatArray: rc.chat,
                resume: { oldChat: old, sourceStart: rc.sourceStart, mergedStart: rc.mergedStart, count: rc.count, chatName: '旧聊天' },
                expectedTables: [{ name: '角色', data: [['角色名'], ['第2层']] }],
            });
            expect(res.tableError).toBe('');
            expect(res.resume.mode).toBe('v2');
            expect(saved.file_name).toContain('接续');
            expect(saved.chat[0].chat_metadata.memory_enhancement_v2_branch_merge.driver).toBe('novel-importer');
            const { branchPoint, sourceStart, mergedStart, count, sourceChatName } = calls[0].prepare;
            expect({ branchPoint, sourceStart, mergedStart, count, sourceChatName }).toEqual({ branchPoint: 1, sourceStart: 2, mergedStart: 3, count: 4, sourceChatName: '旧聊天' });
            expect(calls[0].prepare.sourceMessages.length).toBe(6);
            expect(emitted).toEqual([0, 1, 2]);
            expect(calls[1]).toEqual({ autoReplay: true });
            expect(res.merge.stats.floors).toBe(2);
        } finally {
            globalThis.fetch = oldFetch;
        }
    });

    it('v2 太老（没有 autoReplay）：去掉旧表格和玩出来楼层的快照，从头重放全部楼层', () => {
        const { ST } = setupBridge({ withAutoReplay: false });
        const old = oldChat();
        const rc = C.buildResumeChat(C.buildChatArray([{ mes: '新1', layer: 0 }], { charName: '书' }), old);
        const arr = rc.chat;
        const r = ST.__test.prepareResume(arr, { oldChat: old, sourceStart: rc.sourceStart, mergedStart: rc.mergedStart, count: rc.count }, [{ name: '角色', data: [['角色名']] }]);
        expect(r.mode).toBe('replay');
        expect(r.notes[0]).toContain('版本太老');
        expect(arr[0].chat_metadata.sheets_v2).toBe(undefined);
        expect(arr.slice(1).some((m) => m.hash_sheets_v2)).toBe(false);
    });
    it('旧聊天的表格和模板对不上：写文件前就退回从头重放，不标接回', () => {
        const { ST, calls } = setupBridge();
        const old = oldChat();
        const rc = C.buildResumeChat(C.buildChatArray([{ mes: '新1', layer: 0 }], { charName: '书' }), old);
        const r = ST.__test.prepareResume(rc.chat, { oldChat: old, sourceStart: rc.sourceStart, mergedStart: rc.mergedStart, count: rc.count }, [{ name: '人物', data: [['名字']] }]);
        expect(r.mode).toBe('replay');
        expect(r.notes[0]).toContain('对不上');
        expect(calls).toEqual([]);
        expect(rc.chat[0].chat_metadata.memory_enhancement_v2_branch_merge).toBe(undefined);
    });

    it('这次不重建表格：不标接回（v2 也不会卡在待处理）', () => {
        const { ST, calls } = setupBridge();
        const old = oldChat();
        const rc = C.buildResumeChat(C.buildChatArray([{ mes: '新1', layer: 0 }], { charName: '书' }), old);
        const r = ST.__test.prepareResume(rc.chat, { oldChat: old, sourceStart: rc.sourceStart, mergedStart: rc.mergedStart, count: rc.count }, null);
        expect(r.mode).toBe('none');
        expect(calls).toEqual([]);
        expect(rc.chat[3].hash_sheets_v2).toEqual({ sheet_x: [['h']] });
    });

    it('旧聊天小说层没有表格快照：重放起点当成空表', () => {
        const { ST } = setupBridge();
        const old = oldChat();
        const rc = C.buildResumeChat(C.buildChatArray([{ mes: '新1', layer: 0 }], { charName: '书' }), old);
        ST.__test.prepareResume(rc.chat, { oldChat: old, sourceStart: rc.sourceStart, mergedStart: rc.mergedStart, count: rc.count }, [{ name: '角色', data: [['角色名']] }]);
        expect(rc.chat[0].chat_metadata.memory_enhancement_v2_branch_merge.basePrev).toEqual({ sheet_x: [['h0', 'h1']] });
    });

    it('接好之后的接续聊天：认得出来（「只在当前聊天重建表格」不会从头重跑）', () => {
        const { ST, meta } = setupBridge();
        meta.memory_enhancement_v2_branch_merge = { status: 'done', driver: 'novel-importer', mergedStart: 3, count: 4 };
        expect(ST.resumeDone()).toBe(true);
        expect(ST.resumePending()).toBe(null);
    });

    it('退回从头重放时分两遍：先小说层并核对，再玩出来的层', async () => {
        const { ST, ctx, emitted } = setupBridge({ withAutoReplay: false });
        const old = oldChat();
        const rc = C.buildResumeChat(C.buildChatArray([{ mes: '新1', layer: 0 }, { mes: '新2', layer: 1 }], { charName: '书' }), old);
        ctx.getRequestHeaders = () => ({});
        ctx.characters = [{ avatar: 'a.png', name: '书' }];
        ctx.characterId = 0;
        let saved = null;
        ctx.getCurrentChatId = () => saved && saved.file_name;
        ctx.getCharacters = async () => {};
        const oldFetch = globalThis.fetch;
        globalThis.fetch = async (url, init) => {
            if (url === '/api/chats/save') {
                saved = JSON.parse(init.body);
                ctx.chat.splice(0, ctx.chat.length, ...saved.chat.slice(1));
            }
            return { ok: true, json: async () => ({}) };
        };
        try {
            const res = await ST.importAll({ cardName: '书', worldName: '书', worldbook: { entries: {} }, avatar: 'a.png', chatArray: rc.chat, resume: { oldChat: old, sourceStart: rc.sourceStart, mergedStart: rc.mergedStart, count: rc.count }, expectedTables: [{ name: '角色', data: [['角色名']] }] });
            expect(res.resume.mode).toBe('replay');
            expect(res.tableError).toBe('');
            expect(emitted).toEqual([0, 1, 3, 5]);
            expect(saved.chat.slice(1).some((m) => m.hash_sheets_v2)).toBe(false);
            // 核对读的是小说最后一层（第 1 层），不是最新一层
            expect(res.tables.live[0].data[1]).toEqual(['第1层']);
            expect(saved.chat[0].chat_metadata.novel_importer_resume).toEqual({ mode: 'replay', mergedStart: 2, count: 4, charOpsClean: 1 });
        } finally {
            globalThis.fetch = oldFetch;
        }
    });
});

describe('接续导入：世界书合并的边角', () => {
    const entry = (uid, comment, content) => ({ uid, comment, content, key: [comment], constant: false, disable: false });
    it('重名的条目不按指纹判，一律用新版，不会一条变两条', () => {
        const next = { entries: { 0: entry(0, '剧情 - 重逢', '新A'), 1: entry(1, '剧情 - 重逢', '新B') } };
        const prints = C.worldbookPrints({ entries: { 0: entry(0, '剧情 - 重逢', '旧A'), 1: entry(1, '剧情 - 重逢', '旧B') } });
        const live = { 0: entry(0, '剧情 - 重逢', '我改A'), 1: entry(1, '剧情 - 重逢', '旧B') };
        const m = C.mergeResumeWorldbook(next, live, { prints, categories: ['剧情'] });
        expect(Object.values(m.worldbook.entries).map((e) => e.content)).toEqual(['新A', '新B']);
        expect(m.conflicts).toEqual([]);
    });

    it('有指纹时，玩的时候加的条目和小说新加的同名：当冲突问，不悄悄盖掉', () => {
        const next = { entries: { 0: entry(0, '角色 - 新人', '小说写的') } };
        const prints = C.worldbookPrints({ entries: { 0: entry(0, '角色 - 林雪', '林雪') } });
        const live = { 0: entry(0, '角色 - 新人', '我写的') };
        const m = C.mergeResumeWorldbook(next, live, { prints, categories: ['角色'] });
        expect(m.conflicts).toEqual(['角色 - 新人']);
        expect(Object.values(m.worldbook.entries)[0].content).toBe('小说写的');
        const keep = C.mergeResumeWorldbook(next, live, { prints, categories: ['角色'], keepLive: new Set(['角色 - 新人']) });
        expect(Object.values(keep.worldbook.entries)[0].content).toBe('我写的');
    });

    it('酒馆里的和新版一样时不算冲突（上次导入存了世界书但指纹没记上）', () => {
        const next = { entries: { 0: entry(0, '角色 - 林雪', '新林雪') } };
        const prints = C.worldbookPrints({ entries: { 0: entry(0, '角色 - 林雪', '旧林雪') } });
        const m = C.mergeResumeWorldbook(next, { 0: entry(0, '角色 - 林雪', '新林雪') }, { prints, categories: ['角色'] });
        expect(m.conflicts).toEqual([]);
        expect(m.keptEdited).toEqual([]);
    });
});

describe('接续导入：读世界书', () => {
    it('读不到时返回 null，不当成空世界书', async () => {
        const { ST, ctx } = setupBridge();
        ctx.getRequestHeaders = () => ({});
        const oldFetch = globalThis.fetch;
        try {
            globalThis.fetch = async () => ({ ok: false, json: async () => ({}) });
            expect(await ST.loadWorldbookEntriesStrict('书')).toBe(null);
            globalThis.fetch = async () => ({ ok: true, json: async () => ({ entries: { 0: { comment: 'a' } } }) });
            expect(await ST.loadWorldbookEntriesStrict('书')).toEqual({ 0: { comment: 'a' } });
        } finally {
            globalThis.fetch = oldFetch;
        }
    });
});

describe('接续导入：玩出来的楼层的柏宝绘插图和角色变化', () => {
    const tag = '<bbi_image>林雪回头</bbi_image>';
    const make = () => {
        const old = oldChat();
        old[1].extra.bbiCharChanges = { v: 1, swipe: 0, ops: [{ op: '小说里的变化' }] };
        Object.assign(old[4], { mes: `前一段\n${tag}\n后一段`, swipe_id: 0, extra: { bbiImage: { 0: { h: [{ url: 'a.png', slotSeq: 0 }] } }, bbiCharChanges: { v: 1, swipe: 0, ops: [{ op: '玩的时候换衣服' }] } } });
        const fresh = C.buildChatArray([{ mes: '新1', layer: 0 }, { mes: '新2', layer: 1 }], { charName: '书' });
        return { old, fresh };
    };
    it('接续：图、位置、角色变化都原样留在自己的楼层，不会再放一份到小说层', () => {
        const { old, fresh } = make();
        const r = C.buildResumeChat(C.carryBbiImages(fresh, old, { resume: true }).chat, old);
        expect(r.chat[4]).toEqual(old[4]);
        expect(r.chat[1].extra.bbiCharChanges.ops).toEqual([{ op: '小说里的变化' }]);
        expect(r.chat[2].extra.bbiCharChanges).toBe(undefined);
    });
    it('旧聊天是 1.8.12 接续出来的（第一层末尾多了一份）：去掉那一份，第一层自己的留着', () => {
        const { old, fresh } = make();
        old[0].chat_metadata.novel_importer_resume = { mode: 'v2', mergedStart: 2, count: 4 };
        old[1].extra.bbiCharChanges.ops.push({ op: '玩的时候换衣服' });
        old[6].extra = { bbiCharChanges: { v: 1, swipe: 0, ops: [{ op: '后来又玩的' }] } };
        const chat = C.carryBbiImages(fresh, old, { resume: true }).chat;
        expect(chat[1].extra.bbiCharChanges.ops).toEqual([{ op: '小说里的变化' }]);
        expect(chat[2].extra.bbiCharChanges).toBe(undefined);
    });
    const ops = (...names) => ({ v: 1, swipe: 0, ops: names.map((op) => ({ op })) });
    it('接续过两次、玩的楼层还有没显示的 swipe：多放的几份都去掉', () => {
        const { old, fresh } = make();
        old[0].chat_metadata.novel_importer_resume = { mode: 'v2', mergedStart: 2, count: 4 };
        old[1].extra.bbiCharChanges = ops('自己的', '玩1', '玩1', '玩2');
        old[4].swipe_id = 0;
        old[4].extra.bbiCharChanges = ops('玩1');
        old[6].extra = { bbiCharChanges: ops('玩2') };
        old.push({ name: '书', is_user: false, mes: '没显示的', swipe_id: 0, extra: { bbiCharChanges: { ...ops('别的 swipe'), swipe: 1 } } });
        old.splice(4, 0, { ...old[old.length - 1] });
        const chat = C.carryBbiImages(fresh, old, { resume: true }).chat;
        expect(chat[1].extra.bbiCharChanges.ops).toEqual([{ op: '自己的' }]);
    });
    it('1.8.14 起接续的聊天不再去重，第一层碰巧一样的也留着', () => {
        const { old, fresh } = make();
        old[0].chat_metadata.novel_importer_resume = { mode: 'v2', mergedStart: 2, count: 4, charOpsClean: 1 };
        old[1].extra.bbiCharChanges = ops('玩的时候换衣服');
        expect(C.carryBbiImages(fresh, old, { resume: true }).chat[1].extra.bbiCharChanges.ops).toEqual([{ op: '玩的时候换衣服' }]);
    });
    it('夹在小说中间的楼层：变化跟着它前面那层，接续也不丢', () => {
        const { old, fresh } = make();
        old.splice(2, 0, { name: '书', is_user: false, mes: '夹在中间', extra: { bbiCharChanges: ops('中间的') } });
        for (const resume of [true, false]) {
            const chat = C.carryBbiImages(fresh, old, { resume }).chat;
            expect(chat[1].extra.bbiCharChanges.ops).toEqual([{ op: '小说里的变化' }, { op: '中间的' }]);
        }
    });
    it('旧聊天的小说层全被隐藏：小说层的图照样搬，玩出来的图和变化不会跑到小说层', () => {
        const { old, fresh } = make();
        old[1].is_system = old[2].is_system = true;
        const t2 = '<bbi_image>小说的图</bbi_image>';
        old[2].mes = `${old[2].mes}\n${t2}`;
        old[2].extra.bbiImage = { 0: { h: [{ url: 'novel.png', slotSeq: 0 }] } };
        const chat = C.carryBbiImages(fresh, old, { resume: true }).chat;
        expect(chat[2].mes.includes(t2)).toBe(true);
        expect(JSON.stringify(chat).includes('林雪回头')).toBe(false);
        expect(chat[1].extra.bbiCharChanges.ops).toEqual([{ op: '小说里的变化' }]);
        expect(chat[2].extra.bbiCharChanges).toBe(undefined);
    });
    it('不勾接续：玩出来的楼层和图不带，角色变化放小说最后一层', () => {
        const { old, fresh } = make();
        const chat = C.carryBbiImages(fresh, old).chat;
        expect(chat.length).toBe(3);
        expect(JSON.stringify(chat).includes('a.png')).toBe(false);
        expect(chat[1].extra.bbiCharChanges.ops).toEqual([{ op: '小说里的变化' }]);
        expect(chat[2].extra.bbiCharChanges.ops).toEqual([{ op: '玩的时候换衣服' }]);
    });
});
