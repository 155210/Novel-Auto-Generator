/**
 * 写卡工坊核心（cardWorkshop/core.js）和酒馆对接（cardWorkshop/st.js）的测试。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';

const read = (f) => readFileSync(fileURLToPath(new URL(`../../cardWorkshop/${f}`, import.meta.url)), 'utf8');
// eslint-disable-next-line no-eval
(0, eval)(read('core.js'));
// eslint-disable-next-line no-eval
(0, eval)(read('st.js'));
const C = globalThis.CardWorkshopCore;
const ST = globalThis.CardWorkshopST;

/** 只比 want 里写了的字段 */
const pick = (got, want) => Object.fromEntries(Object.keys(want).map((k) => [k, got[k]]));
const same = (got, want) => expect(pick(got, want)).toEqual(want);

const wi = (uid, comment, content, extra = {}) => ({ uid, key: [], keysecondary: [], comment, content, constant: false, selective: true, order: 100, position: 0, disable: false, probability: 100, useProbability: true, depth: 4, group: '', ...extra });
const world = () => ({
    0: wi(0, '世界观', '<world_view>\n世界名称: 临港\n时代: 民国\n地点: 茶馆\n</world_view>', { constant: true, order: 1 }),
    3: wi(3, '沈曼', '<character_design_simple>\nname: 沈曼\n身份: 茶馆老板娘\n年龄: 32\n性格: 热情\n</character_design_simple>', { key: ['沈曼', '曼姐'], position: 4, depth: 2, order: 77, sticky: 3 }),
    5: wi(5, '好感度规则', '<rule_setting_simple>\nrule_name: 好感度\n内容: 沈曼的好感度从 0 开始\n</rule_setting_simple>', { constant: true, disable: true }),
    9: wi(9, '状态栏', '输出状态栏', { constant: true }),
});
const card = () => ({
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: { name: '临港旧事', description: '陆衡，巡捕房探长，35 岁。', personality: '', scenario: '', first_mes: '雨下了一夜。{{user}}推开茶馆的门。', mes_example: '', creator_notes: '作者的话', system_prompt: '', post_history_instructions: '', alternate_greetings: ['第二个开场'], tags: ['a'], creator: 'x', character_version: '1', extensions: { world: '临港书', regex_scripts: [{ scriptName: '状态', findRegex: '/<s>(.*?)<\\/s>/g', replaceString: '```html\n<html><body>$1</body></html>\n```', placement: [2], disabled: false, markdownOnly: true }], other_ext: { keep: 1 } } },
});
const project = () => C.createProject({ card: card(), items: C.itemsFromCard(C.normalizeCard(card()), world()), source: { type: 'character', avatar: 'a.png' } });
const byName = (p, n) => p.items.find((x) => x.name === n);

describe('拆条目和装回去', () => {
    it('按内容分类，状态栏默认锁定', () => {
        const p = project();
        expect(byName(p, '世界观').type).toBe('worldview');
        expect(byName(p, '沈曼').type).toBe('side');
        expect(byName(p, '好感度规则').type).toBe('rule');
        same(byName(p, '状态栏'), { type: 'status', locked: true });
        expect(p.items.filter((x) => x.kind === 'greeting')).toHaveLength(2);
        for (const f of ['description', 'creator_notes']) expect(p.items.map((x) => x.field)).toContain(f);
    });

    it('没改过的条目装回世界书，每个字段都和原来一样', () => {
        const out = C.buildWorldEntries(project().items);
        const src = world();
        expect(Object.keys(out).sort()).toEqual(Object.keys(src).sort());
        for (const k of Object.keys(src)) same(out[k], src[k]);
    });

    it('没改过的角色卡装回去，字段、开场白、别的扩展数据都在', () => {
        const d = C.buildCard(project()).data;
        const src = card().data;
        for (const k of ['name', 'description', 'creator_notes', 'first_mes', 'alternate_greetings', 'tags', 'creator']) expect(d[k]).toEqual(src[k]);
        expect(d.extensions.other_ext).toEqual({ keep: 1 });
        expect(d.extensions.regex_scripts).toEqual(src.extensions.regex_scripts);
        expect(d.character_book.extensions).toEqual({});
        expect(d.character_book.entries).toHaveLength(4);
    });

    it('内嵌世界书来回转一遍不丢灯、位置、深度、停用', () => {
        const book = C.buildBook(project().items, 'x');
        const again = C.buildWorldEntries(C.itemsFromCard(C.normalizeCard({ data: { name: 'x', character_book: book } })));
        const e = Object.values(again);
        same(e.find((x) => x.comment === '沈曼'), { key: ['沈曼', '曼姐'], position: 4, depth: 2, order: 77, sticky: 3, constant: false });
        expect(e.find((x) => x.comment === '好感度规则').disable).toBe(true);
    });

    it('酒馆要求的字段缺了会补上', () => {
        const d = C.normalizeCard({ name: '旧卡', description: 'x', first_mes: 'y' }).data;
        for (const k of ['personality', 'scenario', 'mes_example', 'creator_notes', 'system_prompt', 'post_history_instructions', 'creator', 'character_version']) expect(d[k]).toBe('');
        expect(d.tags).toEqual([]);
    });

    it('认得出导入的是什么文件', () => {
        expect(C.detectJson(card())).toBe('card');
        expect(C.detectJson({ entries: world() })).toBe('worldbook');
        expect(C.detectJson({ prompts: [] })).toBe('preset');
        expect(C.detectJson({ a: 1 })).toBe('');
    });
});

