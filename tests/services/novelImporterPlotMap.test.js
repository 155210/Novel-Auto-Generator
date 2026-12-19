import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// core.js 和 plotMap.js 都是浏览器端 IIFE，直接 eval 后取全局对象
function load(file) {
    const src = readFileSync(new URL(`../../novelImporter/${file}`, import.meta.url), 'utf8');
    // eslint-disable-next-line no-eval
    (0, eval)(src);
}
load('core.js');
load('plotMap.js');
const C = globalThis.NovelImporterCore;
const M = globalThis.NovelImporterPlotMap;

function reply({ title = '标题', summary = '摘要', patches = '', judge, rewritten }) {
    const parts = [`<bt>${title}</bt>`, `<摘要>${summary}</摘要>`];
    if (rewritten !== undefined) parts.push(`<改写正文>${rewritten}</改写正文>`);
    else parts.push(`<补丁>\n${patches}\n</补丁>`);
    parts.push(`<改写判定>${JSON.stringify(judge || { 触发: false, 规则: '', 说明: '', 回归原文: false })}</改写判定>`);
    parts.push('<称呼></称呼>', '<世界书>{}</世界书>', '<表格>{}</表格>');
    return parts.join('\n');
}

const fill = (w) => `${w}。`.repeat(200);
const NOVEL = [
    '第一章 雨夜',
    '“你来了。”裘月寒笑道。',
    '路长远推门而入，裘月寒点了点头。',
    fill('雨声'),
    '第二章 同行',
    '“走吧。”长安道人笑道。',
    '路长远把玉佩送给了长安道人。',
    fill('风声'),
    '第三章 分别',
    '“再会。”裘月寒说道。',
    '路长远拔剑出手，一剑斩下，血光四溅。',
    fill('剑'),
].join('\n');

function makeEngine(responder, plan = {}, extra = {}) {
    const calls = [];
    const engine = C.createEngine({
        settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 1, aliasReplaceBy: 'text', tablesEnabled: false, ...extra },
        planFor: (i) => plan[i] || null,
        callModel: async (messages, info) => {
            calls.push({ messages, info });
            return responder(info.layer, messages[messages.length - 1].content, calls.length);
        },
    });
    engine.prepare(NOVEL);
    return { engine, calls };
}

describe('剧情地图：免费统计', () => {
    const { engine } = makeEngine(() => reply({}));
    const isTitle = (t) => C.isChapterTitle(t, C.safeRegex(C.DEFAULT_CHAPTER_REGEX));

    it('从「XX道」「XX点了点头」猜出人名', () => {
        const names = M.guessNames(engine.layers, { minCount: 1 }).map((x) => x.name);
        expect(names).toContain('裘月寒');
    });

    it('目录、出场、关键词、共现、新角色、节奏、长度', () => {
        const names = M.parseNameList('裘月寒 / 月寒\n路长远\n长安道人');
        const a = M.analyze(engine.layers, { names, keywords: ['送给'], isChapterTitle: isTitle });
        expect(a.rows.length).toBe(3);
        expect(a.rows[0].chapters).toEqual(['第一章 雨夜']);
        expect(a.rows[0].names['裘月寒']).toBe(2);
        expect(a.rows[1].keywords['送给']).toBe(1);
        expect(a.rows[0].pairs['裘月寒|路长远']).toBe(1);
        expect(a.rows[1].newNames).toEqual([]);
        expect(a.rows[2].pace).toBe('战斗');
        expect(a.chapters.length).toBe(3);
    });

    it('别名合计时不重复数（「月寒」不会把「裘月寒」再数一遍）', () => {
        const names = M.parseNameList('裘月寒/月寒');
        expect(M.nameCounts('裘月寒和月寒', names)).toEqual({ 裘月寒: 2 });
    });

    it('E2：账本事实里的人后面又大量出场，标出来', () => {
        const names = M.parseNameList('裘月寒');
        const a = M.analyze(engine.layers, { names, isChapterTitle: isTitle });
        const hints = M.conflictHints(a.rows, [{ text: '裘月寒没有被送走', layer: 0 }], names);
        expect(Object.keys(hints).map(Number)).toEqual([]);
        const hints2 = M.conflictHints(a.rows, [{ text: '裘月寒没有被送走', layer: -1 }], names);
        expect(hints2[0][0].names).toEqual(['裘月寒']);
    });
});

