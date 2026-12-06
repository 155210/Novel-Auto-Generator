import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// proofread.js 是浏览器端 IIFE，直接 eval 后取全局对象
const src = readFileSync(new URL('../../novelImporter/proofread.js', import.meta.url), 'utf8');
// eslint-disable-next-line no-eval
(0, eval)(src);
const P = globalThis.NovelImporterProofread;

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

function setup(target = 2000) {
    const sl = P.normalizeLines(JA);
    const tl = P.normalizeLines(ZH);
    const sc = P.splitChapters(sl, P.DEFAULT_SOURCE_CHAPTER_REGEX);
    const tc = P.splitChapters(tl, P.DEFAULT_TARGET_CHAPTER_REGEX);
    const al = P.alignChapters(sc, tc);
    const layers = P.buildLayers(al.pairs, sc, tc, target);
    return { sl, tl, sc, tc, al, layers };
}

describe('译文校对：章节', () => {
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

describe('译文校对：分层', () => {
    it('多章拼一层，不在章中间切', () => {
        const chap = (n, k) => ({ title: `第${n}话`, start: n * 10, end: n * 10 + 10, chars: k, key: { num: n } });
        const src = [1, 2, 3, 4, 5, 6].map((n) => chap(n, 9000));
        const tgt = [1, 2, 3, 4, 5, 6].map((n) => chap(n, 8000));
        const al = P.alignChapters(src, tgt);
        const layers = P.buildLayers(al.pairs, src, tgt, 20000);
        // 8000+8000 = 16000，再加一章 24000 没超过 1.2 倍，到 2 万切
        expect(layers.map((l) => [l.from, l.to])).toEqual([
            [0, 2],
            [3, 5],
        ]);
    });

    it('一章超长单独成层，结尾太短的并进上一层', () => {
        const chap = (n, k) => ({ title: `第${n}话`, start: n, end: n + 1, chars: k, key: { num: n } });
        const src = [chap(1, 50000), chap(2, 15000), chap(3, 3000)];
        const tgt = [chap(1, 50000), chap(2, 15000), chap(3, 3000)];
        const al = P.alignChapters(src, tgt);
        const layers = P.buildLayers(al.pairs, src, tgt, 20000);
        expect(layers.map((l) => [l.from, l.to])).toEqual([
            [0, 0],
            [1, 2],
        ]);
    });
});

describe('译文校对：提示词、解析和替换', () => {
    it('提示词带原文、编号的译文和括号里的存疑句', () => {
        const { sl, tl, sc, tc, al, layers } = setup();
        const content = P.layerContent(layers[0], al.pairs, sc, tc, sl, tl);
        const prompt = P.buildPrompt(content, { glossary: [{ source: '俺', target: '我' }] });
        expect(prompt).toContain('「君は誰だ？」と俺は聞いた。');
        expect(/T\d+ “你是谁？”她问道。/.test(prompt)).toBe(true);
        expect(prompt).toContain('（她哭了。）');
        expect(prompt).toContain('俺 → 我');
        expect(prompt).not.toContain('译者的话');
    });

    it('解析回复、定位并替换，其余一个字不动', () => {
        const { sl, tl, sc, tc, al, layers } = setup();
        const content = P.layerContent(layers[0], al.pairs, sc, tc, sl, tl);
        const nAsk = content.paras.find((p) => p.text.startsWith('“你是谁')).n;
        const nDoubt = content.paras.find((p) => p.text.startsWith('（她哭')).n;
        const raw = `好的，我来校对。
<校对>
@@ T${nAsk} | 误译
原文：「君は誰だ？」と俺は聞いた。
现译：“你是谁？”她问道。
改为：“你是谁？”我问道。
说明：问话的是「俺」，不是她
@@ T${nDoubt} | 存疑句
原文：彼女は笑った。
现译：（她哭了。）
改为：她笑了。
说明：笑った是笑
</校对>
<新术语>
彼女 → 她
</新术语>`;
        const r = P.parseReply(raw);
        expect(r.ok).toBe(true);
        expect(r.items).toHaveLength(2);
        expect(r.items[1].type).toBe('存疑句');
        expect(r.terms).toEqual([{ source: '彼女', target: '她', note: '' }]);
        const items = r.items.map((it, id) => ({ ...it, id, status: 'ok', at: P.locate(it, content.paras, tl) }));
        expect(items.every((it) => it.at)).toBe(true);
        const out = P.applyItems(tl, items);
        expect(out.applied).toBe(2);
        expect(out.lines).toContain('“你是谁？”我问道。');
        expect(out.lines).toContain('　　她笑了。'); // 缩进保留
        expect(out.lines[0]).toBe(tl[0]);
        expect(out.text.split('\n')).toHaveLength(tl.length);
    });

    it('AI 抄错标点时宽松找到，并把括号一起换掉', () => {
        const lines = ['　　（她哭了。）后面还有'];
        const paras = [{ n: 1, line: 0, text: lines[0].trim() }];
        const at = P.locate({ n: 1, find: '(她哭了)' }, paras, lines);
        expect(at).toBeTruthy();
        expect(lines[0].substr(at.pos, at.len)).toBe('（她哭了。）');
    });

    it('没有问题时返回空，没有标签算失败', () => {
        const r = P.parseReply('<校对>无</校对>');
        expect(r.ok).toBe(true);
        expect(r.items).toHaveLength(0);
        expect(P.parseReply('抱歉，我无法处理').ok).toBe(false);
    });

    it('重叠的修改只用第一条，没采用的不换', () => {
        const lines = ['abcdef'];
        const items = [
            { id: 1, status: 'ok', at: { line: 0, pos: 0, len: 3, orig: 'abc' }, replace: 'X' },
            { id: 2, status: 'ok', at: { line: 0, pos: 2, len: 2, orig: 'cd' }, replace: 'Y' },
            { id: 3, status: 'no', at: { line: 0, pos: 4, len: 2, orig: 'ef' }, replace: 'Z' },
            { id: 4, status: 'ok', at: { line: 0, pos: 4, len: 2, orig: 'ef' }, replace: 'Q', edit: 'W' },
        ];
        const r = P.applyItems(lines, items);
        expect(r.text).toBe('XdW');
        expect(r.skipped.map((s) => s.id)).toEqual([2]);
    });

    it('术语合并不覆盖已有译名', () => {
        const r = P.mergeGlossary([{ source: 'アリス', target: '爱丽丝' }], [
            { source: 'アリス', target: '艾莉丝' },
            { source: 'ボブ', target: '鲍勃' },
        ]);
        expect(r.list.map((t) => t.target)).toEqual(['爱丽丝', '鲍勃']);
        expect(r.added).toHaveLength(1);
    });
});