describe('写卡助手格式互转', () => {
    it('转成 [start] [end] 再读回来，类型、名字、关键字不变', () => {
        const p = project();
        const text = C.toHelperBlocks(p.items).map((b) => b.text).join('\n\n');
        const back = C.parseHelperBlocks(text);
        expect(back.map((b) => b.type)).toEqual(['worldview', 'side', 'rule', 'greeting', 'greeting']);
        const side = back.find((b) => b.type === 'side');
        expect(side.name).toBe('沈曼');
        expect(side.keys).toEqual(['沈曼', '曼姐']);
        expect(back.find((b) => b.type === 'greeting').content).toContain('雨下了一夜');
    });

    it('同名条目只取版本号最大的', () => {
        const t = (v, x) => `[start]\n<world_view>\nname: 甲\nversion: ${v}\n内容: ${x}\n</world_view>\n[end]`;
        const r = C.latestBlocks(C.parseHelperBlocks([t(1, '旧'), t(3, '新'), t(2, '中')].join('\n')));
        expect(r).toHaveLength(1);
        expect(r[0].content).toContain('新');
    });
});

describe('每次请求只发选中的', () => {
    it('改的发全文带行号，参考发全文，不发的只有名称和摘要', () => {
        const p = project();
        const [a, b, c] = ['沈曼', '世界观', '好感度规则'].map((n) => byName(p, n));
        const sel = C.selection(p.items, { [a.id]: 'edit', [b.id]: 'ref' });
        const s = C.buildEditPrompt({ ...sel, instr: '改成冷淡' });
        expect(s).toContain('3| 身份: 茶馆老板娘');
        expect(s).toContain('时代: 民国');
        expect(s).toContain(c.name);
        const off = C.buildEditPrompt({ ...sel, instr: '改成冷淡', dir: false });
        expect(off).not.toContain('好感度从 0 开始');
        expect(off).not.toContain('输出状态栏');
        expect(off).not.toContain('雨下了一夜');
    });

    it('锁定的条目标了「改」也只当参考', () => {
        const p = project();
        const s = byName(p, '状态栏');
        expect(C.selection(p.items, { [s.id]: 'edit' }).edit).toHaveLength(0);
    });
});