describe('剧情地图：规划数据', () => {
    it('setLayerPlan 清掉空字段，layerPlan 补默认值', () => {
        let p = M.normalizePlan(null);
        p = M.setLayerPlan(p, 3, { instruction: '改掉', bookmark: true });
        expect(p.layers[3]).toEqual({ instruction: '改掉', bookmark: true });
        p = M.setLayerPlan(p, 3, { instruction: '', bookmark: false });
        expect(p.layers[3]).toBeUndefined();
        expect(M.layerPlan(p, 3).instruction).toBe('');
    });

    it('预扫描回复解析', () => {
        const s = M.parseScanResponse('好的\n{"一句话":"送玉佩","摘要":"路长远送出玉佩","人物":["路长远"],"关系":[{"甲":"路长远","乙":"长安道人","变化":"结拜"}],"毒点":[{"雷点":"送女","证据":"送给了"}],"标签":["转折"]}', C.parseLooseJson);
        expect(s.oneLine).toBe('送玉佩');
        expect(s.relations[0]).toEqual({ a: '路长远', b: '长安道人', change: '结拜' });
        expect(s.toxic[0].rule).toBe('送女');
    });

    it('花费预估按字数算', () => {
        const est = M.estimateScanCost([{ paras: [{ text: '字'.repeat(1000) }] }], { estimateTokens: C.estimateTokens, inPrice: 1, outPrice: 2, outTokens: 100, overhead: 0 });
        expect(est.input).toBe(1100);
        expect(est.cost).toBe((1100 * 1 + 100 * 2) / 1e6);
    });

    it('并发池最多同时跑 n 个，全部跑完', async () => {
        let live = 0;
        let peak = 0;
        const done = [];
        await M.runPool([1, 2, 3, 4, 5], 2, async (x) => {
            live++;
            peak = Math.max(peak, live);
            await new Promise((r) => setTimeout(r, 5));
            done.push(x);
            live--;
        });
        expect(peak).toBe(2);
        expect(done.sort()).toEqual([1, 2, 3, 4, 5]);
    });

    it('AI 提议和新大纲的解析', () => {
        const sg = M.parseSuggestResponse('[{"层": 2, "接回": 3, "原因": "送女", "改法": "没送"}]', C.parseLooseJson);
        expect(sg).toEqual([{ layer: 1, resume: 2, reason: '送女', change: '没送' }]);
        const ol = M.parseOutlineResponse('{"方案":[{"名称":"A","各层":{"2":"新的第二层"}},{"名称":"B","各层":{}}]}', C.parseLooseJson);
        expect(ol).toEqual([{ name: 'A', layers: { 1: '新的第二层' } }]);
    });
});

describe('剧情地图：改写安排进引擎', () => {
    it('D1/D5：有指令和新大纲的层，提示词带上，并按剧情改写整层改写', async () => {
        const { engine, calls } = makeEngine(
            (layer) => (layer === 1 ? reply({ title: '改', rewritten: '新的第二层正文', judge: { 触发: true, 规则: '用户指令', 说明: '没送' } }) : reply({})),
            { 1: { instruction: '玉佩没有送出去', outline: '路长远收起玉佩' } },
        );
        await engine.run();
        const prompt = calls[1].messages[calls[1].messages.length - 1].content;
        expect(prompt).toContain('用户给这一层的改写安排');
        expect(prompt).toContain('玉佩没有送出去');
        expect(prompt).toContain('路长远收起玉佩');
        const floors = engine.renderFloors();
        expect(floors[1].body).toContain('新的第二层正文');
        expect(floors[1].divergenceStart).toBe(true);
    });

    it('D6：标了接回点的层写完就接回原文', async () => {
        const { engine } = makeEngine(
            (layer) => (layer === 0 ? reply({ rewritten: 'x', judge: { 触发: true, 规则: '送女', 说明: '改' } }) : layer === 1 ? reply({ rewritten: 'y', judge: { 触发: false } }) : reply({})),
            { 1: { resume: true } },
        );
        await engine.run();
        expect(engine.finalState().divergence.active).toBe(false);
        const floors = engine.renderFloors();
        expect(floors[2].divergence).toBeFalsy();
    });

    it('D11：跳过的层不调 AI、不出楼层', async () => {
        const { engine, calls } = makeEngine(() => reply({}), { 1: { skip: true } });
        await engine.run();
        expect(calls.map((c) => c.info.layer)).toEqual([0, 2]);
        expect(engine.renderFloors().map((f) => f.layer)).toEqual([0, 2]);
    });

    it('跳过的层不出空的剧情条目，也不进角色卡简介的摘要', async () => {
        const { engine } = makeEngine((layer) => reply({ summary: `摘要${layer + 1}` }), { 1: { skip: true } });
        await engine.run();
        const entries = Object.values(engine.exportWorldbook().entries).filter((e) => /^剧情/.test(e.comment || ''));
        expect(entries.length).toBe(2);
        expect(entries.every((e) => e.content.trim())).toBe(true);
        expect(engine.buildCardInfoRequest().prompt).not.toContain('第2层');
    });

    it('H3：审阅设成剧情改写时，有改写安排的层停下来', async () => {
        const { engine } = makeEngine(() => reply({ rewritten: 'z', judge: { 触发: true, 规则: '用户指令' } }), { 0: { instruction: '改' } }, { reviewMode: 'divergence' });
        await engine.run();
        expect(engine.reviewing).toBe(0);
    });

    it('E6：剧情改写中，前情提要带上改写起点以来的层', async () => {
        const { engine } = makeEngine((layer) => (layer === 0 ? reply({ summary: '第一层摘要', rewritten: 'x', judge: { 触发: true, 规则: '送女' } }) : reply({ summary: `摘要${layer + 1}`, rewritten: 'y' })));
        await engine.run();
        const p = engine.buildRequestFor(2).prompt;
        expect(p).toContain('第一层摘要');
        expect(p).toContain('前情提要');
    });
});

