import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// proofread.js、core.js 是浏览器端 IIFE，直接 eval 后取全局对象（proofread.js 先加载）
function load(file) {
    const src = readFileSync(new URL(`../../novelImporter/${file}`, import.meta.url), 'utf8');
    // eslint-disable-next-line no-eval
    (0, eval)(src);
}
load('proofread.js');
load('core.js');
const P = globalThis.NovelImporterProofread;
const C = globalThis.NovelImporterCore;

const JA = [
    'プロローグ',
    '　俺は目を覚ました。',
    '　空は青かった。',
    '',
    '第1話　出会い',
    '「君は誰だ？」と俺は聞いた。',
    '　彼女は笑った。',
    '第2話　旅立ち',
    '　二人は村を出た。',
    '　風が強かった。',
    '第3話　森',
    '　森は暗かった。',
].join('\n');

const ZH = [
    '译者的话：本人翻译水平有限，（）里的句子是我拿不准的，请见谅。',
    '',
    '序章',
    '　　我醒了过来。',
    '　　天空很蓝。',
    '',
    '第1话　相遇',
    '“你是谁？”她问道。',
    '　　（她哭了。）',
    '第2话　启程',
    '　　两人离开了村子。',
    '第3话　森林',
    '　　森林很暗。',
].join('\n');

function setup() {
    const sl = P.normalizeLines(JA);
    const tl = P.normalizeLines(ZH);
    const sc = P.splitChapters(sl, P.DEFAULT_SOURCE_CHAPTER_REGEX);
    const tc = P.splitChapters(tl, P.DEFAULT_TARGET_CHAPTER_REGEX);
    const al = P.alignChapters(sc, tc);
    return { sl, tl, sc, tc, al };
}

describe('对照原文：章节对齐', () => {
    it('认出日文和中文的章节标题和章号', () => {
        expect(P.chapterKey('第1話　出会い')).toEqual({ num: 1 });
        expect(P.chapterKey('第十二话 森林')).toEqual({ num: 12 });
        expect(P.chapterKey('１２話 タイトル')).toEqual({ num: 12 });
        expect(P.chapterKey('プロローグ')).toEqual({ kind: 'P' });
        expect(P.chapterKey('序章')).toEqual({ kind: 'P' });
        expect(P.chapterKey('尾声')).toEqual({ kind: 'E' });
    });

    it('译者前言单独算一段，不和原文对上', () => {
        const { sc, tc, al } = setup();
        expect(sc.map((c) => c.title)).toEqual(['プロローグ', '第1話　出会い', '第2話　旅立ち', '第3話　森']);
        expect(tc[0].title).toBe('');
        expect(al.pairs.map((p) => [p.s, p.t])).toEqual([
            [0, 1],
            [1, 2],
            [2, 3],
            [3, 4],
        ]);
        expect(al.onlyTarget).toEqual([0]);
        expect(al.onlySource).toEqual([]);
    });

    it('译文少了一章时按章号对，不会整体错位', () => {
        const sl = P.normalizeLines(JA);
        const tl = P.normalizeLines(ZH.replace(/第2话　启程\n　　两人离开了村子。\n/, ''));
        const sc = P.splitChapters(sl, P.DEFAULT_SOURCE_CHAPTER_REGEX);
        const tc = P.splitChapters(tl, P.DEFAULT_TARGET_CHAPTER_REGEX);
        const al = P.alignChapters(sc, tc);
        const titles = al.pairs.map((p) => [sc[p.s].title, tc[p.t].title]);
        expect(titles.some(([a, b]) => a === '第3話　森' && b === '第3话　森林')).toBe(true);
        expect(al.onlySource.map((i) => sc[i].title)).toEqual(['第2話　旅立ち']);
    });
});