describe('解析 AI 的改动', () => {
    const side = () => byName(project(), '沈曼');

    it('按行替换、插入、删除，行号都指原文', () => {
        const it0 = side();
        const r = C.parseEditReply('<think>先想想 <edit id="1"><delete lines="1-9"></delete></edit></think><edit id="1">\n<replace lines="5-5">\n性格: 冷淡\n</replace>\n<insert after="3">\n住处: 二楼\n</insert>\n<delete lines="4-4"></delete>\n<keys>沈曼, 老板娘</keys>\n</edit>\n<renamed>\n曼姐 => 沈老板\n</renamed>', [it0]);
        same(r.results[0], { status: 'changed', keys: ['沈曼', '老板娘'] });
        expect(r.results[0].content).toBe('<character_design_simple>\nname: 沈曼\n身份: 茶馆老板娘\n住处: 二楼\n性格: 冷淡\n</character_design_simple>');
        expect(r.renamed).toEqual([{ old: '曼姐', neu: '沈老板' }]);
    });

    it('回复带着行号标签也能去掉', () => {
        const r = C.parseEditReply('<edit id="1"><replace lines="5">5| 性格: 冷淡</replace></edit>', [side()]);
        expect(r.results[0].content).toContain('\n性格: 冷淡\n');
    });

    it('行号越界、没回、没写完都算失败，不会写坏内容', () => {
        for (const t of ['<edit id="1"><replace lines="50-51">x</replace></edit>', '没有改动', '<edit id="1"><replace lines="5-5">性格: 冷']) expect(C.parseEditReply(t, [side()]).results[0].status).toBe('failed');
        expect(C.parseEditReply('<keep id="1">不用改</keep>', [side()]).results[0].status).toBe('same');
    });

    it('只改选中的几段时，动了别的行不算数', () => {
        const it0 = side();
        const ranges = { [it0.id]: [[5, 5, '性格']] };
        expect(C.parseEditReply('<edit id="1"><replace lines="5-5">性格: 冷淡</replace></edit>', [it0], ranges).results[0].status).toBe('changed');
        const bad = C.parseEditReply('<edit id="1"><replace lines="3-3">身份: 店主</replace></edit>', [it0], ranges).results[0];
        expect(bad.content || it0.content).not.toContain('店主');
    });

    it('计划和检查的回复', () => {
        const p = project();
        const list = [byName(p, '沈曼'), byName(p, '世界观')];
        const plan = C.parsePlanReply('```json\n{"统一":[{"旧":"民国","新":"近未来"}],"条目":[{"id":1,"改":true,"做法":"换身份"},{"id":2,"改":false,"做法":""}]}\n```', list);
        expect(plan.unify).toEqual([{ old: '民国', neu: '近未来' }]);
        expect(plan.plan.map((x) => [x.id, x.change])).toEqual([[list[0].id, true], [list[1].id, false]]);
        const issues = C.parseCheckReply('{"问题":[{"id":[1,2],"说明":"对不上","改法":"改一处","要改":[2]}]}', list);
        same(issues[0], { ids: list.map((x) => x.id), fix: [list[1].id], text: '对不上', how: '改一处' });
    });

    it('新条目：模板格式和其他设定', () => {
        const r = C.parseCreateReply('[start]\n<character_design_simple>\nname: 阿福\nnicknames: [福叔]\n身份: 伙计\n</character_design_simple>\n[end]\n<other name="码头" keys="码头,货栈">\n热闹\n</other>');
        expect(r.map((x) => [x.type, x.name, x.keys])).toEqual([['side', '阿福', ['阿福', '福叔']], ['other', '码头', ['码头', '货栈']]]);
    });
});

describe('先聊想法', () => {
    it('选中的发全文，其余只有摘要，编号一致', () => {
        const p = project();
        const s = C.buildTalkPrompt({ items: p.items, full: [byName(p, '沈曼').id] });
        expect(s).toContain(`<条目 id="${p.items.indexOf(byName(p, '沈曼')) + 1}"`);
        expect(s).toContain(`- ${p.items.indexOf(byName(p, '世界观')) + 1}. 世界观「世界观」`);
        expect(s).not.toContain('<world_view>');
    });

    it('整理出要求、要改的条目和新条目，锁定的只当参考', () => {
        const p = project();
        const n = (x) => p.items.indexOf(byName(p, x)) + 1;
        const r = C.parseTalkReply(JSON.stringify({ 要求: ['一', '二'], 改: [n('沈曼'), n('状态栏'), 99], 参考: [n('世界观')], 新建: [{ 类型: '主角', 想法: '记者' }, { 类型: '配角' }] }), p.items);
        expect(r.instr).toBe('一\n二');
        expect(r.edit).toEqual([byName(p, '沈曼').id]);
        expect(r.ref.sort()).toEqual([byName(p, '世界观').id, byName(p, '状态栏').id].sort());
        expect(r.made).toEqual([{ kind: 'main', idea: '记者' }]);
        expect(() => C.parseTalkReply('{"要求":"","改":[]}', p.items)).toThrow();
    });
});