describe('剧情地图：搜原文和空章', () => {
    const { engine } = makeEngine(() => reply({}));
    const isTitle = (t) => C.isChapterTitle(t, C.safeRegex(C.DEFAULT_CHAPTER_REGEX));

    it('全书搜：命中数、层号、所在章节、前后文', () => {
        const r = M.searchLayers(engine.layers, '玉佩', { isChapterTitle: isTitle });
        expect(r.total).toBe(1);
        expect(r.hits[0].layer).toBe(1);
        expect(r.hits[0].chapter).toBe('第二章 同行');
        expect(r.hits[0].before).toBe('路长远把');
        expect(r.hits[0].after.startsWith('送给了')).toBe(true);
    });

    it('/正则/ 也能搜，坏正则不报错', () => {
        expect(M.searchLayers(engine.layers, '/裘.寒/').total).toBe(3);
        expect(M.searchLayers(engine.layers, '/(/').bad).toBe(true);
    });

    it('空章回原文找到位置和所在层', () => {
        const raw = '第一章 雨夜\n正文\n第二章 坏章\n本章未完，请到某某网站阅读\n第三章 分别\n正文';
        const layers = [{ index: 0, chapters: ['第一章 雨夜'] }, { index: 1, chapters: ['第三章 分别'] }];
        const r = M.locateEmptyChapters(raw, ['第二章 坏章'], layers, isTitle);
        expect(r[0]).toEqual({ title: '第二章 坏章', layer: 1, before: '第一章 雨夜\n正文', after: '本章未完，请到某某网站阅读', next: '第三章 分别' });
    });
});

describe('剧情地图：雷点判断', () => {
    it('提示词带主角和判断标准；涉及主角自己的毒点丢掉', () => {
        const p = M.buildScanPrompt({ index: 0, paras: [{ text: '正文' }] }, { protagonist: '祁铭', judgeNotes: C.TOXIC_JUDGE_NOTES });
        expect(p).toContain('本书主角是「祁铭」');
        expect(p).toContain('主角本人和她亲热');
        const r = M.parseScanResponse('{"毒点":[{"雷点":"NTR","涉及":"祁铭","证据":"x"},{"雷点":"NTR","涉及":"王二","证据":"y"}]}', C.parseLooseJson, { protagonist: '祁铭' });
        expect(r.toxic.map((t) => t.who)).toEqual(['王二']);
    });

    it('剧情改写规则也带判断标准', () => {
        const { engine } = makeEngine(() => reply({}), {}, { divergenceEnabled: true, protagonistName: '路长远' });
        const p = engine.buildRequestFor(0).prompt;
        expect(p).toContain('主角本人和她亲热');
        expect(p).toContain('本书主角是「路长远」');
    });
});

describe('剧情地图：自动认主角', () => {
    it('没填主角时让 AI 先判断；按各层投票；涉及 AI 认出的主角的毒点丢掉', () => {
        const p = M.buildScanPrompt({ index: 0, paras: [{ text: '正文' }] }, {});
        expect(p).toContain('写进 "主角"');
        const r = M.parseScanResponse('{"主角":"祁铭","毒点":[{"雷点":"NTR","涉及":"祁铭","证据":"x"}]}', C.parseLooseJson);
        expect(r.hero).toBe('祁铭');
        expect(r.toxic).toEqual([]);
        const plan = { layers: { 0: { scan: { hero: '祁铭' } }, 1: { scan: { hero: '祁铭' } }, 2: { scan: { hero: '林晚' } } } };
        expect(M.voteHero(plan)).toBe('祁铭');
        expect(M.voteHero({ layers: { 0: { scan: { hero: 'A' } }, 1: { scan: { hero: 'B' } } } })).toBe('');
    });

    it('引擎没认出主角时，剧情改写规则用预扫描认出的', () => {
        const { engine } = makeEngine(() => reply({}), {}, { divergenceEnabled: true, protagonistName: '', protagonistGuess: '祁铭' });
        expect(engine.buildRequestFor(0).prompt).toContain('本书主角是「祁铭」');
    });
});