describe('对照原文：整章分层', () => {
    const chap = (n, len) => [`第${n}话 标题`, ...Array.from({ length: len / 100 }, (_x, k) => `第${n}章第${k}段`.padEnd(100, '字'))];
    it('只在章节标题处切，到字数附近看下一章长短上下浮动', () => {
        const paras = [...chap(1, 8000), ...chap(2, 8000), ...chap(3, 8000), ...chap(4, 3000), ...chap(5, 8000)];
        const layers = C.splitLayers(paras, { layerChars: 15000, chapterRegex: C.DEFAULT_CHAPTER_REGEX, wholeChapters: true });
        for (const l of layers) expect(/^第\d+话/.test(l.paras[0].text)).toBe(true);
        // 第1+2章 16000 到字数就切；第3章 8000 + 第4章 3000 = 11000 还不到，加第5章 19000 超出太多，提前切
        expect(layers.map((l) => l.chapters.length)).toEqual([2, 2, 1]);
    });

    it('一章超长也不拆', () => {
        const paras = [...chap(1, 40000), ...chap(2, 8000)];
        const layers = C.splitLayers(paras, { layerChars: 15000, chapterRegex: C.DEFAULT_CHAPTER_REGEX, wholeChapters: true });
        expect(layers[0].chapters).toEqual(['第1话 标题']);
    });

    it('章节标题没认出来时不会出几十万字的一层，到 3 倍字数按段切', () => {
        const paras = [...chap(1, 2000), ...Array.from({ length: 1000 }, (_x, k) => `没认出标题的正文${k}`.padEnd(100, '字'))];
        const layers = C.splitLayers(paras, { layerChars: 15000, chapterRegex: C.DEFAULT_CHAPTER_REGEX, wholeChapters: true });
        expect(Math.max(...layers.map((l) => l.chars))).toBeLessThan(15000 * 3.1);
    });
});

describe('对照原文：并进每层处理', () => {
    const NOVEL = ['第1话　相遇', '“你是谁？”她问道。', '（她哭了。）', '雨一直下。', '第2话　启程', '两人离开了村子。'].join('\n');
    const SOURCE = ['第1話　出会い', '「君は誰だ？」と俺は聞いた。', '彼女は笑った。', '雨が降り続いた。', '第2話　旅立ち', '二人は村を出た。'].join('\n');
    const reply = (extra) =>
        `<bt>标题</bt>\n<摘要>摘要</摘要>\n<补丁>\nP4 | 雨一直下。 | +雨声淅沥。\n</补丁>\n<校对>\n${extra}\n</校对>\n<改写判定>{"触发": false}</改写判定>\n<称呼></称呼>\n<世界书>{"角色": {"路长远": {"关键词": ["路长远"], "内容": "主角"}}}</世界书>\n<表格>{}</表格>`;
    function makeEngine(fixes) {
        const calls = [];
        const engine = C.createEngine({
            settings: { layerChars: 500, reviewMode: 'off', retries: 0, protagonistName: '路长远' },
            compareSource: SOURCE,
            callModel: async (messages, info) => {
                calls.push({ messages, info });
                return reply(info.layer === 0 ? fixes : '无');
            },
        });
        engine.prepare(NOVEL);
        return { engine, calls };
    }

    it('提示词带这层对应的原文章节、存疑句和 <校对> 格式，世界书和补丁照常', () => {
        const { engine } = makeEngine('无');
        const prompt = engine.buildRequestFor(0).prompt;
        expect(prompt).toContain('<对照原文>');
        expect(prompt).toContain('「君は誰だ？」と俺は聞いた。');
        expect(prompt).toContain('（她哭了。）');
        expect(prompt).toContain('<校对>');
        expect(prompt).toContain('补丁规则');
        expect(prompt).toContain('<世界书>');
        // 第一层只带第1話，第2話在下一层
        if (engine.layers.length > 1) expect(prompt).not.toContain('二人は村を出た');
        const info = engine.compareInfo();
        expect(info.pairs.length).toBe(2);
    });

    it('校对改动和扩写补丁一起进楼层，可以单条撤销', async () => {
        const { engine } = makeEngine(['P2 | “你是谁？”她问道。 | =“你是谁？”我问道。 // 误译：问话的是俺', 'P3 | （她哭了。） | =她笑了。 // 存疑句：笑った是笑'].join('\n'));
        await engine.run();
        const r = engine.results[0];
        expect(r.status).toBe('done');
        const body = r.finalParas.join('\n');
        expect(body).toContain('“你是谁？”我问道。');
        expect(body).toContain('她笑了。');
        expect(body).not.toContain('（她哭了。）');
        expect(body).toContain('雨一直下。雨声淅沥。');
        const fixes = r.parsed.patches.map((p, k) => ({ p, k })).filter((x) => x.p.fix);
        expect(fixes.map((x) => x.p.fix.type)).toEqual(['误译', '存疑句']);
        const nr = engine.revertFix(0, fixes[1].k);
        expect(nr.finalParas.join('\n')).toContain('（她哭了。）');
        expect(nr.finalParas.join('\n')).toContain('我问道');
        expect(nr.parsed.patches[fixes[1].k].reverted).toBe(true);
        // 撤销可以退回
        engine.undoLayer(0);
        expect(engine.results[0].finalParas.join('\n')).toContain('她笑了。');
    });

    it('没选原文时提示词和以前一样', () => {
        const engine = C.createEngine({ settings: { layerChars: 500 }, callModel: async () => '' });
        engine.prepare(NOVEL);
        expect(engine.buildRequestFor(0).prompt).not.toContain('对照原文');
    });

    it('<校对> 行的类型和说明', () => {
        const r = C.parseFixLines('P3 | 原句 | =新句 // 不通顺：读不懂\nP5 | 前一句 | +补译 // 漏了一句\n无');
        expect(r.patches.map((p) => [p.op, p.fix.type])).toEqual([
            ['replace', '不通顺'],
            ['after', '漏译'],
        ]);
    });
});