describe('版本、检查、触发', () => {
    it('采用的改动存成新版本，能单条退回', () => {
        const p = project();
        const it0 = byName(p, '沈曼');
        p.items = C.applyChanges(p.items, [{ op: 'edit', itemId: it0.id, content: 'X', accept: true }, { op: 'remove', itemId: byName(p, '世界观').id, accept: false }]);
        C.pushVersion(p, '改');
        expect(p.versions.map((v) => v.n)).toEqual([1, 2]);
        expect(byName(p, '世界观')).toBeTruthy();
        const d = C.compareVersion(p.items, p.versions[0].items);
        expect(d).toHaveLength(1);
        p.items = C.restoreItem(p.items, d[0]);
        expect(byName(p, '沈曼').content).toBe(it0.content);
    });

    it('关键字触发，停用的不算，蓝灯一直在', () => {
        const p = project();
        const on = (t) => C.triggered(p.items, t).map((h) => p.items.find((x) => x.id === h.id).name);
        for (const n of ['世界观', '沈曼', '状态栏']) expect(on('去找曼姐')).toContain(n);
        expect(on('今天下雨')).not.toContain('沈曼');
        expect(on('去找曼姐')).not.toContain('好感度规则');
    });

    it('改了名字以后，还写着旧名字的条目会被找出来', () => {
        const p = project();
        const r = C.findRelated(p.items, { changedIds: [byName(p, '世界观').id], renamed: [{ old: '曼姐', neu: '沈老板' }] });
        expect(r.find((x) => x.id === byName(p, '沈曼').id).strong).toBe(true);
    });

    it('全卡改名连关键字一起改', () => {
        const p = project();
        expect(C.renameCount(p, '沈曼').reduce((a, x) => a + x.n, 0)).toBe(4);
        C.renameAll(p, '沈曼', '林曼');
        expect(byName(p, '林曼').keys).toEqual(['林曼', '曼姐']);
    });

    it('正则预览按酒馆规则替换', () => {
        const r = C.applyRegexScripts(card().data.extensions.regex_scripts, '正文<s>体力 5</s>');
        expect(r.applied).toEqual(['状态']);
        expect(C.extractHtml(r.text).html).toContain('<body>体力 5</body>');
    });
});

describe('PNG 角色卡', () => {
    // 1×1 的透明 PNG
    const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
    it('写进去再读出来一样，重复写不会留下旧数据', () => {
        const one = C.writeCardPng(png, card());
        expect(C.readCardPng(one).data).toEqual(card().data);
        const two = C.writeCardPng(one, { ...card(), data: { ...card().data, name: '改名' } });
        expect(C.readCardPng(two).data.name).toBe('改名');
        expect(Buffer.from(two).toString('latin1').split('chara').length).toBe(2);
    });
    it('没有角色数据的图片会说清楚', () => {
        expect(() => C.readCardPng(png)).toThrow();
    });
});