describe('剧情地图：扫描失败', () => {
    it('失败原因记在层上，旧结果保留；成功后清掉', () => {
        let plan = M.setLayerPlan({}, 1, { scan: { oneLine: '旧' } });
        plan = M.setLayerPlan(plan, 1, { scanError: 'JSON 解析失败' });
        expect(M.layerPlan(plan, 1).scan.oneLine).toBe('旧');
        expect(M.layerPlan(plan, 1).scanError).toBe('JSON 解析失败');
        plan = M.setLayerPlan(plan, 1, { scan: { oneLine: '新' }, scanError: '' });
        expect(M.layerPlan(plan, 1).scanError).toBe('');
        expect(plan.layers[1].scanError).toBeUndefined();
    });
});

describe('剧情地图：日文总结', () => {
    it('认出没翻成中文的总结；提示词要求中文、带上额外要求', () => {
        expect(M.scanNotChinese({ oneLine: '主人公は森で魔物と戦った', summary: '' })).toBe(true);
        expect(M.scanNotChinese({ oneLine: '祁铭在森林里打败魔物', summary: '他拿到了「ポーション」' })).toBe(false);
        expect(M.scanNotChinese(null)).toBe(false);
        const p = M.buildScanPrompt({ index: 0, paras: [{ text: '正文' }] }, { extra: '人名翻成中文' });
        expect(p).toContain('所有内容用简体中文写');
        expect(p).toContain('## 额外要求\n人名翻成中文');
    });
});

describe('剧情地图：AI 提议带摘要和主角', () => {
    it('提示词里有摘要、雷点涉及人和证据、主角', () => {
        const layers = [{ index: 0, paras: [] }, { index: 1, paras: [] }];
        const plan = { layers: { 0: { scan: { oneLine: '一句话甲', summary: '详细摘要甲', characters: [], relations: [], toxic: [{ rule: 'NTR', who: '王二', evidence: '王二抱住林晚' }], tags: [] } } } };
        const p = M.buildSuggestPrompt(layers, plan, { protagonist: '路长远', judgeNotes: '判断标准X' });
        expect(p).toContain('本书主角是「路长远」');
        expect(p).toContain('详细摘要甲');
        expect(p).toContain('NTR（王二）：王二抱住林晚');
        expect(p).toContain('判断标准X');
        expect(p).toContain('第2层：（没扫描）');
    });
});

describe('剧情地图：人物原文写法', () => {
    it('扫描拆出原文写法；合进名单时新人带原文、老人补原文', () => {
        const r = M.parseScanResponse('{"人物":["真田夜云/真田夜雲","希娜／ヒナ","沙耶香"]}', C.parseLooseJson);
        expect(r.characters).toEqual(['真田夜云', '希娜', '沙耶香']);
        expect(r.nameForms).toEqual({ 真田夜云: ['真田夜雲'], 希娜: ['ヒナ'] });
        const m = M.mergeScanNames('沙耶香\n希娜', [r, { characters: ['希娜', '洛克'], nameForms: { 洛克: ['ロック'] } }], ['真田夜云']);
        expect(m.text).toBe('沙耶香\n希娜 / ヒナ\n洛克 / ロック');
        expect(m.added).toBe(1);
        expect(m.extended).toBe(1);
        expect(M.mergeScanNames(m.text, [r]).extended).toBe(0);
    });
});

describe('剧情地图：整体改写', () => {
    it('提示词带要求和摘要；解析出思路、新设定、改写点', () => {
        const layers = [{ index: 0, paras: [] }];
        const plan = { layers: { 0: { scan: { oneLine: '签契约', summary: '夜云和沙耶香签奴隶契约', characters: [], relations: [], toxic: [], tags: [] } } } };
        const p = M.buildOverallPrompt(layers, plan, { request: '去掉奴隶设定', protagonist: '夜云' });
        expect(p).toContain('去掉奴隶设定');
        expect(p).toContain('夜云和沙耶香签奴隶契约');
        expect(p).toContain('本书主角是「夜云」');
        const r = M.parseOverallResponse('{"思路":"改成伙伴","新设定":["契约改为雇佣"],"改写点":[{"层":1,"接回":3,"原因":"签契约","改法":"改成雇佣"}]}', C.parseLooseJson);
        expect(r.idea).toBe('改成伙伴');
        expect(r.facts).toEqual(['契约改为雇佣']);
        expect(r.points).toEqual([{ layer: 0, resume: 2, reason: '签契约', change: '改成雇佣' }]);
        expect(M.parseOverallResponse('{"思路":"x"}', C.parseLooseJson).points).toEqual([]);
    });
});