describe('整层正文里的占位行', () => {
    const Cx = globalThis.NovelImporterCore;
    it('认出占位行，不误伤正常括号旁白', () => {
        const t = '他走进房间。\n（此段已被改写补丁替换）\n（她心想：今天真冷）\n【此处省略】\n（同原文，略）\n(小声)';
        const r = Cx.findPlaceholderLines(t);
        expect(r.join('|')).toBe('（此段已被改写补丁替换）|【此处省略】|（同原文，略）');
    });
    it('翻译层正文里有占位行算失败，要重写', () => {
        const raw = '<bt>标题</bt><摘要>摘要</摘要><正文>\n第一段译文。\n（此段已被改写补丁替换）\n第三段译文。\n</正文>';
        const r = Cx.parseLayerResponse(raw, { translate: true, bodyTag: '正文', sourceChars: 20 });
        expect(r.ok).toBe(false);
        expect(r.errors.some((e) => e.includes('占位文字'))).toBe(true);
    });
});

describe('整层正文里抄进来的 [P段号]', () => {
    const Cx = globalThis.NovelImporterCore;
    it('两行以上行首带 [P数字] 就去掉，单独一处不动', () => {
        expect(Cx.stripParaLabels('[P1]第一段。\n[P2]第二段。\n第三段。')).toBe('第一段。\n第二段。\n第三段。');
        expect(Cx.stripParaLabels('[P1]只有一处。\n第二段。')).toBe('[P1]只有一处。\n第二段。');
    });
    it('改写正文里的段号进不了楼层', () => {
        const raw = '<bt>标题</bt><摘要>摘要</摘要><改写判定>{"触发": true, "规则": "x"}</改写判定><改写正文>\n[P1]第一段改好了。\n[P2]第二段也改了。\n</改写正文>';
        const r = Cx.parseLayerResponse(raw, { sourceChars: 20 });
        expect(r.rewrittenText.trim()).toBe('第一段改好了。\n第二段也改了。');
        expect(r.rewrittenText.includes('[P')).toBe(false);
    });
    it('补丁内容开头带 [P段号] 也去掉', () => {
        const r = Cx.parseLayerResponse('<bt>t</bt><摘要>s</摘要><补丁>\nP3 | 锚点 | ++[P3]新的一段\n</补丁>', {});
        expect(r.patches[0].text).toBe('新的一段');
    });
});

describe('思考段里的标签不算正式输出', () => {
    const Cx = globalThis.NovelImporterCore;
    it('思考里提到 <改写正文>…</改写正文>，正式输出是补丁：按补丁处理', () => {
        const raw = '<thinking>格式是 <改写正文>…</改写正文>，这层只改几段，用补丁。</thinking>\n<bt>标题</bt><摘要>摘要</摘要><补丁>\nP3 | 锚点 | +补充一句\n</补丁>';
        const r = Cx.parseLayerResponse(raw, {});
        expect(r.ok).toBe(true);
        expect(r.patches).toHaveLength(1);
        expect(r.rewrittenText).toBe(null);
    });
    it('思考没闭合或后面没有正式输出，用整段', () => {
        expect(Cx.dropThinking('<bt>t</bt></thinking>没有了')).toBe('<bt>t</bt></thinking>没有了');
        expect(Cx.dropThinking('<think>x</think><bt>t</bt>')).toBe('<bt>t</bt>');
    });
});

describe('正文本身被 <正文> 标签包着', () => {
    const Cx = globalThis.NovelImporterCore;
    it('去掉标签、留下正文，其他标签块照旧挪出去', () => {
        const r = Cx.splitBodyBlocks('<TimeFormat>\n早上\n</TimeFormat>\n<正文>\n第一段。\n第二段。\n</正文>', '正文');
        expect(r.body.trim()).toBe('第一段。\n第二段。');
        expect(r.extras.join('|')).toBe('<TimeFormat>\n早上\n</TimeFormat>');
    });
});