describe('和酒馆对接', () => {
    let chars;
    let worlds;
    let settings;
    const merge = (a, b) => {
        for (const k of Object.keys(b)) {
            if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object') merge(a[k], b[k]);
            else a[k] = b[k];
        }
    };
    beforeEach(() => {
        chars = { 'a.png': card() };
        worlds = { 临港书: { entries: world(), extra: 1 } };
        settings = {};
        const ok = (d) => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(d ?? null)) });
        globalThis.fetch = async (url, o) => {
            const b = JSON.parse(o.body);
            if (url === '/api/characters/get') return ok(chars[b.avatar_url]);
            if (url === '/api/characters/merge-attributes') return merge(chars[b.avatar], b) || ok();
            if (url === '/api/worldinfo/get') return ok(worlds[b.name]);
            throw new Error(url);
        };
        globalThis.SillyTavern = {
            getContext: () => ({
                characters: Object.keys(chars).map((avatar) => ({ avatar, name: chars[avatar].data.name })),
                characterId: 0,
                getRequestHeaders: () => ({}),
                getWorldInfoNames: () => Object.keys(worlds),
                saveWorldInfo: async (n, d) => (worlds[n] = JSON.parse(JSON.stringify(d))),
                getCharacters: async () => {},
                extensionSettings: settings,
                saveSettingsDebounced: () => {},
            }),
        };
    });

    it('打开、改、写回，没动的都还在，再用备份还原', async () => {
        const before = JSON.parse(JSON.stringify({ chars, worlds }));
        const p = await ST.openCharacter('a.png');
        expect(p.source.world).toBe('临港书');
        p.items.find((x) => x.name === '沈曼').content = '新内容';
        p.items = p.items.filter((x) => x.name !== '好感度规则');
        expect((await ST.changedOutside(p)).changed).toBe(false);
        await ST.writeBack(p);
        expect(Object.keys(worlds)).toEqual(['临港书']);
        expect(worlds.临港书.extra).toBe(1);
        same(worlds.临港书.entries[3], { content: '新内容', sticky: 3, depth: 2 });
        expect(worlds.临港书.entries[5]).toBeUndefined();
        expect(chars['a.png'].data.extensions.other_ext).toEqual({ keep: 1 });
        expect((await ST.changedOutside(p)).changed).toBe(false);
        await ST.restoreBackup(p);
        expect(worlds).toEqual(before.worlds);
        expect(chars['a.png'].data.first_mes).toBe(before.chars['a.png'].data.first_mes);
    });

    it('在别处改过会发现', async () => {
        const p = await ST.openCharacter('a.png');
        worlds.临港书.entries[3].content = '别处改的';
        expect((await ST.changedOutside(p)).changed).toBe(true);
    });

    it('批量导入：同名跳过、改名、启用正则', async () => {
        chars['a.png'].data.character_book = C.buildBook(project().items, '临港书');
        const names = Object.keys(worlds);
        expect(await ST.importOne('a.png', { policy: 'skip', bind: true, regex: false }, names)).toContain('跳过');
        expect(Object.keys(worlds)).toHaveLength(1);
        await ST.importOne('a.png', { policy: 'rename', bind: true, regex: true }, names);
        expect(Object.keys(worlds)).toEqual(['临港书', '临港书_2']);
        expect(Object.keys(worlds.临港书_2.entries)).toHaveLength(4);
        expect(chars['a.png'].data.extensions.world).toBe('临港书_2');
        expect(settings.character_allowed_regex).toEqual(['a.png']);
    });

    it('走酒馆当前连接时，占位符不会被酒馆换成名字', async () => {
        const base = globalThis.SillyTavern.getContext();
        let sent = '';
        // 酒馆的 generateRaw 会先替换宏
        const generateRaw = async ({ prompt }) => (sent = prompt[0].content.replace(/\{\{user\}\}|<user>/gi, '小林'));
        globalThis.SillyTavern = { getContext: () => ({ ...base, generateRaw }) };
        const r = await ST.callAI({ kind: 'tavern' }, [{ role: 'user', content: '{{user}} 和 <user> 进门' }], { signal: new AbortController().signal, retries: 0 });
        expect(sent).not.toContain('小林');
        expect(r.text).toBe('{{user}} 和 <user> 进门');
    });

    it('附图：酒馆当前连接在发出前换成图片，文字补全时说清楚发不了', async () => {
        const base = globalThis.SillyTavern.getContext();
        const on = new Set();
        let sent;
        const eventSource = { on: (_, f) => on.add(f), removeListener: (_, f) => on.delete(f) };
        const generateRaw = async ({ prompt }) => {
            sent = prompt.map((m) => ({ ...m, content: String(m.content) }));
            for (const f of on) f({ chat: sent });
            return '好';
        };
        const ctx = { ...base, generateRaw, eventSource, eventTypes: { CHAT_COMPLETION_PROMPT_READY: 'x' }, mainApi: 'openai' };
        globalThis.SillyTavern = { getContext: () => ctx };
        const go = () => ST.callAI({ kind: 'tavern' }, [{ role: 'system', content: 'a' }, { role: 'user', content: '看图', images: ['data:1', 'data:2'] }], { signal: new AbortController().signal, retries: 0 });
        await go();
        expect(sent[0].content).toBe('a');
        expect(sent[1].content).toEqual([{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:1' } }, { type: 'image_url', image_url: { url: 'data:2' } }]);
        expect(on.size).toBe(0);
        ctx.mainApi = 'textgenerationwebui';
        let msg = '';
        await go().catch((e) => (msg = e.message));
        expect(msg).toContain('发不了图片');
    });
});