describe('剧情地图：整体方案按意见改', () => {
    it('改方案时带上上一版和历次意见', () => {
        const layers = [{ index: 0, paras: [] }];
        const plan = { layers: { 0: { scan: { oneLine: '签契约', summary: '', characters: [], relations: [], toxic: [], tags: [] } } } };
        const prev = { idea: '改成伙伴', facts: ['契约改为雇佣'], points: [{ layer: 0, resume: 2, reason: '签契约', change: '改成雇佣' }] };
        const p = M.buildOverallPrompt(layers, plan, { request: '去掉奴隶', prev, feedback: ['保留主仆但要自愿', '第1层过渡自然点'] });
        expect(p).toContain('这次是修改方案');
        expect(p).toContain('## 上一版方案');
        expect(p).toContain('- 契约改为雇佣');
        expect(p).toContain('第1层（第3层接回）：改成雇佣');
        expect(p).toContain('2. 第1层过渡自然点');
        expect(M.buildOverallPrompt(layers, plan, { request: '去掉奴隶' })).not.toContain('上一版方案');
    });
});

describe('剧情地图：搜大纲', () => {
    it('搜扫描结果和用户写的安排，按字段列出', () => {
        const layers = [{ index: 0, paras: [] }, { index: 1, paras: [] }];
        const plan = {
            layers: {
                0: { scan: { oneLine: '沙耶香成为奴隶', summary: '夜云和沙耶香签下奴隶契约，奴隶身份确定', characters: ['沙耶香'], relations: [], toxic: [], tags: [] } },
                1: { instruction: '去掉奴隶契约', note: '' },
            },
        };
        const r = M.searchPlan(layers, plan, '奴隶');
        expect(r.total).toBe(4);
        expect(r.hits.map((h) => `${h.layer}:${h.field}:${h.count}`)).toEqual(['0:一句话:1', '0:摘要:2', '1:改写指令:1']);
        expect(r.hits[1].match).toBe('奴隶');
        expect(M.searchPlan(layers, plan, '').total).toBe(0);
        expect(M.searchPlan(layers, plan, '/沙耶.香/').hits.length).toBe(0);
        expect(M.searchPlan(layers, plan, '/沙耶./').hits.map((h) => h.field)).toEqual(['一句话', '摘要', '人物']);
    });
});

describe('剧情地图：改写点逐层意见', () => {
    it('总意见和各层意见整理成一份', () => {
        const pts = [
            { layer: 1, change: '改成签雇佣契约', reason: '' },
            { layer: 5, change: '改成请求', reason: '' },
        ];
        const fb = { [M.pointKey(pts[1])]: '太软了，要有点主仆感' };
        expect(M.composeFeedback('整体再黑暗一点', pts, fb)).toBe('整体再黑暗一点\n对具体改写点的意见：\n- 第6层（原改法：改成请求）：太软了，要有点主仆感');
        expect(M.composeFeedback('', pts, fb)).toBe('对具体改写点的意见：\n- 第6层（原改法：改成请求）：太软了，要有点主仆感');
        expect(M.composeFeedback(' ', pts, {})).toBe('');
        expect(M.pointKey(pts[0])).not.toBe(M.pointKey({ layer: 1, change: '别的' }));
    });

    it('diffPoints：按意见改方案后标出改过、新增、去掉的改写点', () => {
        const prev = [
            { layer: 1, resume: 3, reason: '原因A', change: '改法A' },
            { layer: 5, resume: null, reason: '原因B', change: '改法B' },
            { layer: 9, resume: null, reason: '原因C', change: '改法C' },
        ];
        const next = [
            { layer: 1, resume: 3, reason: '原因A', change: '改法A' },
            { layer: 5, resume: 7, reason: '原因B', change: '改法B2' },
            { layer: 12, resume: null, reason: '原因D', change: '改法D' },
        ];
        const d = M.diffPoints(prev, next);
        expect(d.marks[M.pointKey(next[0])].kind).toBe('same');
        expect(d.marks[M.pointKey(next[1])]).toEqual({ kind: 'changed', old: prev[1] });
        expect(d.marks[M.pointKey(next[2])].kind).toBe('new');
        expect(d.removed).toEqual([prev[2]]);
        expect(d.counts).toEqual({ same: 1, changed: 1, new: 1, removed: 1 });
        // 只改了接回也算改过
        const d2 = M.diffPoints([prev[0]], [{ ...prev[0], resume: 4 }]);
        expect(d2.counts.changed).toBe(1);
        expect(M.diffPoints(null, next).counts.new).toBe(3);
    });
});

describe('复制全书原剧情', () => {
    it('每层一句话、摘要、人物、关系，没扫描的标出来', () => {
        const plan = { layers: { 0: { scan: { oneLine: '借伞', summary: '林夏借伞给主角。', characters: ['林夏'], relations: [{ a: '林夏', b: '主角', change: '认识' }], toxic: [] } } } };
        const d = M.plotDigest([{ index: 0 }, { index: 1 }], plan, { title: '雨夜' });
        expect(d.missing).toBe(1);
        expect(d.text).toContain('《雨夜》原剧情（按层整理，共 2 层，其中 1 层没扫描）');
        expect(d.text).toContain('第1层：借伞\n林夏借伞给主角。\n出场人物：林夏\n关系变化：林夏与主角认识');
        expect(d.text).toContain('第2层：（没扫描）');
    });
});

describe('只出后面层的方案：要看得到前面定下来的改动，采用时不动前面', () => {
    const PMx = globalThis.NovelImporterPlotMap;
    const layers = Array.from({ length: 10 }, (_, i) => ({ index: i }));
    it('提示词里带上前面的新设定和各层改法，并要求不能推翻；不限范围时不带', () => {
        let p = PMx.normalizePlan({});
        p = PMx.setLayerPlan(p, 2, { instruction: '师姐没有背叛\n改成两人联手', outline: '两人一起下山' });
        p = PMx.setLayerPlan(p, 7, { instruction: '范围里的旧指令' });
        const facts = [{ text: '宗门改成书院', from: 0 }, { text: '师姐活了下来', from: 3 }, { text: '宗门改成书院', from: 0 }];
        const a = PMx.buildOverallPrompt(layers, p, { request: '后面接着改', fromLayer: 6, facts });
        expect(a).toContain('## 前面已经定下来的改动（第 1 到第 6 层，已经生效）');
        expect(a.split('宗门改成书院').length).toBe(2);
        expect(a).toContain('（第 4 层起）师姐活了下来');
        expect(a).toContain('第3层：师姐没有背叛；改成两人联手；新大纲：两人一起下山');
        expect(a).not.toContain('范围里的旧指令');
        expect(a).toContain('不能推翻');
        expect(a.indexOf('前面已经定下来的改动')).toBeLessThan(a.indexOf('## 剧情地图'));
        expect(PMx.buildSuggestPrompt(layers, p, { fromLayer: 6, facts })).toContain('师姐活了下来');
        // 不限范围：和以前一样
        expect(PMx.buildOverallPrompt(layers, p, { request: '改', facts })).not.toContain('前面已经定下来');
        // 前面什么都没改：不加这一段，也不加那条要求
        const b = PMx.buildOverallPrompt(layers, PMx.normalizePlan({}), { request: '改', fromLayer: 6 });
        expect(b).not.toContain('前面已经定下来');
        expect(b).not.toContain('不能推翻');
        expect(b).toContain('只改第 7 层到第 10 层');
    });
    it('太长时保住离得近的', () => {
        let p = PMx.normalizePlan({});
        const many = Array.from({ length: 300 }, (_, i) => ({ index: i }));
        for (let i = 0; i < 250; i++) p = PMx.setLayerPlan(p, i, { instruction: `第${i + 1}层的改法`.padEnd(60, '改') });
        const t = PMx.settledText(many, p, { fromLayer: 250, maxChars: 2000 });
        expect(t.length).toBeLessThan(2400);
        expect(t).toContain('第250层：');
        expect(t).not.toContain('第1层：');
        expect(t).toContain('条略）');
    });
    it('采用后面层的新方案：前面层旧方案的指令和接回留着，范围里的旧指令换掉', () => {
        let p = PMx.normalizePlan({});
        p = PMx.bumpPlanGen(p);
        p = PMx.adoptPoint(p, { layer: 2, change: '旧版：第三层换成雨天', resume: 4 }, { overall: true }).plan;
        p = PMx.adoptPoint(p, { layer: 7, change: '旧版：第八层加一场比试' }, { overall: true }).plan;
        p = PMx.bumpPlanGen(p);
        const r = PMx.adoptPoint(p, { layer: 8, change: '新版：第九层接着雨天写' }, { overall: true, minLayer: 6 });
        p = r.plan;
        expect(PMx.layerPlan(p, 2).instruction).toBe('旧版：第三层换成雨天');
        expect(PMx.layerPlan(p, 4).resume).toBe(true);
        expect(PMx.layerPlan(p, 7).instruction).toBe('');
        expect(PMx.layerPlan(p, 8).instruction).toBe('新版：第九层接着雨天写');
        expect(r.replaced.layers.join(',')).toBe('7');
        // 之后再出全书方案，前面那条旧的照样会被换掉
        p = PMx.bumpPlanGen(p);
        p = PMx.adoptPoint(p, { layer: 0, change: '全书新版' }, { overall: true }).plan;
        expect(PMx.layerPlan(p, 2).instruction).toBe('');
        expect(PMx.layerPlan(p, 8).instruction).toBe('');
    });
});

describe('采用整体方案改写点：改方案后再采用会换掉旧版', () => {
    const PMx = globalThis.NovelImporterPlotMap;
    it('旧版写进去的指令和接回被撤掉，手写的和单独提议的留着', () => {
        let p = PMx.normalizePlan({});
        p = PMx.setLayerPlan(p, 2, { instruction: '我自己写的' });
        p = PMx.bumpPlanGen(p);
        p = PMx.adoptPoint(p, { layer: 2, change: '旧版：第三层换成雨天', resume: 4 }, { overall: true }).plan;
        p = PMx.adoptPoint(p, { layer: 6, change: '旧版：第七层加一场比试' }, { overall: true }).plan;
        p = PMx.adoptPoint(p, { layer: 8, change: '单独提议：第九层删掉配角' }).plan;
        expect(PMx.layerPlan(p, 2).instruction).toBe('我自己写的\n旧版：第三层换成雨天');
        expect(PMx.layerPlan(p, 4).resume).toBe(true);
        p = PMx.bumpPlanGen(p);
        const r = PMx.adoptPoint(p, { layer: 2, change: '新版：第三层换成雪天' }, { overall: true });
        p = r.plan;
        expect(PMx.layerPlan(p, 2).instruction).toBe('我自己写的\n新版：第三层换成雪天');
        expect(PMx.layerPlan(p, 6).instruction).toBe('');
        expect(PMx.layerPlan(p, 4).resume).toBe(false);
        expect(PMx.layerPlan(p, 8).instruction).toBe('单独提议：第九层删掉配角');
        expect(r.replaced.layers.join(',')).toBe('2,6');
        // 同一版里再采用别的不会再撤
        const r2 = PMx.adoptPoint(p, { layer: 6, change: '新版：第七层加一场比试' }, { overall: true });
        expect(r2.replaced.layers).toHaveLength(0);
        expect(PMx.layerPlan(r2.plan, 2).instruction).toBe('我自己写的\n新版：第三层换成雪天');
    });
    it('旧指令被手改过就不动，计进 kept', () => {
        let p = PMx.bumpPlanGen(PMx.normalizePlan({}));
        p = PMx.adoptPoint(p, { layer: 1, change: '旧版指令' }, { overall: true }).plan;
        p = PMx.setLayerPlan(p, 1, { instruction: '旧版指令（我改过）'.replace('旧版指令', '旧版的指令') });
        p = PMx.bumpPlanGen(p);
        const r = PMx.adoptPoint(p, { layer: 1, change: '新版指令' }, { overall: true });
        expect(r.replaced.kept).toBe(1);
        expect(PMx.layerPlan(r.plan, 1).instruction).toBe('旧版的指令（我改过）\n新版指令');
    });
});

describe('老版本采用的指令补记、清空改写指令', () => {
    const PMx = globalThis.NovelImporterPlotMap;
    it('改方案时把上一版还留在指令里的改写点补记上，下次采用撤掉', () => {
        let p = PMx.normalizePlan({});
        p = PMx.setLayerPlan(p, 3, { instruction: '手写的\n老版本采用的一条' });
        p = PMx.bumpPlanGen(p, [{ layer: 3, change: '老版本采用的一条' }, { layer: 5, change: '没采用的' }]);
        expect(p.adopted).toHaveLength(1);
        const r = PMx.adoptPoint(p, { layer: 3, change: '新的一条' }, { overall: true });
        expect(PMx.layerPlan(r.plan, 3).instruction).toBe('手写的\n新的一条');
    });
    it('清空所有层的改写指令，其他字段不动', () => {
        let p = PMx.normalizePlan({});
        p = PMx.setLayerPlan(p, 1, { instruction: 'a', resume: true });
        p = PMx.setLayerPlan(p, 2, { instruction: 'b' });
        const r = PMx.clearAllInstructions(p);
        expect(r.count).toBe(2);
        expect(PMx.layerPlan(r.plan, 1).instruction).toBe('');
        expect(PMx.layerPlan(r.plan, 1).resume).toBe(true);
    });
});

describe('剧情地图：AI 提议的层号和发出去的地图大小', () => {
    it('层号超出这本书层数的改写点不收，接回超出范围的当成没写', () => {
        const raw = JSON.stringify([
            { 层: 2, 接回: 3, 改法: '甲' },
            { 层: 9, 接回: 12, 改法: '乙' },
            { 层: 3, 接回: 99, 改法: '丙' },
            { 层: 3, 接回: 1, 改法: '丁' },
        ]);
        const list = M.parseSuggestResponse(raw, null, 5);
        expect(list.map((x) => x.change)).toEqual(['甲', '丙', '丁']);
        expect(list.dropped).toBe(1);
        expect(list.map((x) => x.resume)).toEqual([2, null, null]);
        // 不给层数时照旧全收
        expect(M.parseSuggestResponse(raw).length).toBe(4);
        const ov = M.parseOverallResponse(JSON.stringify({ 思路: '想法', 新设定: ['设定一'], 改写点: JSON.parse(raw) }), null, 5);
        expect(ov.points.length).toBe(3);
        expect(ov.points.dropped).toBe(1);
    });

    it('限定从第几层开始：提示词里写明范围，前面的改写点不收；不限定时和以前一样', () => {
        const layers = Array.from({ length: 10 }, (_, i) => ({ index: i }));
        const plan = M.normalizePlan(null);
        const a = M.buildOverallPrompt(layers, plan, { request: '改设定', fromLayer: 6 });
        expect(a).toContain('只改第 7 层到第 10 层');
        expect(a).toContain('第 1 到第 6 层已经定稿');
        expect(M.buildSuggestPrompt(layers, plan, { fromLayer: 6 })).toContain('只改第 7 层到第 10 层');
        for (const from of [0, undefined, 10, 99]) {
            expect(M.buildOverallPrompt(layers, plan, { request: '改设定', fromLayer: from })).not.toContain('已经定稿');
            expect(M.buildSuggestPrompt(layers, plan, { fromLayer: from })).not.toContain('已经定稿');
        }
        const raw = JSON.stringify([{ 层: 3, 改法: '前面的' }, { 层: 7, 接回: 8, 改法: '新章节的' }, { 层: 12, 改法: '超出的' }]);
        const list = M.parseSuggestResponse(raw, null, 10, 6);
        expect(list.map((x) => x.change)).toEqual(['新章节的']);
        expect([list.early, list.dropped]).toEqual([1, 1]);
        const all = M.parseSuggestResponse(raw, null, 10);
        expect(all.map((x) => x.change)).toEqual(['前面的', '新章节的']);
        expect(all.early).toBe(0);
        const ov = M.parseOverallResponse(JSON.stringify({ 思路: 'x', 新设定: [], 改写点: JSON.parse(raw) }), null, 10, 6);
        expect(ov.points.map((x) => x.layer)).toEqual([6]);
        expect(ov.points.early).toBe(1);
    });

    it('剧情地图太长时一级一级压到上限以内，短的不动', () => {
        const layers = Array.from({ length: 400 }, (_, i) => ({ index: i }));
        let plan = M.normalizePlan(null);
        for (const l of layers) {
            plan = M.setLayerPlan(plan, l.index, {
                scan: { oneLine: `第${l.index}层发生的一句话概括`, summary: '这一层的详细摘要。'.repeat(30), toxic: l.index % 50 === 0 ? [{ rule: '雷点甲', who: '某人', evidence: '证据' }] : [], characters: [], relations: [] },
            });
        }
        const full = M.mapLinesFit(layers, plan, 10000000);
        expect(full.level).toBe(0);
        const mixed = M.mapLinesFit(layers, plan, full.chars - 1);
        expect(mixed.level).toBe(1);
        expect(mixed.chars < full.chars).toBe(true);
        expect(mixed.text).toContain('证据');
        const brief = M.mapLinesFit(layers, plan, mixed.chars - 1);
        expect(brief.level).toBe(2);
        expect(brief.text).not.toContain('证据');
        const cut = M.mapLinesFit(layers, plan, 6000);
        expect(cut.level).toBe(3);
        expect(cut.text.length <= 6000).toBe(true);
        expect(cut.text.split('\n').length).toBe(400);
        const prompt = M.buildOverallPrompt(layers, plan, { request: '改个设定', maxChars: brief.chars });
        expect(prompt).toContain(brief.text);
        expect(prompt.length < brief.chars + 3000).toBe(true);
        expect(M.buildSuggestPrompt(layers, plan, { maxChars: brief.chars })).toContain(brief.text);
    });
});
