import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import * as TXT from '../../txtToWorldbook/services/presetImportService.js';

// novelImporter/core.js 是浏览器端 IIFE，不碰 DOM，直接 eval 后取全局对象
function loadCore() {
    const src = readFileSync(new URL('../../novelImporter/core.js', import.meta.url), 'utf8');
    // eslint-disable-next-line no-eval
    (0, eval)(src);
    return globalThis.NovelImporterCore;
}

const C = loadCore();

// 和用户的记忆表格模板同结构（精简了列）
const TEMPLATE = C.parseTableTemplate({
    tableStructure: [
        { tableName: '时空表格', enable: true, columns: ['日期', '时间', '地点（当前描写）', '此地角色'] },
        { tableName: '角色特征表格', enable: true, columns: ['角色名', '身体特征', '性格', '职业'] },
        { tableName: '角色与<user>社交表格', enable: true, columns: ['角色名', '对<user>关系', '对<user>态度'] },
        { tableName: '事件历史', enable: true, columns: ['事件', '日期', '地点', '情绪'] },
        { tableName: '大总结', enable: true, columns: ['内容'] },
        { tableName: '新模板_w7Xf', enable: false, columns: [null] },
    ],
});

function reply({ title = '标题', summary = '摘要', patches = '', judge, alias = '', wb = {}, tb = {}, rewritten, big }) {
    const parts = [`<bt>${title}</bt>`, `<摘要>${summary}</摘要>`];
    if (rewritten !== undefined) parts.push(`<改写正文>${rewritten}</改写正文>`);
    else parts.push(`<补丁>\n${patches}\n</补丁>`);
    parts.push(`<改写判定>${JSON.stringify(judge || { 触发: false, 规则: '', 说明: '', 回归原文: false })}</改写判定>`);
    parts.push(`<称呼>${alias}</称呼>`);
    parts.push(`<世界书>${JSON.stringify(wb)}</世界书>`);
    parts.push(`<表格>${JSON.stringify(tb)}</表格>`);
    if (big !== undefined) parts.push(`<大总结>${big}</大总结>`);
    return parts.join('\n');
}

describe('清洗与分层', () => {
    it('去掉广告行和紧挨着的广告标题', () => {
        const raw = '正文一。\n修仙界只有妖女了是吗\n请收藏：\nwww.example.com\n正文二。';
        const r = C.cleanText(raw, C.DEFAULT_AD_PATTERNS, true);
        expect(r.text.split('\n').filter(Boolean)).toEqual(['正文一。', '正文二。']);
    });

    it('夹在分隔线中间的章节标题不会被当成广告标题删掉', () => {
        const body = '路长远推门走进古庙，雨水顺着伞骨往下滴，庙里的火堆早就灭了，只剩一点青烟。';
        const raw = `正文。\n====\n2.识时务的仙子\n====\n${body}`;
        const r = C.cleanText(raw, C.DEFAULT_AD_PATTERNS, true, C.DEFAULT_CHAPTER_REGEX);
        expect(r.text.split('\n').filter(Boolean)).toEqual(['正文。', '2.识时务的仙子', body]);
    });

    it('盗版源整章换成的重复垃圾段、行内水印、空章都能清掉', () => {
        const junk = (w) => `我今年２２岁，是一个大学的学生，全班一共３０人${w}\n她矜持了一下就同意了，我们沿著小路边走边聊${w}`;
        const raw = [
            '第一卷 山村',
            '1.雨夜',
            '路长远走进古庙。bg90○ cc',
            '“嗯。”',
            '“嗯。”',
            '“嗯。”',
            '2.垃圾一',
            junk('lysh8○ cc'),
            '3.垃圾二',
            junk('xunbeiyi8点cc'),
            '4.垃圾三',
            junk('bq46♟cc'),
            '偶尔混进来的一行别的话也一起删',
            '5.正文',
            '夏怜雪回头看他。',
        ].join('\n');
        const s = C.DEFAULT_SETTINGS;
        const r = C.cleanText(raw, s.adPatterns, true, s.chapterRegex, {
            inlinePatterns: s.inlineAdPatterns,
            repeatLimit: s.repeatParaLimit,
            repeatMinChars: s.repeatParaMinChars,
        });
        expect(r.text.split('\n').filter(Boolean)).toEqual(['第一卷 山村', '1.雨夜', '路长远走进古庙。', '“嗯。”', '“嗯。”', '“嗯。”', '5.正文', '夏怜雪回头看他。']);
        expect(r.emptyChapters).toEqual(['2.垃圾一', '3.垃圾二', '4.垃圾三']);
        expect(r.inlineRemoved).toBe(7);
        // 清掉了什么都记下来给用户核对：水印带章节，重复段同一段只记一次
        expect(r.log.inline[0]).toEqual({ chapter: '1.雨夜', text: 'bg90○ cc', line: '路长远走进古庙。bg90○ cc' });
        expect(r.log.repeated.length).toBeLessThan(r.repeated);
        expect(r.log.repeated[0].chapter).toBe('2.垃圾一');
        expect(r.log.repeated.find((x) => x.text === '偶尔混进来的一行别的话也一起删').reason).toBe('chapter');
    });

    it('对话和分隔线不算垃圾段，点了保留的段落不删', () => {
        const sep = '='.repeat(40);
        const ad = '引き続き協力募集中ですので、続きが読みたいと思われた方は、ブクマ登録をお願いします。';
        const note = '（それ以外のサイトでは2週間後の配信になります）';
        const moan = '「おっ♡　おっ♡　おっ♡　おっ♡　おっ♡」';
        const raw = [1, 2, 3, 4].map((i) => [`第${i}話 タイトル`, `本文その${i}、とても長い文章がここに続いています。`, sep, moan, ad, note].join('\n')).join('\n');
        const opts = { repeatLimit: 3, repeatMinChars: 12 };
        const r = C.cleanText(raw, [], false, C.DEFAULT_CHAPTER_REGEX, opts);
        expect(r.log.repeated.map((x) => x.text)).toEqual([ad, note]);
        expect(r.text).toContain(sep);
        expect(r.text).toContain(moan);
        const r2 = C.cleanText(raw, [], false, C.DEFAULT_CHAPTER_REGEX, { ...opts, keepLines: [note] });
        expect(r2.log.repeated.map((x) => x.text)).toEqual([ad]);
        expect(r2.text.split(note).length).toBe(5);
        // 广告规则命中的行点了保留也不删，上一行也不连带
        const r3 = C.cleanText('正文。\n短标题\n请收藏：', C.DEFAULT_AD_PATTERNS, true, null, { keepLines: ['请收藏：'] });
        expect(r3.text.split('\n')).toEqual(['正文。', '短标题', '请收藏：']);
    });

    it('广告行记下所在章节和连带删掉的上一行', () => {
        const r = C.cleanText('第一章 开始\n正文一。\n修仙界只有妖女了是吗\n请收藏：\nwww.example.com\n正文二。', C.DEFAULT_AD_PATTERNS, true, C.DEFAULT_CHAPTER_REGEX);
        expect(r.log.ads[0]).toEqual({ chapter: '第一章 开始', text: '请收藏：', prev: '修仙界只有妖女了是吗' });
        expect(r.log.ads.map((a) => a.text)).toContain('www.example.com');
    });

    it('按字数切层并对齐到章节标题', () => {
        const paras = ['第一章 开始', 'a'.repeat(600), 'b'.repeat(300), '第二章 继续', 'c'.repeat(600)];
        const layers = C.splitLayers(paras, { layerChars: 500, chapterRegex: C.DEFAULT_CHAPTER_REGEX });
        expect(layers.length).toBe(2);
        expect(layers[1].paras[0].text).toBe('第二章 继续');
        expect(layers[0].chapters).toEqual(['第一章 开始']);
        // 段号全书连续
        expect(layers[1].paras[0].id).toBe(4);
    });

    it('章节太长时到 1.5 倍字数强制切开', () => {
        const paras = Array.from({ length: 10 }, () => 'x'.repeat(200));
        const layers = C.splitLayers(paras, { layerChars: 500, chapterRegex: C.DEFAULT_CHAPTER_REGEX });
        expect(layers.length).toBeGreaterThan(1);
        expect(Math.max(...layers.map((l) => l.chars))).toBeLessThanOrEqual(800);
    });
});

describe('补丁', () => {
    const paras = [
        { id: 1, text: '“你来了。”她轻声说道。' },
        { id: 2, text: '“嗯。”' },
    ];

    it('解析四种补丁格式', () => {
        const { patches, bad } = C.parsePatchLines('P1 | 你来了。” | +少女抬眸\nP2 |  | +路长远点头。\nP2 |  | ++窗外下起了雨。\nP1 | 轻声 | =低声\n乱写的一行');
        expect(patches.map((p) => p.op)).toEqual(['after', 'after', 'para', 'replace']);
        expect(bad).toEqual(['乱写的一行']);
    });

    it('应用补丁：插入、追加、另起段落、替换', () => {
        const { patches } = C.parsePatchLines('P1 | 你来了。” | +少女抬眸，\nP1 | 轻声 | =低声\nP2 |  | +路长远点头道。\nP2 |  | ++窗外下起了雨。');
        const r = C.applyPatches(paras, patches);
        expect(r.failed).toEqual([]);
        expect(r.paras).toEqual(['“你来了。”少女抬眸，她低声说道。', '“嗯。”路长远点头道。', '窗外下起了雨。']);
    });

    it('引号写法不一致也能定位锚点', () => {
        const r = C.applyPatches(paras, [{ pid: 1, anchor: '"你来了。"', op: 'after', text: 'X' }]);
        expect(r.failed).toEqual([]);
        expect(r.paras[0]).toBe('“你来了。”X她轻声说道。');
    });

    it('锚点不唯一、段号不在本层、超长时拒绝并记录原因', () => {
        const r = C.applyPatches(
            [{ id: 1, text: '嗯，嗯。' }],
            [
                { pid: 1, anchor: '嗯', op: 'after', text: 'a' },
                { pid: 9, anchor: '', op: 'after', text: 'b' },
                { pid: 1, anchor: '', op: 'after', text: 'c'.repeat(500) },
            ],
        );
        expect(r.failed.map((f) => f.reason)).toEqual(['锚点在该段出现多次', '段号不在本层', '补充内容超过 120 字']);
        expect(r.paras).toEqual(['嗯，嗯。']);
    });

    it('段号标错时，本层别的段里只有一处对得上就用那一处', () => {
        const ps = [
            { id: 24, text: '祁铭的身体猛地跪下。' },
            { id: 25, text: '天色暗了。' },
            { id: 26, text: '祁铭和祁铭的影子。' },
        ];
        const r = C.applyPatches(ps, [
            { pid: 25, anchor: '祁铭的身体猛地跪', op: 'replace', text: '{{user}}的身体猛地跪' },
            { pid: 25, anchor: '祁铭', op: 'replace', text: '{{user}}' },
        ]);
        expect(r.paras[0]).toBe('{{user}}的身体猛地跪下。');
        expect(r.moved).toBe(1);
        expect(r.failed.map((f) => f.reason)).toEqual(['锚点不在该段，其他段里也对不上唯一一处']);
    });
});

describe('补丁段号写错', () => {
    it('锚点和原文差在标点空格、主角名写法，或者只有句尾对得上，也能放进去', () => {
        const ps = [
            { id: 1, text: '吴良推开门, 屋里　很暗……只有一盏灯。' },
            { id: 2, text: '“你来了？”杨莉抬\u200b头看了吴良一眼，又低下去。' },
            { id: 3, text: '一群蒙着面罩的人从仓库里冲出来，把路堵死了。' },
            { id: 4, text: '远处有人喊了一声。远处有人喊了一声。' },
        ];
        const r = C.applyPatches(
            ps,
            [
                { pid: 1, anchor: '屋里很暗…只有一盏灯。', op: 'after', text: 'A' },
                { pid: 9000, anchor: '杨莉抬头看了{{user}}一眼', op: 'after', text: 'B' },
                { pid: 2, anchor: '一群戴着面罩的人从仓库里冲了出来，把路堵死了。', op: 'after', text: 'C' },
                { pid: 2, anchor: '{{user}}推开门', op: 'replace', text: '{{user}}一脚踹开门' },
                { pid: 4, anchor: '远处有人喊了一声!', op: 'after', text: 'D' },
                { pid: 3, anchor: '一群戴着面罩的人从仓库里冲了出来', op: 'replace', text: 'E' },
            ],
            { nameForms: ['{{user}}', '吴良'] },
        );
        expect(r.paras[0]).toBe('{{user}}一脚踹开门, 屋里　很暗……只有一盏灯。A');
        expect(r.paras[1]).toBe('“你来了？”杨莉抬\u200b头看了吴良一眼B，又低下去。');
        expect(r.paras[2]).toBe('一群蒙着面罩的人从仓库里冲出来，把路堵死了。C');
        // 多处能对上的不猜；替换不用「只对句尾」
        expect(r.failed.map((f) => f.patch.text)).toEqual(['D', 'E']);
        expect(r.loose).toBe(4);
    });

    it('段号不在本层：锚点在本层只有一处就放进去，多处或找不到才算没放进去', () => {
        const ps = [
            { id: 8001, text: '他推开门，屋里很暗。' },
            { id: 8002, text: '她抬头看了他一眼。' },
            { id: 8003, text: '她抬头，又低下去。' },
        ];
        const r = C.applyPatches(ps, [
            { pid: 801, anchor: '屋里很暗。', op: 'after', text: '只有一盏灯。' },
            { pid: 1, anchor: '她抬头', op: 'after', text: 'X' },
            { pid: 2, anchor: '不存在的话', op: 'after', text: 'Y' },
            { pid: 3, anchor: '', op: 'after', text: 'Z' },
        ]);
        expect(r.paras[0]).toBe('他推开门，屋里很暗。只有一盏灯。');
        expect(r.applied).toBe(1);
        expect(r.failed.map((f) => f.reason)).toEqual(['段号不在本层，锚点在本层也对不上唯一一处', '段号不在本层', '段号不在本层']);
    });
});

describe('称呼替换', () => {
    it('名字带「君」「酱」等敬称时只换名字，后缀保留', () => {
        expect(C.applyAliases('文雄君来了，文雄说。小文酱也在。', ['文雄', '文雄君', '小文酱'], '{{user}}')).toBe('{{user}}君来了，{{user}}说。{{user}}酱也在。');
        // 「哥」「姐」只在前面确实是主角名字时才拆
        expect(C.applyAliases('文雄哥和大哥', ['文雄', '文雄哥', '大哥'], '{{user}}')).toBe('{{user}}哥和{{user}}');
        // 称呼里本身带着 {{user}}：不吞后面的字
        expect(C.applyAliases('在{{user}}哥哥的房间，{{user}}哥来了', ['文雄', '{{user}}哥'], '{{user}}')).toBe('在{{user}}哥哥的房间，{{user}}哥来了');
        expect(C.applyAliases('文雄哥哥来了', ['文雄', '文雄哥'], '{{user}}')).toBe('{{user}}哥哥来了');
    });

    it('长的称呼先替换', () => {
        const t = C.applyAliases('长安道人路长远，路公子。', ['路长远', '长安道人', '路公子'], 'fary');
        expect(t).toBe('faryfary，fary。');
    });

    it('默认替换成 {{user}}，可切换成酒馆 user 名或自定义', () => {
        expect(C.aliasTargetOf(C.DEFAULT_SETTINGS)).toBe('{{user}}');
        expect(C.aliasTargetOf({ aliasMode: 'persona', personaName: 'fary' })).toBe('fary');
        expect(C.aliasTargetOf({ aliasMode: 'custom', aliasTarget: '阿远' })).toBe('阿远');
    });

    it('黑名单和过长的称呼不收', () => {
        const a = C.mergeAliases(['路长远'], ['师兄', '长安道人', '一个特别特别特别特别长的称呼'], { blacklist: ['师兄'], protagonistName: '路长远' });
        expect(a).toEqual(['路长远', '长安道人']);
    });
});

describe('世界书', () => {
    // 「TXT转世界书」导出的角色条目
    const txtWb = {
        entries: {
            0: { uid: 0, key: ['裘月寒', '裘姑娘'], comment: '角色 - 裘月寒', content: '**名称**：裘月寒\n**身份**：魔门圣女' },
            1: { uid: 1, key: ['太华山'], comment: '地点 - 太华山', content: '**名称**：太华山' },
        },
    };

    it('能读入「TXT转世界书」的角色条目', () => {
        const wb = C.importWorldbook(txtWb);
        expect(Object.keys(wb.角色)).toEqual(['裘月寒']);
        expect(wb.角色.裘月寒.关键词).toEqual(['裘月寒', '裘姑娘']);
    });

    it('看过的条目整体替换，没看过的条目只追加，按关键词认出别名', () => {
        const wb = C.importWorldbook(txtWb);
        const r = C.mergeWorldbook(
            wb,
            {
                角色: {
                    裘姑娘: { 关键词: ['月寒'], 定位: '女主', 内容: '**名称**：裘月寒\n**身份**：魔门圣女\n**与主角关系**：同行' },
                    苏青绮: { 关键词: ['苏师姐'], 内容: '**名称**：苏青绮' },
                },
                地点: { 太华山: { 关键词: [], 内容: '山上有剑宗。' } },
                道具: { 剑: { 关键词: [], 内容: '未启用的分类' } },
            },
            { providedNames: new Set(['角色/裘月寒']), categories: ['角色', '地点'] },
        );
        expect(r.worldbook.角色.裘月寒.内容).toContain('与主角关系');
        expect(r.worldbook.角色.裘月寒.内容.match(/魔门圣女/g).length).toBe(1);
        expect(r.worldbook.角色.裘月寒.关键词).toEqual(['裘月寒', '裘姑娘', '月寒']);
        expect(r.worldbook.角色.裘月寒.定位).toBe('女主');
        expect(r.worldbook.地点.太华山.内容).toBe('**名称**：太华山\n\n山上有剑宗。');
        expect(r.worldbook.角色.苏青绮).toBeTruthy();
        expect(r.worldbook.道具).toBeUndefined();
    });

    it('看过的条目 AI 只回了追加的一段时，接在旧内容后面，不覆盖', () => {
        const old = { 角色: { 椎名美步: { 关键词: ['椎名美步'], 内容: '**背景**：' + '很长的旧设定。'.repeat(20) } } };
        const opts = { providedNames: new Set(['角色/椎名美步']) };
        const a = C.mergeWorldbook(old, { 角色: { 椎名美步: { 内容: '# NSFW追加\n**关键事件追加**：' + '新内容。'.repeat(30) } } }, opts);
        expect(a.worldbook.角色.椎名美步.内容).toContain('很长的旧设定');
        expect(a.worldbook.角色.椎名美步.内容).toContain('NSFW追加');
        expect(a.log[0].type).toBe('append');
        const b = C.mergeWorldbook(old, { 角色: { 椎名美步: { 内容: '**背景**：' + '改写整合后的完整设定。'.repeat(12) } } }, opts);
        expect(b.worldbook.角色.椎名美步.内容).not.toContain('很长的旧设定');
        expect(b.log[0].type).toBe('replace');
        expect(C.isPartialWbUpdate('# NSFW追加\n很长很长很长很长很长', '短')).toBe(true);
        expect(C.isPartialWbUpdate('完整的新版本内容', '旧版本内容')).toBe(false);
    });

    it('导出成酒馆格式，注释沿用「分类 - 名称」，称呼一起替换', () => {
        const st = C.worldbookToST(
            { 角色: { 路长远: { 关键词: ['路长远', '长安道人'], 内容: '路长远是主角' } } },
            { aliases: ['路长远', '长安道人'], target: 'fary' },
        );
        const e = st.entries[0];
        expect(e.comment).toBe('角色 - fary');
        expect(e.key).toEqual(['fary']);
        expect(e.content).toBe('fary是主角');
        // 再读回来还是同一个条目
        expect(Object.keys(C.importWorldbook(st).角色)).toEqual(['fary']);
    });
});

describe('记忆表格', () => {
    it('只保留启用的表并按插件规则编号', () => {
        expect(TEMPLATE.tables.map((t) => `${t.index}:${t.name}`)).toEqual(['0:时空表格', '1:角色特征表格', '2:角色与<user>社交表格', '3:事件历史', '4:大总结']);
    });

    it('主键换算成行号：已有的更新，没有的插入', () => {
        let st = { tables: C.createTableState(TEMPLATE) };
        st.tables.rows[1] = [['裘月寒', '', '冷淡', '']];
        const plan = C.planTableActions(st, {
            角色特征表格: [
                { 操作: '更新或插入', 主键: '裘月寒', 数据: { 职业: '魔门圣女' } },
                { 操作: '更新或插入', 主键: '苏青绮', 数据: { 角色名: '苏青绮', 性格: '温柔, 稳重' } },
            ],
        });
        expect(plan.actions).toEqual([
            { type: 'update', tableIndex: 1, rowIndex: 0, data: { 0: '裘月寒', 3: '魔门圣女' } },
            { type: 'insert', tableIndex: 1, data: { 0: '苏青绮', 1: '', 2: '温柔， 稳重', 3: '' } },
        ]);
        const next = C.simulateTableActions(st, plan.actions);
        expect(next.rows[1]).toEqual([
            ['裘月寒', '', '冷淡', '魔门圣女'],
            ['苏青绮', '', '温柔， 稳重', ''],
        ]);
    });

    it('表名里的 <user> 被 AI 换成主角名也能认出是哪张表', () => {
        const st = { tables: C.createTableState(TEMPLATE) };
        const plan = C.planTableActions(st, { 角色与吴良社交表格: [{ 操作: '插入', 数据: { 角色名: '花恋', 对吴良关系: '青梅' } }] });
        expect(plan.log.filter((l) => /未知表格/.test(l))).toEqual([]);
        expect(plan.actions.length).toBe(1);
        expect(plan.actions[0].tableIndex).toBe(2);
        expect(plan.actions[0].data[1]).toBe('青梅');
        expect(C.planTableActions(st, { 角色与吴良社交: [] }).log.some((l) => /未知表格/.test(l))).toBe(false);
        expect(C.planTableActions(st, { 完全不相干的表: [] }).log).toEqual(['未知表格：完全不相干的表']);
    });

    it('名字格带外号（主名|外号）时按主名或唯一外号找行，更新带上名字', () => {
        let st = { tables: C.createTableState(TEMPLATE) };
        st.tables.rows[1] = [
            ['裘月寒|圣女', '', '冷淡', ''],
            ['苏青绮|青绮', '', '温柔', ''],
        ];
        const plan = C.planTableActions(st, {
            角色特征表格: [
                { 操作: '更新或插入', 主键: '苏青绮', 数据: { 职业: '医师' } },
                { 操作: '更新或插入', 主键: '圣女', 数据: { 职业: '魔门圣女' } },
                { 操作: '更新或插入', 主键: '裘月寒|月寒', 数据: { 性格: '冷淡/护短' } },
            ],
        });
        expect(plan.actions).toEqual([
            { type: 'update', tableIndex: 1, rowIndex: 1, data: { 0: '苏青绮|青绮', 3: '医师' } },
            { type: 'update', tableIndex: 1, rowIndex: 0, data: { 0: '裘月寒|圣女', 3: '魔门圣女', 2: '冷淡/护短' } },
        ]);
        expect(C.simulateTableActions(st, plan.actions).rows[1].length).toBe(2);
    });

    it('单行表只保留一行，追加表只能插入', () => {
        let st = { tables: C.createTableState(TEMPLATE) };
        st.tables.rows[0] = [['第一天', '夜', '破庙', '路长远']];
        st.tables.rows[3] = [['旧事件', '', '', '']];
        const plan = C.planTableActions(st, {
            时空表格: [{ 操作: '插入', 数据: { 地点: '客栈' } }],
            事件历史: [{ 操作: '删除', 主键: '旧事件' }, { 操作: '插入', 数据: { 事件: '路长远遇见裘月寒' } }],
        });
        const next = C.simulateTableActions(st, plan.actions);
        expect(next.rows[0]).toEqual([['第一天', '夜', '客栈', '路长远']]);
        expect(next.rows[3].map((r) => r[0])).toEqual(['旧事件', '路长远遇见裘月寒']);
        expect(plan.log.some((l) => l.includes('只能插入'))).toBe(true);
    });

    it('大总结：插入总结并清空本层之前的事件', () => {
        let st = { tables: C.createTableState(TEMPLATE) };
        st.tables.rows[3] = [['a', '', '', ''], ['b', '', '', '']];
        const plan = C.planTableActions(st, { 事件历史: [{ 操作: '插入', 数据: { 事件: 'c' } }] }, { bigSummary: '总结' });
        const next = C.simulateTableActions(st, plan.actions);
        expect(next.rows[4]).toEqual([['总结']]);
        expect(next.rows[3]).toEqual([['c', '', '', '']]);
    });

    it('大总结：表里有层级、楼层范围、涉及角色三列时一起填上', () => {
        const tpl = C.parseTableTemplate({
            tableStructure: [
                { tableName: '角色特征表格', enable: true, columns: ['角色名', '特征'] },
                { tableName: '事件历史', enable: true, columns: ['事件'] },
                { tableName: '大总结', enable: true, columns: ['内容', '层级', '#楼层范围', '涉及角色'] },
            ],
        });
        const st = { tables: C.createTableState(tpl) };
        st.tables.rows[0] = [['路长远|小路', ''], ['裘月寒', ''], ['白裙少女', ''], ['{{user}}', '']];
        st.tables.rows[1] = [['a'], ['b']];
        const plan = C.planTableActions(
            st,
            { 角色特征表格: [{ 操作: '插入', 数据: { 角色名: '梅昭昭' } }] },
            { bigSummary: '裘月寒与小路同行，裘月寒遇见梅昭昭和{{user}}', summaryRange: '3-7' },
        );
        const next = C.simulateTableActions(st, plan.actions);
        expect(next.rows[2]).toEqual([['裘月寒与小路同行，裘月寒遇见梅昭昭和{{user}}', '大', '3-7', '裘月寒|路长远|梅昭昭']]);
    });

    it('渲染成插件能执行的 tableEdit，列号按顺序，逗号引号已清理', () => {
        const s = C.renderTableEdit(
            [
                { type: 'insert', tableIndex: 1, data: { 1: 'a,"b"', 0: '路长远' } },
                { type: 'delete', tableIndex: 3, rowIndex: 2 },
            ],
            (x) => x.replace('路长远', 'fary'),
        );
        expect(s).toBe('<tableEdit>\n<!--\ninsertRow(1, {"0":"fary", "1":"a，b"})\ndeleteRow(3, 2)\n-->\n</tableEdit>');
    });
});

describe('解析回复', () => {
    it('缺标签或截断时报错', () => {
        expect(C.parseLayerResponse('<bt>x</bt>').ok).toBe(false);
        const r = C.parseLayerResponse(reply({}).replace('</表格>', ''));
        expect(r.errors).toContain('<表格> 被截断');
    });

    it('JSON 带代码块和尾逗号也能读', () => {
        const r = C.parseLayerResponse(reply({}).replace('<世界书>{}</世界书>', '<世界书>```json\n{"角色": {"a": {"内容": "b",},},}\n```</世界书>'));
        expect(r.ok).toBe(true);
        expect(r.worldbook.角色.a.内容).toBe('b');
    });

    it('说明里提到 <改写正文> 但实际用了完整的 <补丁>：按补丁处理，不报截断', () => {
        const raw = reply({ patches: 'P2 | 天色渐晚 | +风吹过树梢。' }).replace('<补丁>', '我不重写整层，<改写正文> 不用，改用补丁：\n<补丁>');
        const r = C.parseLayerResponse(raw);
        expect(r.ok).toBe(true);
        expect(r.errors).toEqual([]);
        expect(r.rewrittenText).toBe(null);
        expect(r.warnings.join('')).toContain('按 <补丁> 处理');
    });

    it('<改写正文> 全是补丁行时按补丁处理，不当正文', () => {
        const r = C.parseLayerResponse(reply({ rewritten: '\nP2 | 天色渐晚 | +风吹过树梢。\n[P3-P5 同原文]\nP6 | 他推开门 | =他轻轻推开门。\n' }));
        expect(r.ok).toBe(true);
        expect(r.rewrittenText).toBe(null);
        expect(r.patches.length).toBe(2);
        expect(r.patches[0].pid).toBe(2);
        expect(r.patches[1].op).toBe('replace');
        expect(r.warnings.length).toBe(1);
    });

    it('<改写正文> 只抄了占位文字时报错重试', () => {
        const judge = { 触发: true, 规则: 'x', 说明: '', 回归原文: false };
        const r = C.parseLayerResponse(reply({ rewritten: '\n本层完整的改写后正文\n', judge }));
        expect(r.ok).toBe(false);
        expect(r.errors[0]).toContain('占位文字');
    });

    it('触发了改写但只改几段时可以用 <补丁>', () => {
        const judge = { 触发: true, 规则: 'x', 说明: '改了一句', 回归原文: false };
        const r = C.parseLayerResponse(reply({ patches: 'P2 | 天色渐晚 | =天色已晚。', judge }));
        expect(r.ok).toBe(true);
        expect(r.divergence.triggered).toBe(true);
        expect(r.patches.length).toBe(1);
        expect(C.parseLayerResponse(reply({ patches: '', judge }).replace(/<补丁>[\s\S]*<\/补丁>/, '')).ok).toBe(false);
    });

    it('<改写正文> 混进补丁行或「同原文」省略时报错重试', () => {
        const a = C.parseLayerResponse(reply({ rewritten: '天色渐晚，他走在路上。\n[P3-P5 同原文]\n他推开了门。' }));
        expect(a.ok).toBe(false);
        expect(a.errors[0]).toContain('补丁行');
        const b = C.parseLayerResponse(reply({ rewritten: '天色渐晚。\nP2 | 天色 | +风起。\nP4 | 门 | +门开了。\n他走了。' }));
        expect(b.ok).toBe(false);
        // 正常改写正文不受影响，译文模式也不管
        expect(C.parseLayerResponse(reply({ rewritten: '天色渐晚，他走在路上。\n他推开了门。' })).rewrittenText).toContain('推开');
    });
});

describe('表格相关行', () => {
    const mk = () => {
        const tables = C.createTableState(TEMPLATE);
        tables.rows[1].push(['佐仓花恋', '黑发', '软弱', '学生'], ['九条水纪', '', '', '']);
        return { tables, glossary: [{ source: '佐倉花恋', target: '佐仓花恋' }], worldbook: { 角色: { 九条水纪: { 关键词: ['九条水纪', '水纪', 'みずき'] } } }, aliases: [] };
    };
    const layer = (text) => ({ index: 0, chars: text.length, paras: [{ id: 1, text }], chapters: [], translate: false });
    const settings = { tablesEnabled: true, worldbookEnabled: false };

    it('原文是外文或用别名时，也按译名、世界书关键词带上那一行', () => {
        const p = C.buildLayerPrompt(layer('佐倉花恋は笑った。みずきも来た。'), settings, mk());
        expect(p).toContain('佐仓花恋,黑发,软弱,学生');
        expect(p).toContain('九条水纪,,,');
    });

    it('没提到的不带；勾上「全部发」就整张表都带', () => {
        const p = C.buildLayerPrompt(layer('今天下雨。'), settings, mk());
        expect(p).not.toContain('佐仓花恋,黑发');
        const all = C.buildLayerPrompt(layer('今天下雨。'), { ...settings, tableContextAll: true }, mk());
        expect(all).toContain('佐仓花恋,黑发,软弱,学生');
        expect(all).toContain('九条水纪');
    });
});

describe('JSON 修复', () => {
    it('模型先「想」时提到的格式不算：取最后一个完整标签', () => {
        const think = '先想想格式：<bt>标题</bt> <正文>译文</正文> <世界书>JSON</世界书>\n好，开始输出。\n';
        const real = '<bt>雨夜</bt>\n<摘要>摘要</摘要>\n<正文>\n' + '这是译文。'.repeat(100) + '\n</正文>\n<改写判定>{"触发": false}</改写判定>\n<世界书>{}</世界书>\n<表格>{}</表格>';
        const r = C.parseLayerResponse(think + real, { translate: true, sourceChars: 500 });
        expect(r.ok).toBe(true);
        expect(r.title).toBe('雨夜');
        expect(r.rewrittenText.length).toBeGreaterThan(400);
    });

    it('译文比原文短太多（抄了格式说明）不算成功', () => {
        const raw = '<bt>标题</bt>\n<摘要>摘要</摘要>\n<正文>\n译文\n</正文>\n<改写判定>{"触发": false}</改写判定>\n<世界书>{}</世界书>\n<表格>{}</表格>';
        const r = C.parseLayerResponse(raw, { translate: true, sourceChars: 22509 });
        expect(r.ok).toBe(false);
        expect(r.jsonOnly).toBe(false);
        expect(r.errors.join()).toContain('译文不完整');
    });

    it('中文引号、字符串里的换行、无、缺引号的键都能读', () => {
        expect(C.parseLooseJson('无')).toEqual({});
        expect(C.parseLooseJson('{“触发”: false， “说明”: “他说\n走吧”}')).toEqual({ 触发: false, 说明: '他说\n走吧' });
        expect(C.parseLooseJson('{"内容": "第一行\n第二行"}').内容).toBe('第一行\n第二行');
        expect(C.parseLooseJson('{触发: false, 规则: ""}')).toEqual({ 触发: false, 规则: '' });
        expect(C.parseLooseJson('{"a": "他说"走"了"}').a).toBe('他说"走"了');
    });

    it('只有 JSON 块坏了时标出来，宽松模式丢掉坏块保住正文', () => {
        const bad = reply({ patches: 'P2 | 你来了。” | +x' }).replace('<世界书>{}</世界书>', '<世界书>{"角色": {{</世界书>');
        const r = C.parseLayerResponse(bad);
        expect(r.ok).toBe(false);
        expect(r.jsonOnly).toBe(true);
        const l = C.parseLayerResponse(bad, { lenient: true });
        expect(l.ok).toBe(true);
        expect(l.warnings[0]).toContain('世界书');
        expect(C.parseLayerResponse('<bt>x</bt>').jsonOnly).toBe(false);
    });
});

describe('运行引擎', () => {
    // 每章补一段 600 字的雨声，让三章正好切成三层
    // 每章的填充段各不相同，免得被当成重复垃圾段删掉
    const fill = (w) => `${w}。`.repeat(200);
    const NOVEL = ['第一章 雨夜', '“你来了。”', '路长远推门而入。', fill('雨声'), '第二章 同行', '“走吧。”', '长安道人笑了笑。', fill('风声'), '第三章 分别', '“再会。”', '路长远离开了。', fill('水声')].join('\n');

    function makeEngine(responder, extra = {}) {
        const calls = [];
        const merges = [];
        const engine = C.createEngine({
            settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 1, aliasReplaceBy: 'text', ...extra },
            tableTemplate: TEMPLATE,
            callModel: async (messages, info) => {
                // 合并世界书旧条目的旁路请求单独记，不算进 calls（免得打乱各层请求的序号）
                if (info.purpose === 'wb-merge') {
                    merges.push({ messages, info });
                    return responder(info.layer, messages[messages.length - 1].content, -1);
                }
                calls.push({ messages, info });
                return responder(info.layer, messages[messages.length - 1].content, calls.length);
            },
        });
        engine.prepare(NOVEL);
        return { engine, calls, merges };
    }

    const normal = (layer) =>
        reply({
            title: `第${layer + 1}段`,
            summary: `摘要${layer + 1}`,
            patches: layer === 0 ? 'P2 | 你来了。” | +裘月寒抬眸道。' : '',
            alias: layer === 1 ? '长安道人' : '',
            wb: { 角色: { 路长远: { 关键词: ['路长远'], 定位: '主角', 内容: `路长远第${layer + 1}层` } } },
            tb: {
                时空表格: [{ 操作: '更新或插入', 数据: { 日期: `第${layer + 1}天`, '地点（当前描写）': '雨夜' } }],
                事件历史: [{ 操作: '插入', 数据: { 事件: `事件${layer + 1}` } }],
            },
        });

    it('中文也整层输出：不发补丁规则，<正文> 整层进楼层', async () => {
        const { engine, calls } = makeEngine(
            (layer) => `<bt>第${layer + 1}段</bt>\n<摘要>摘要</摘要>\n<正文>\n${'整层正文甲，雨一直下。'.repeat(20)}\n整层正文${layer + 1}乙。\n</正文>\n<改写判定>{"触发": false}</改写判定>\n<称呼></称呼>\n<世界书>{}</世界书>\n<表格>{}</表格>`,
            { translateMode: 'full' },
        );
        await engine.run();
        const prompt = calls[0].messages[calls[0].messages.length - 1].content;
        expect(prompt).toContain('整层输出要求');
        expect(prompt).not.toContain('翻译');
        expect(prompt).not.toContain('只输出补丁');
        expect(engine.results[0].status).toBe('done');
        expect(engine.results[0].finalParas.join('\n')).toContain('整层正文1乙。');
    });

    it('扩写比例是下限，0 不要求补；补丁规则里让思考别逐条推敲', () => {
        expect(C.expansionText(10, 1000)).toContain('至少');
        expect(C.expansionText(10, 1000)).toContain('100 字');
        expect(C.expansionText(0, 1000)).toContain('不用补就不补');
        expect(C.expansionText(0, 1000, 10)).toContain('最多');
        expect(C.expansionText(0, 1000, 10)).toContain('100 字');
        expect(C.expansionText(2, 1000, 10)).toContain('2% 到 10%');
        const { engine } = makeEngine(normal);
        expect(engine.buildRequestFor(0).prompt).toContain('不要逐条推敲补丁');
    });

    it('旧默认改写要求里的「补说话人」两行会被删掉，用户自己写的保留', () => {
        const old = '- 对话之后如果看不出是谁说的，用一句简短的动作或神态补上说话人，例如：“……。”裘月寒蹙眉道。\n- 已经能看出说话人的对话不要补。\n- 补充内容贴合原文文风。\n- 我自己的要求';
        const out = C.dropOldSpeakerRule(old);
        expect(out).not.toContain('说话人');
        expect(out).toContain('我自己的要求');
        expect(C.DEFAULT_REWRITE_PROMPT).not.toContain('说话人');
    });

    it('整条替换：AI 给没发全文的旧条目写了新信息，另外请求一次合并成完整一条，改名照常', async () => {
        const wbReply = (layer) =>
            layer === 0
                ? reply({ title: '一', wb: { 角色: { 某夫人: { 关键词: ['某夫人'], 内容: '旧内容：温柔，住在城东' } } } })
                : reply({ title: '二', wb: { 角色: { 秦霜: { 关键词: ['秦霜', '某夫人'], 内容: '真名秦霜，会剑法' } } } });
        const { engine, merges } = makeEngine((layer, prompt) => {
            if (prompt.includes('把新信息合进旧条目')) return JSON.stringify({ [prompt.match(/### (角色\/\S+)/)[1]]: '真名秦霜。温柔，住在城东，会剑法' });
            return wbReply(layer);
        });
        await engine.run();
        expect(merges.length).toBeGreaterThan(0);
        const merge = merges[0].messages[1].content;
        expect(merge).toContain('旧内容：温柔，住在城东');
        expect(merge).toContain('真名秦霜，会剑法');
        const ent = Object.values(engine.exportWorldbook().entries).find((e) => e.comment === '角色 - 秦霜');
        expect(ent.content).toBe('真名秦霜。温柔，住在城东，会剑法');
        expect(ent.key).toContain('某夫人');
    });

    it('合并旧条目的小请求失败：新信息先接在旧内容后面', async () => {
        const { engine } = makeEngine((layer, prompt) => {
            if (prompt.includes('把新信息合进旧条目')) return '坏掉的回复';
            return layer === 0
                ? reply({ title: '一', wb: { 角色: { 某夫人: { 关键词: ['某夫人'], 内容: '旧内容甲' } } } })
                : reply({ title: '二', wb: { 角色: { 某夫人: { 关键词: ['某夫人'], 内容: '新信息乙' } } } });
        });
        await engine.run();
        const ent = Object.values(engine.exportWorldbook().entries).find((e) => e.comment === '角色 - 某夫人');
        expect(ent.content).toContain('旧内容甲');
        expect(ent.content).toContain('新信息乙');
    });

    it('超字数的补丁可以手动确认加进去', async () => {
        const long = '补'.repeat(300);
        const { engine } = makeEngine((layer) => (layer === 0 ? reply({ patches: `P2 | 你来了。” | +${long}` }) : normal(layer)), { maxPatchChars: 100 });
        await engine.run();
        const r = engine.results[0];
        expect(r.patchStats.failed.length).toBe(1);
        expect(r.finalParas.join('\n')).not.toContain(long);
        expect(engine.forcePatches(0, 0)).toBe(1);
        const r2 = engine.results[0];
        expect(r2.patchStats.failed.length).toBe(0);
        expect(r2.finalParas.join('\n')).toContain(long);
        expect(engine.forcePatches(0)).toBe(0);
        // 加进去是一步可以撤销的改动
        expect(engine.undoLayer(0)).toBeTruthy();
        expect(engine.results[0].finalParas.join('\n')).not.toContain(long);
    });

    it('手动改过正文以后再确认超字数补丁，改过的字还在', async () => {
        const long = '补'.repeat(300);
        const { engine } = makeEngine((layer) => (layer === 0 ? reply({ patches: `P2 | 你来了。” | +${long}` }) : normal(layer)), { maxPatchChars: 100 });
        await engine.run();
        const paras = engine.results[0].finalParas.slice();
        paras[paras.length - 1] += '【手改的一句】';
        engine.manualEditLayer(0, { body: paras.join('\n') });
        expect(engine.forcePatches(0, 0)).toBe(1);
        const text = engine.results[0].finalParas.join('\n');
        expect(text).toContain('【手改的一句】');
        expect(text).toContain(long);
    });

    it('模型回的思考记在这次请求上', async () => {
        const engine = C.createEngine({
            settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 1 },
            tableTemplate: TEMPLATE,
            callModel: async (messages, info) => ({ text: normal(info.layer), think: `想了想第${info.layer + 1}层` }),
        });
        engine.prepare(NOVEL);
        await engine.run();
        expect(engine.results[0].calls[0].think).toBe('想了想第1层');
    });

    it('给了全文的条目 AI 只写「本层新增」：也走合并，不把旧内容冲掉', async () => {
        const { engine, merges } = makeEngine((layer, prompt) => {
            if (prompt.includes('把新信息合进旧条目')) return JSON.stringify({ [prompt.match(/### (角色\/\S+)/)[1]]: '路长远完整版：旧信息加新信息' });
            return layer === 0
                ? reply({ title: '一', wb: { 角色: { 路长远: { 关键词: ['路长远'], 内容: '路长远的旧信息，很长很长很长很长很长很长很长很长' } } } })
                : reply({ title: '二', wb: { 角色: { 路长远: { 关键词: ['路长远'], 内容: '本层新增：得到一枚戒指' } } } });
        });
        await engine.run();
        expect(merges.length).toBeGreaterThan(0);
        expect(merges[0].messages[1].content).toContain('路长远的旧信息');
        const ent = Object.values(engine.exportWorldbook().entries).find((e) => /路长远|\{\{user\}\}/.test(e.comment));
        expect(ent.content).toBe('{{user}}完整版：旧信息加新信息');
    });

    it('看过全文却只写了「本层新增」、没合并过的（旧版跑的层）：接在后面，不冲掉旧内容', () => {
        const wb = { 角色: { 林晚: { 关键词: ['林晚'], 内容: '旧的完整内容，很长很长很长很长很长' } } };
        const r = C.mergeWorldbook(wb, { 角色: { 林晚: { 内容: '本层新增：得到戒指' } } }, { providedNames: new Set(['角色/林晚']), replaceOnly: true });
        expect(r.worldbook.角色.林晚.内容).toContain('旧的完整内容');
        expect(r.worldbook.角色.林晚.内容).toContain('得到戒指');
        const r2 = C.mergeWorldbook(wb, { 角色: { 林晚: { 内容: '合并好的完整版', _merged: true } } }, { providedNames: new Set(['角色/林晚']), replaceOnly: true });
        expect(r2.worldbook.角色.林晚.内容).toBe('合并好的完整版');
    });

    it('只重新输出 JSON：正文没动，剧情改写判定沿用原来的', async () => {
        let regen = false;
        const { engine } = makeEngine((layer) => {
            if (regen) return '<改写判定>{"触发": false}</改写判定>\n<世界书>{}</世界书>\n<表格>{}</表格>';
            if (layer === 1) return reply({ title: '同行', rewritten: '“走吧。”\n路长远牵起她的手。', judge: { 触发: true, 规则: 'NTR', 说明: '裘月寒没有离开', 回归原文: false } });
            return normal(layer);
        });
        await engine.run();
        expect(engine.results[1].parsed.divergence.triggered).toBe(true);
        regen = true;
        await engine.regenJson(1, '');
        const r = engine.results[1];
        expect(r.parsed.divergence.triggered).toBe(true);
        expect(r.parsed.divergence.rule).toBe('NTR');
        expect(r.divergenceStart).toBe(true);
    });

    it('世界书历史版本：列出每层变化，回退到旧版本后后面的层接着改；可以撤销', async () => {
        const wbFor = (layer) => ({ 角色: { 林晚: { 关键词: ['林晚'], 写法: '完整', 内容: layer === 0 ? '林晚完整人设，很长很长很长很长很长' : layer === 1 ? '错的，被冲掉了' : '' } } });
        const { engine } = makeEngine((layer, prompt) => {
            if (prompt.includes('把新信息合进旧条目')) return '坏';
            return layer < 2 ? reply({ title: `第${layer + 1}段`, wb: wbFor(layer) }) : reply({ title: '第3段' });
        });
        await engine.run();
        const hist = engine.entryHistory('角色', '林晚');
        expect(hist.map((h) => h.layer)).toEqual([0, 1]);
        expect(hist[0].kind).toBe('new');
        engine.setEntryContent('角色', '林晚', hist[0].content);
        const ent = () => Object.values(engine.exportWorldbook().entries).find((e) => e.comment === '角色 - 林晚');
        expect(ent().content).toBe('林晚完整人设，很长很长很长很长很长');
        expect(engine.serialize().wbEdits.length).toBe(1);
        engine.removeWbEdit(0);
        expect(ent().content).not.toBe('林晚完整人设，很长很长很长很长很长');
    });

    it('世界书用 AI 合并：拿某个版本当底，加上之后的内容', async () => {
        let mergePrompt = '';
        const { engine } = makeEngine((layer, prompt) => {
            if (prompt.includes('把新信息合进旧条目')) return '坏';
            if (prompt.includes('请合成这个条目最新的完整一条')) {
                mergePrompt = prompt;
                return '合成好的完整条目';
            }
            if (layer === 0) return reply({ title: '一', wb: { 角色: { 林晚: { 关键词: ['林晚'], 写法: '完整', 内容: '底版本内容很长很长很长很长' } } } });
            if (layer === 1) return reply({ title: '二', wb: { 角色: { 林晚: { 关键词: ['林晚'], 写法: '完整', 内容: '短' } } } });
            return reply({ title: '三' });
        });
        await engine.run();
        const hist = engine.entryHistory('角色', '林晚');
        const out = await engine.aiMergeEntry('角色', '林晚', hist[0].layer);
        expect(out).toBe('合成好的完整条目');
        expect(mergePrompt).toContain('底版本内容');
    });

    it('同一角色检查：找出疑似组，AI 确认后合成一条，关键词合在一起', async () => {
        const { engine } = makeEngine((layer, prompt) => {
            if (prompt.includes('判断每组里哪些是同一个人')) return '{"results": [{"组": 1, "同一个": ["0109", "金发少年"], "保留名": "0109", "理由": "同一个人"}]}';
            if (prompt.includes('已经确认是同一个')) return '0109 合成后的完整人设';
            if (layer === 0) return reply({ title: '一', wb: { 角色: { '0109': { 关键词: ['0109', '少年'], 写法: '完整', 内容: '编号 0109' }, 金发少年: { 关键词: ['金发少年', '少年'], 写法: '完整', 内容: '金发的少年' } } } });
            return reply({ title: `第${layer + 1}段` });
        });
        await engine.run();
        const groups = engine.findDuplicateGroups(['角色']);
        expect(groups.length).toBe(1);
        const ok = await engine.verifyDuplicateGroups(groups);
        expect(ok[0].mainName).toBe('0109');
        await engine.mergeDuplicateGroup(ok[0]);
        const list = Object.values(engine.exportWorldbook().entries).filter((e) => /0109|金发少年/.test(e.comment));
        expect(list.length).toBe(1);
        expect(list[0].content).toBe('0109 合成后的完整人设');
        expect(list[0].key).toContain('金发少年');
    });

    it('整理世界书：改名和关键词、删除、单独设置、默认条目、清理标签，都能撤销', async () => {
        const { engine } = makeEngine((layer) =>
            layer === 0
                ? reply({ title: '一', wb: { 角色: { 林晚: { 关键词: ['林晚', '银发少女'], 写法: '完整', 内容: '林晚人设<thinking>想一想</thinking>完' }, 苏白: { 关键词: ['苏白'], 写法: '完整', 内容: '苏白' } } } })
                : reply({ title: `第${layer + 1}段` }),
        );
        await engine.run();
        const all = () => Object.values(engine.exportWorldbook().entries);
        const ent = (c) => all().find((e) => e.comment === c);
        expect(engine.editEntry('角色', '林晚', { newName: '林晚晴', newKeys: '林晚、晚晚' })).toBe(true);
        expect(ent('角色 - 林晚晴').key).toEqual(['林晚晴', '林晚', '晚晚']);
        engine.deleteEntry('角色', '苏白');
        expect(ent('角色 - 苏白')).toBeUndefined();
        engine.setEntryConfig('角色', '林晚晴', { constant: true, position: 4, depth: 2, order: 7, disable: true });
        const c = ent('角色 - 林晚晴');
        expect([c.constant, c.position, c.depth, c.order, c.disable]).toEqual([true, 4, 2, 7, true]);
        expect(engine.cleanEntryTags('thinking').length).toBe(1);
        engine.cleanEntryTags('thinking', true);
        expect(ent('角色 - 林晚晴').content).toBe('林晚人设完');
        engine.settings.wbDefaultEntries = [{ category: '规则', name: '文风', content: '用第三人称', constant: true }];
        expect(ent('规则 - 文风').constant).toBe(true);
        // 撤销删除：苏白回来
        const k = engine.listWbEdits().findIndex((e) => e.type === 'delete');
        engine.removeWbEdit(k);
        expect(ent('角色 - 苏白')).toBeTruthy();
        // 存档后恢复，单独设置还在
        const { engine: e2 } = makeEngine(() => '');
        e2.restore(engine.serialize());
        expect(Object.values(e2.exportWorldbook().entries).find((e) => e.comment === '角色 - 林晚晴').order).toBe(7);
    });

    it('整理世界书：重新生成单条带上出现过的层原文和要求；精简关键词只留原来有的词；手动合并', async () => {
        let rollPrompt = '';
        const { engine } = makeEngine((layer, prompt) => {
            if (prompt.includes('请根据下面的原文，重新写世界书')) {
                rollPrompt = prompt;
                return '重写的林晚';
            }
            if (prompt.includes('精简每条的关键词')) return '{"results": [{"name": "林晚", "keywords": ["林晚", "晚晚", "新造的词"]}]}';
            if (prompt.includes('已经确认是同一个')) return '合成的一条';
            if (layer === 0) return reply({ title: '一', wb: { 角色: { 林晚: { 关键词: ['林晚', '晚晚', '银发', '学生会长'], 写法: '完整', 内容: '林晚' }, 苏白: { 关键词: ['苏白'], 写法: '完整', 内容: '苏白' } } } });
            return reply({ title: `第${layer + 1}段` });
        });
        await engine.run();
        expect(await engine.rerollEntry('角色', '林晚', '补全外貌')).toBe('重写的林晚');
        expect(rollPrompt).toContain('补全外貌');
        expect(rollPrompt).toContain('【第 1 层】');
        const kw = await engine.simplifyKeywords(['角色']);
        expect(kw.length).toBe(1);
        expect(kw[0].after).toEqual(['林晚', '晚晚']);
        expect(engine.applyKeywordSimplify(kw)).toBe(1);
        const ent = (c) => Object.values(engine.exportWorldbook().entries).find((e) => e.comment === c);
        expect(ent('角色 - 林晚').key).toEqual(['林晚', '晚晚']);
        await engine.mergeEntries('角色', ['林晚', '苏白'], '林晚');
        expect(ent('角色 - 苏白')).toBeUndefined();
        expect(ent('角色 - 林晚').content).toBe('合成的一条');
    });

    it('手动合并时 AI 说不是同一个：重试一次，还不肯就报错、不改世界书', async () => {
        let n = 0;
        const { engine } = makeEngine((layer, prompt) => {
            if (prompt.includes('已经确认是同一个')) {
                n++;
                return '等等，这两条描述的并不是同一个人。我将分别保留两条原始条目，不做合并。';
            }
            if (layer === 0) return reply({ title: '一', wb: { 角色: { 辛有仪: { 关键词: ['辛有仪'], 写法: '完整', 内容: '辛家次女' }, 黑袍精灵: { 关键词: ['黑袍精灵'], 写法: '完整', 内容: '精灵族' } } } });
            return reply({ title: `第${layer + 1}段` });
        });
        await engine.run();
        let err = '';
        try {
            await engine.mergeEntries('角色', ['辛有仪', '黑袍精灵'], '辛有仪');
        } catch (e) {
            err = e.message;
        }
        expect(n).toBe(2);
        expect(err).toContain('不肯合成');
        expect(engine.listWbEdits().length).toBe(0);
    });

    it('之前点过停止，再「只重新输出 JSON」和重 roll 也能正常换上；重 roll 失败的请求记录接在原结果后面', async () => {
        let bad = false;
        const { engine } = makeEngine((layer, prompt) => {
            if (prompt.includes('只按要求输出这一层的')) return '<改写判定>{"触发": false}</改写判定>\n<世界书>{"角色": {"苏白": {"关键词": ["苏白"], "写法": "完整", "内容": "新的苏白"}, "路长远": {"关键词": ["路长远"], "写法": "新信息", "内容": "新"}}}</世界书>\n<表格>{}</表格>';
            if (bad) return '坏的回复';
            return normal(layer);
        });
        await engine.run();
        engine.stopRequested = true;
        const r = await engine.regenJson(1, '');
        expect(r.status).toBe('done');
        expect(Object.values(engine.exportWorldbook().entries).some((e) => e.comment === '角色 - 苏白')).toBe(true);
        bad = true;
        const before = engine.results[1].calls.length;
        await engine.rerollLayer(1);
        expect(engine.results[1].status).toBe('done');
        expect(engine.results[1].calls.length).toBeGreaterThan(before);
    });

    it('撤销上一次修改：重新输出 JSON、重 roll 后能一步步退回，世界书跟着退', async () => {
        let n = 0;
        const { engine } = makeEngine((layer, prompt) => {
            if (prompt.includes('只按要求输出这一层的')) return '<改写判定>{"触发": false}</改写判定>\n<世界书>{"角色": {"坏人": {"关键词": ["坏人"], "写法": "完整", "内容": "改坏了"}}}</世界书>\n<表格>{}</表格>';
            if (layer === 1) n++;
            return reply({ title: layer === 1 ? `第二层第${n}版` : `第${layer + 1}段`, wb: layer === 1 && n === 1 ? { 角色: { 好人: { 关键词: ['好人'], 写法: '完整', 内容: '原来的' } } } : {} });
        });
        await engine.run();
        const names = () => Object.values(engine.exportWorldbook().entries).map((e) => e.comment);
        await engine.regenJson(1, '');
        expect(names()).toContain('角色 - 坏人');
        await engine.rerollLayer(1);
        expect(engine.results[1].parsed.title).toBe('第二层第2版');
        expect(engine.results[1].undo.map((u) => u.label)).toEqual(['重 roll', '只重新输出 JSON']);
        const calls = engine.results[1].calls.length;
        expect(engine.undoLayer(1).label).toBe('重 roll');
        expect(names()).toContain('角色 - 坏人');
        expect(engine.results[1].calls.length).toBe(calls);
        engine.undoLayer(1);
        expect(names()).toContain('角色 - 好人');
        expect(names()).not.toContain('角色 - 坏人');
        expect(engine.results[1].parsed.title).toBe('第二层第1版');
        expect(() => engine.undoLayer(1)).toThrow();
        // 存档恢复后还能撤销
        await engine.regenJson(1, '');
        const { engine: e2 } = makeEngine(() => '');
        e2.restore(JSON.parse(JSON.stringify(engine.serialize())));
        e2.undoLayer(1);
        expect(Object.values(e2.exportWorldbook().entries).map((e) => e.comment)).not.toContain('角色 - 坏人');
    });

    it('小说更新：只把新增章节接在后面，已有的层和结果不动', async () => {
        const { engine } = makeEngine((layer) => reply({ title: `第${layer + 1}段` }));
        await engine.run();
        const n = engine.layers.length;
        const done = engine.results.slice();
        const old = engine.layers.flatMap((l) => l.paras.map((p) => p.text)).join('\n');
        const more = '\n第九十九章 新的一章\n' + Array.from({ length: 40 }, (_, k) => `新内容第${k}段，雨还在下，人还在等，故事还在继续往前走。`).join('\n');
        const res = engine.appendText(old + more);
        expect(res.from).toBe(n);
        expect(res.added).toBeGreaterThan(0);
        expect(engine.layers.length).toBe(n + res.added);
        engine.results.slice(0, n).forEach((r, k) => expect(r).toBe(done[k]));
        expect(engine.results[n]).toBeNull();
        expect(engine.layers[n].index).toBe(n);
        expect(engine.layers[n].paras[0].text).toContain('第九十九章');
        const lastOldId = Math.max(...engine.layers.slice(0, n).flatMap((l) => l.paras.map((p) => p.id)));
        expect(engine.layers[n].paras[0].id).toBe(lastOldId + 1);
        expect(engine.appendText(old + more).added).toBe(0);
        expect(() => engine.appendText('完全不同的一本书\n第一章\n别的内容')).toThrow('找不到');
        await engine.run();
        expect(engine.results.every((r) => r && r.status === 'done')).toBe(true);
        engine.results.slice(0, n).forEach((r, k) => expect(r).toBe(done[k]));
    });

    it('只导入新章节：接在旧全文后面，开头和旧结尾重叠的几段不重复', async () => {
        const { engine } = makeEngine((layer) => reply({ title: `第${layer + 1}段` }));
        await engine.run();
        const old = engine.layers.flatMap((l) => l.paras.map((p) => p.text));
        const chunk = old.slice(-4).join('\n') + '\n第九十九章 新的一章\n' + Array.from({ length: 40 }, (_, k) => `新内容第${k}段，故事接着往下走。`).join('\n');
        const n = engine.layers.length;
        const res = engine.appendText(old.join('\n') + '\n' + chunk);
        expect(res.added).toBeGreaterThan(0);
        const added = engine.layers.slice(n).flatMap((l) => l.paras.map((p) => p.text));
        expect(added[0]).toContain('第九十九章');
        expect(added.some((t) => old.slice(-4).includes(t))).toBe(false);
    });

    it('手动编辑一层：标题、正文、摘要换掉，导出用新的，后面的层保留，可以撤销', async () => {
        const { engine } = makeEngine((layer) => reply({ title: `第${layer + 1}段` }));
        await engine.run();
        const later = engine.results[2];
        const oldBody = engine.results[1].finalParas.join('\n');
        const nr = engine.manualEditLayer(1, { title: '我改的标题', body: '第一段我改了\n第二段', summary: '我写的摘要' });
        expect(nr.parsed.title).toBe('我改的标题');
        const f = engine.renderFloors().find((x) => x.layer === 1);
        expect(f.body).toContain('第一段我改了');
        expect(f.summary).toBe('我写的摘要');
        expect(engine.results[2]).toBe(later);
        expect(engine.manualEditLayer(1, { title: '我改的标题', body: '第一段我改了\n第二段', summary: '我写的摘要' })).toBeNull();
        expect(() => engine.manualEditLayer(1, { body: '  \n ' })).toThrow('正文不能是空的');
        expect(engine.undoLayer(1).label).toBe('手动编辑');
        expect(engine.results[1].finalParas.join('\n')).toBe(oldBody);
    });

    it('整理条目：按提示词让 AI 去重，确认后换上，可以撤销', async () => {
        let got = '';
        const { engine } = makeEngine((layer, prompt) => {
            if (prompt.includes('世界书条目整理专家')) {
                got = prompt;
                return '```markdown\n整理后的林晚\n```';
            }
            if (layer === 0) return reply({ title: '一', wb: { 角色: { 林晚: { 关键词: ['林晚'], 写法: '完整', 内容: '性别：女\n性别：女\n喜欢猫' } } } });
            return reply({ title: `第${layer + 1}段` });
        });
        await engine.run();
        const r = await engine.consolidateEntry('角色', '林晚');
        expect(got).toContain('喜欢猫');
        expect(r.after).toBe('整理后的林晚');
        const ent = () => Object.values(engine.exportWorldbook().entries).find((e) => e.comment === '角色 - 林晚').content;
        expect(ent()).toContain('喜欢猫');
        expect(engine.applyConsolidated([{ category: '角色', name: '林晚', content: r.after }])).toBe(1);
        expect(ent()).toBe('整理后的林晚');
        engine.removeWbEdit(0);
        expect(ent()).toContain('喜欢猫');
    });

    it('分层后再切到「中文也整层输出」，不用重新分层，下一次请求就按整层输出', () => {
        const { engine } = makeEngine(normal);
        expect(engine.buildRequestFor(0).prompt).toContain('只输出补丁');
        engine.settings.translateMode = 'full';
        const p = engine.buildRequestFor(0).prompt;
        expect(p).toContain('整层输出要求');
        expect(p).not.toContain('只输出补丁');
        expect(engine.layers[0].fullZh).toBe(true);
        engine.settings.translateMode = 'auto';
        expect(engine.buildRequestFor(0).prompt).toContain('只输出补丁');
    });

    it('补丁写进 <改写正文> 时按补丁打到原文上，楼层里不出现补丁行', async () => {
        const { engine } = makeEngine((layer) =>
            layer === 0 ? reply({ rewritten: 'P2 | 你来了。” | +裘月寒抬眸道。\n[P3-P4 同原文]' }) : normal(layer),
        );
        await engine.run();
        const r = engine.results[0];
        expect(r.status).toBe('done');
        const text = r.finalParas.join('\n');
        expect(text).toContain('裘月寒抬眸道。');
        expect(text).not.toContain('P2 |');
        expect(text).not.toContain('同原文');
    });

    it('中间层重跑后，后面的状态按新结果重新算（不用旧缓存）', async () => {
        let round = 1;
        const responder = (layer) =>
            reply({
                title: `第${layer + 1}段`,
                tb: { 事件历史: [{ 操作: '插入', 数据: { 事件: `第${round}轮事件${layer + 1}` } }] },
            });
        const { engine } = makeEngine(responder);
        await engine.run();
        expect(engine.exportTables().find((t) => t.name === '事件历史').data.slice(1).map((r) => r[0])).toEqual(['第1轮事件1', '第1轮事件2', '第1轮事件3']);
        round = 2;
        engine.resetFrom(1);
        await engine.run();
        expect(engine.exportTables().find((t) => t.name === '事件历史').data.slice(1).map((r) => r[0])).toEqual(['第1轮事件1', '第2轮事件2', '第2轮事件3']);
        // 和从头跑一遍的新引擎结果一致
        const fresh = makeEngine((layer) => (layer === 0 ? (round = 1, responder(0)) : (round = 2, responder(layer)))).engine;
        await fresh.run();
        expect(fresh.exportTables()).toEqual(engine.exportTables());
        expect(fresh.renderFloors().map((f) => f.mes)).toEqual(engine.renderFloors().map((f) => f.mes));
    });

    it('只有 JSON 坏了：只发一次修格式请求，不重写正文', async () => {
        const { engine, calls } = makeEngine((layer, last, n) => {
            if (/只修正格式/.test(last)) return '<世界书>\n{"角色": {"路长远": {"内容": "修好了"}}}\n</世界书>';
            const r = normal(layer);
            return layer === 0 ? r.replace(/<世界书>[\s\S]*?<\/世界书>/, '<世界书>{"角色": {{坏</世界书>') : r;
        });
        await engine.run();
        const l0 = calls.filter((c) => c.info.layer === 0);
        expect(l0.length).toBe(2);
        expect(l0[1].info.purpose).toBe('repair');
        expect(engine.results[0].status).toBe('done');
        expect(engine.results[0].parsed.worldbook.角色.路长远.内容).toBe('修好了');
        const cs = engine.results[0].calls;
        expect(cs.map((c) => c.purpose)).toEqual(['layer', 'repair']);
        expect(cs[0].problem).toContain('<世界书> 不是合法 JSON');
        expect(cs[0].raw).toContain('{"角色": {{坏');
        expect(cs[1].raw).toContain('修好了');
        expect(cs[1].request.map((m) => m.content).join()).toContain('只修正格式');
    });

    it('每层记下输入输出 token：接口给了用量就用真实的，没给就估算', async () => {
        const { engine } = makeEngine((layer) => (layer === 1 ? normal(layer) : { text: normal(layer), usage: { prompt_tokens: 1000 + layer, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 300 } } }));
        await engine.run();
        expect(engine.results[0].tokens).toEqual({ input: 1000, output: 200, cached: 300, calls: 1, estimated: false });
        expect(engine.results[1].tokens.estimated).toBe(true);
        expect(engine.results[1].tokens.input).toBeGreaterThan(0);
        // 合并世界书旧条目的小请求也算在那一层上
        expect(engine.stats.inputTokens).toBe(engine.results.reduce((n, r) => n + r.tokens.input, 0));
        expect(engine.stats.cachedTokens).toBe(engine.results.reduce((n, r) => n + r.tokens.cached, 0));
    });

    it('界面高亮：补丁层标出补充的话，去掉标记和楼层正文一致，楼层本身不带标记', async () => {
        const { engine } = makeEngine(normal);
        await engine.run();
        const floor = engine.renderFloors()[0];
        const m = engine.markedBody(0);
        expect(m).toContain('\uE000裘月寒抬眸道。\uE001');
        expect(C.stripMarks(m)).toBe(floor.body);
        expect(/[\uE000\uE001]/.test(floor.mes)).toBe(false);
    });

    it('导入酒馆可选标出补充的字：楼层 mes 带标记，body 不带', async () => {
        const { engine } = makeEngine(normal);
        await engine.run();
        const plain = engine.renderFloors()[0];
        expect(plain.mes).not.toContain('<mark>');
        const f = engine.renderFloors({ highlight: 'mark' })[0];
        expect(f.mes).toContain('<mark>裘月寒抬眸道。</mark>');
        expect(f.body).toBe(plain.body);
        expect(engine.renderFloors({ highlight: 'color' })[0].mes).toContain('<span style="color:#e67e22">裘月寒抬眸道。</span>');
        // 跨行的标记每行单独闭合
        expect(C.marksToHtml('a\uE000b\nc\uE001d', 'mark')).toBe('a<mark>b</mark>\n<mark>c</mark>d');
    });

    it('界面高亮：翻译层按 AI 标的 ⟪⟫ 高亮，正文里不带标记', async () => {
        const pad = '雨一直下个不停。'.repeat(40);
        const body = `第1话 雨夜\n“来了啊。”月寒说道。⟪她的手在发抖。⟫\n⟪\n新加的一整段。\n⟫\n${pad}`;
        const engine = C.createEngine({
            settings: { aliasReplaceBy: 'text', layerChars: 100000, reviewMode: 'off', retries: 0, tablesEnabled: false },
            callModel: async () => `<bt>雨夜</bt>\n<摘要>x</摘要>\n<正文>\n${body}\n</正文>\n<改写判定>{"触发": false}</改写判定>\n<世界书>{}</世界书>\n<表格>{}</表格>`,
        });
        engine.prepare('第1話 雨の夜\n' + '雨の音がする。'.repeat(200));
        await engine.run();
        const floor = engine.renderFloors()[0];
        expect(/[⟪⟫]/.test(floor.mes)).toBe(false);
        const m = engine.markedBody(0);
        expect(m).toContain('\uE000她的手在发抖。\uE001');
        expect(m).toContain('\uE000新加的一整段。\uE001');
        expect(C.stripMarks(m)).toBe(floor.body);
    });

    it('翻译时带上一层原文结尾同样字数，让 AI 补漏译', async () => {
        const prompts = [];
        const engine = C.createEngine({
            settings: { layerChars: 300, reviewMode: 'off', retries: 0, tablesEnabled: false, prevTailChars: 20 },
            callModel: async (messages) => {
                prompts.push(messages[messages.length - 1].content);
                return `<bt>雨夜</bt>\n<摘要>x</摘要>\n<正文>\n${Array.from({ length: 40 }, (_, k) => `听见了第${k}次声音，雨一直下。`).join('\n')}\n译文${prompts.length}结尾在这里\n</正文>\n<改写判定>{"触发": false}</改写判定>\n<世界书>{}</世界书>\n<表格>{}</表格>`;
            },
        });
        const lines = (w) => Array.from({ length: 40 }, (_, k) => `${w}が${k}回聞こえた。`).join('\n');
        engine.prepare(`第1話 雨の夜\n${lines('雨の音')}\n最後の一言だ。\n第2話 朝\n${lines('風の音')}`);
        expect(engine.layers.length > 1).toBe(true);
        await engine.run();
        expect(prompts[0]).not.toContain('<上一层原文结尾>');
        expect(prompts[1]).toContain('译文1结尾在这里\n</上一层结尾>');
        const src = prompts[1].slice(prompts[1].indexOf('<上一层原文结尾>'), prompts[1].indexOf('</上一层原文结尾>'));
        const last = engine.layers[0].paras.map((p) => p.text).join('\n').slice(-5);
        expect(src).toContain(last);
        expect(src.length <= '<上一层原文结尾>\n'.length + 20).toBe(true);
        expect(prompts[1]).toContain('漏掉的那几句译出来');
    });

    it('按已跑完的层的平均耗时估算剩余时间', async () => {
        const { engine } = makeEngine(normal);
        expect(engine.estimateRemaining()).toBe(0);
        await engine.run();
        expect(engine.results.every((r) => r.ms >= 0)).toBe(true);
        engine.results[0].ms = 60000;
        engine.results[1].ms = 120000;
        engine.results[2] = null;
        expect(engine.layers.length).toBe(3);
        expect(engine.estimateRemaining()).toBe(90000);
    });

    it('修格式的请求不套预设', async () => {
        const { engine, calls } = makeEngine((layer, last) => {
            if (/只修正格式/.test(last)) return '<表格>{}</表格>';
            const r = normal(layer);
            return layer === 0 ? r.replace(/<表格>[\s\S]*?<\/表格>/, '<表格>{坏</表格>') : r;
        });
        await engine.run();
        const fix = calls.find((c) => c.info.purpose === 'repair');
        expect(fix.messages.length).toBe(2);
        expect(fix.messages[0].role).toBe('system');
    });

    it('界面高亮：整层改写的层标出原文里没有的段落', async () => {
        const { engine } = makeEngine((layer) => (layer === 0 ? reply({ rewritten: '“你来了。”\n新写的一段。', judge: { 触发: true, 规则: 'x', 说明: '', 回归原文: false } }) : normal(layer)));
        await engine.run();
        const m = engine.markedBody(0);
        expect(m).toContain('\uE000新写的一段。\uE001');
        expect(m).not.toContain('\uE000“你来了。”');
    });

    it('修格式的请求也算进这一层的用量', async () => {
        const { engine } = makeEngine((layer, last) => {
            if (/只修正格式/.test(last)) return { text: '<表格>{}</表格>', usage: { input_tokens: 50, output_tokens: 5 } };
            const r = normal(layer);
            return { text: layer === 0 ? r.replace(/<表格>[\s\S]*?<\/表格>/, '<表格>{坏</表格>') : r, usage: { input_tokens: 900, output_tokens: 100 } };
        });
        await engine.run();
        expect(engine.results[0].tokens).toEqual({ input: 950, output: 105, cached: 0, calls: 2, estimated: false });
    });

    it('修格式也修不好：丢掉坏的 JSON 块，正文照用', async () => {
        const { engine, calls } = makeEngine((layer, last) => {
            if (/只修正格式/.test(last)) return '还是坏的';
            const r = normal(layer);
            return layer === 0 ? r.replace(/<表格>[\s\S]*?<\/表格>/, '<表格>{坏</表格>') : r;
        });
        await engine.run();
        expect(calls.filter((c) => c.info.layer === 0).length).toBe(2);
        expect(engine.results[0].status).toBe('done');
        expect(engine.results[0].warnings[0]).toContain('表格');
        expect(engine.renderFloors()[0].mes).toContain('裘月寒抬眸道');
    });

    it('输出格式放在原文后面', async () => {
        const { engine, calls } = makeEngine(normal);
        await engine.run();
        const p = calls[0].messages.map((m) => m.content).join('\n');
        expect(p.lastIndexOf('## 输出格式') > p.lastIndexOf('</原文>')).toBe(true);
        expect(p.trim().endsWith('代码块标记。')).toBe(true);
    });

    it('输出格式和 JSON 提醒可以自定义，清空输出格式就用默认的', async () => {
        const run = async (extra) => {
            const { engine, calls } = makeEngine(normal, extra);
            await engine.run();
            return calls[0].messages.map((m) => m.content).join('\n');
        };
        const custom = await run({ outputFormat: C.OUTPUT_FORMAT + '\n<我的标签>随便</我的标签>', jsonReminder: '记得写好 JSON' });
        expect(custom).toContain('<我的标签>随便</我的标签>');
        expect(custom.trim().endsWith('记得写好 JSON')).toBe(true);
        const empty = await run({ outputFormat: '' });
        expect(empty).toContain('<改写判定>{"触发": false');
        expect(C.DEFAULT_SETTINGS.outputFormat).toBe(C.OUTPUT_FORMAT);
    });

    it('可以选择保留「=====」分隔线', () => {
        const text = '第一章 雨夜\n' + '雨声。'.repeat(50) + '\n=====\n' + '风声。'.repeat(50);
        const run = (extra) => {
            const engine = C.createEngine({ settings: { layerChars: 100000, ...extra }, callModel: async () => '' });
            engine.prepare(text);
            return engine.layers[0].paras.map((p) => p.text);
        };
        expect(run({}).includes('=====')).toBe(false);
        expect(run({ keepSeparatorLines: true }).includes('=====')).toBe(true);
        expect(C.adPatternsFor({ adPatterns: C.DEFAULT_AD_PATTERNS, keepSeparatorLines: true })).not.toContain('^=+$');
    });

    it('词语替换：楼层、世界书、表格都换，已生成的层不用重跑', async () => {
        const { engine } = makeEngine(normal);
        await engine.run();
        expect(engine.renderFloors()[0].mes).toContain('裘月寒');
        engine.settings.wordReplaceMode = 'text';
        engine.settings.wordReplace = '裘月寒 → 裘寒月\n/雨+/ -> 风\n不完整的一行\n推门 →';
        const f = engine.renderFloors()[0];
        expect(f.mes).not.toContain('裘月寒');
        expect(f.mes).toContain('裘寒月抬眸道');
        expect(f.mes).not.toContain('推门');
        expect(JSON.stringify(engine.exportWorldbook())).not.toContain('雨');
        expect(C.parseWordReplace('a → b\n/[/ → x\n没箭头').length).toBe(1);
    });

    it('主角写成 {{user}} 默认交给 AI 按语境做，导出时不再按称呼硬换', async () => {
        const { engine, calls } = makeEngine(normal, { aliasReplaceBy: 'ai', wordReplace: '夏怜雪 → 夏雪' });
        await engine.run();
        const prompt = calls[1].messages.slice(-1)[0].content;
        expect(prompt).toContain('## 主角在输出里写成 {{user}}');
        expect(prompt).toContain('主角「路长远」');
        expect(prompt).toContain('另一个人也叫');
        expect(prompt.indexOf('## 主角在输出里写成') > prompt.indexOf('## 世界书任务')).toBe(true);
        expect(prompt.indexOf('## 名称和称呼替换') < prompt.indexOf('## 本层正文')).toBe(true);
        expect(prompt).toContain('指主角的名字和称呼一律写成 {{user}}');
        expect(engine.renderFloors()[0].mes).toContain('路长远推门而入');
        const text = makeEngine(normal, { aliasReplaceBy: 'text' });
        await text.engine.run();
        expect(text.calls[0].messages.slice(-1)[0].content).not.toContain('主角在输出里写成');
        expect(text.engine.renderFloors()[0].mes).toContain('{{user}}推门而入');
    });

    it('用某次请求的原始输出当这层结果：重新解析、后面的层保留、能撤销', async () => {
        const { engine } = makeEngine((layer) => normal(layer));
        await engine.run();
        const later = engine.results[2];
        const old = engine.results[1];
        const raw = normal(1).replace('摘要2', '摘要2-旧的那次');
        old.calls.push({ purpose: 'layer', attempt: 0, raw, problem: '当时误判' });
        const k = old.calls.length - 1;
        const res = await engine.adoptCall(1, k);
        expect(res.status).toBe('done');
        expect(engine.results[1].parsed.summary).toBe('摘要2-旧的那次');
        expect(engine.results[2]).toBe(later);
        engine.undoLayer(1);
        expect(engine.results[1].parsed.summary).toBe(old.parsed.summary);
        engine.results[1].calls.push({ purpose: 'layer', attempt: 0, raw: '坏掉的回复' });
        let msg = '';
        try {
            await engine.adoptCall(1, engine.results[1].calls.length - 1);
        } catch (e) {
            msg = e.message;
        }
        expect(msg.includes('还是不能用')).toBe(true);
    });

    it('只重 roll 一层，后面的层保留；失败时放回旧结果', async () => {
        let fail = false;
        const { engine, calls } = makeEngine((layer, last, n) => (fail ? '坏掉的回复' : normal(layer).replace('摘要' + (layer + 1), `摘要${layer + 1}-${n}`)));
        await engine.run();
        const later = engine.results[2];
        const oldSummary = engine.results[1].parsed.summary;
        const res = await engine.rerollLayer(1);
        expect(res.status).toBe('done');
        expect(engine.results[1].parsed.summary).not.toBe(oldSummary);
        expect(engine.results[2]).toBe(later);
        expect(engine.reviewing).toBe(null);
        expect(engine.renderFloors().length).toBe(3);
        fail = true;
        const kept = engine.results[1];
        const bad = await engine.rerollLayer(1);
        expect(bad.status).toBe('failed');
        expect(engine.results[1]).toBe(kept);
        fail = false;
        await engine.redoWithFeedback(0, '多写点', { keepLater: true });
        expect(engine.results[2]).toBe(later);
        expect(calls.slice(-1)[0].messages.slice(-1)[0].content).toContain('多写点');
        await engine.redoWithFeedback(0, '再来');
        expect(engine.results[1]).toBe(null);
    });

    it('生成简介默认不套预设，格式放最后，处理中标记 running', async () => {
        let seen;
        const { engine } = makeEngine((layer, last) => (/角色卡信息/.test(last) ? '<简介>一部小说</简介>\n<场景>导入</场景>' : normal(layer)));
        await engine.run();
        const req = engine.buildCardInfoRequest();
        expect(req.messages.length).toBe(1);
        expect(req.prompt).toContain('不是续写小说');
        expect(req.prompt.indexOf('## 分层摘要') < req.prompt.indexOf('## 输出格式')).toBe(true);
        const job = engine.generateCardInfo();
        seen = engine.running;
        const info = await job;
        expect(seen).toBe(true);
        expect(engine.running).toBe(false);
        expect(info).toEqual({ description: '一部小说', scenario: '导入' });
    });

    it('提示词构成：按小节计字，算出预设部分，找出重复发送的', () => {
        const prompt = '任务开头\n\n## 世界书任务\nabc\n\n## 本层正文（第 1 层）\n' + '原文'.repeat(50);
        const big = '预设里很长的一段。'.repeat(30);
        const b = C.promptBreakdown(prompt, [{ role: 'system', content: big }, { role: 'user', content: prompt }]);
        expect(b.parts.map((x) => x.name)).toEqual(['酒馆预设和其他消息', '本层正文', '世界书任务', '任务说明']);
        expect(Math.abs(b.parts.reduce((a, x) => a + x.chars, 0) - b.total) < 10).toBe(true);
        expect(b.promptCopies).toBe(1);
        expect(b.repeats).toEqual([]);
        const dup = C.promptBreakdown(prompt, [{ role: 'system', content: big }, { role: 'system', content: big }, { role: 'user', content: prompt + '\n\n' + prompt }]);
        expect(dup.promptCopies).toBe(2);
        expect(dup.repeats[0].count).toBe(2);
    });

    it('每层可以提前写专属提示词，跑到这层时放在提示词最后', async () => {
        const { engine, calls } = makeEngine(normal);
        engine.setLayerNote(1, '  这层女主先开口  ');
        expect(engine.layers[1].note).toBe('这层女主先开口');
        await engine.run();
        const promptOf = (k) => calls.find((c) => c.info.layer === k).messages.slice(-1)[0].content;
        expect(promptOf(0)).not.toContain('这一层的额外要求');
        expect(promptOf(1).trim().endsWith('这层女主先开口')).toBe(true);
        const saved = engine.serialize();
        const again = makeEngine(normal).engine;
        again.restore(JSON.parse(JSON.stringify(saved)));
        expect(again.layers[1].note).toBe('这层女主先开口');
        engine.prepare(NOVEL);
        expect(engine.layers[1].note).toBe('这层女主先开口');
        engine.setLayerNote(1, '');
        expect('note' in engine.layers[1]).toBe(false);
    });

    it('词语替换默认交给 AI 按语境换，导出时不再按文字换', async () => {
        const { engine, calls } = makeEngine(normal, { wordReplace: '路长远 → 路远\n推门 →' });
        await engine.run();
        const prompt = calls[0].messages[calls[0].messages.length - 1].content;
        expect(prompt).toContain('## 名称和称呼替换');
        expect(prompt).toContain('- 路长远 → 路远');
        expect(prompt).toContain('- 推门 → （删掉）');
        expect(prompt).toContain('用「=」补丁改');
        expect(prompt.trim().endsWith('推门 → （删掉）')).toBe(true);
        expect(engine.renderFloors()[0].mes).toContain('推门');
        const text = makeEngine(normal, { wordReplace: '路长远 → 路远', wordReplaceMode: 'text' });
        await text.engine.run();
        expect(text.calls[0].messages[text.calls[0].messages.length - 1].content).not.toContain('名称和称呼替换');
    });

    it('词语替换可以直接写进已生成的层', async () => {
        const { engine, calls } = makeEngine(normal);
        await engine.run();
        const before = calls.length;
        const pv = engine.previewReplaceInResults('裘月寒 → 裘寒月\n没有的词 → x\n坏行');
        expect(pv.rules.map((r) => r.text)).toEqual(['裘月寒 → 裘寒月', '没有的词 → x']);
        expect(pv.rules[0].count).toBeGreaterThan(0);
        expect(pv.rules[1].count).toBe(0);
        const h = pv.hits.find((x) => x.where === '正文');
        expect([h.layer, h.from, h.to]).toEqual([0, '裘月寒', '裘寒月']);
        expect(h.post.startsWith('抬眸道')).toBe(true);
        expect(engine.results[0].finalParas.join('')).toContain('裘月寒');
        expect(C.findWordReplaceHits('甲乙甲', C.parseWordReplace('甲 → 丙\n丙乙 → 丁'), 1)).toEqual([
            { rule: 0, from: '甲', to: '丙', pre: '', post: '乙…' },
            { rule: 0, from: '甲', to: '丙', pre: '…乙', post: '' },
            { rule: 1, from: '丙乙', to: '丁', pre: '', post: '丙' },
        ]);
        expect(engine.applyReplaceToResults('')).toBe(0);
        expect(engine.applyReplaceToResults('裘月寒 → 裘寒月')).toBeGreaterThan(0);
        const r = engine.results[0];
        expect(r.finalParas.join('')).toContain('裘寒月');
        expect(r.finalParas.join('')).not.toContain('裘月寒');
        expect(r.raw).not.toContain('裘月寒');
        const f = engine.renderFloors()[0];
        expect(f.mes).toContain('裘寒月');
        expect(f.mes).not.toContain('裘月寒');
        expect(JSON.stringify(engine.exportWorldbook())).not.toContain('裘月寒');
        const marked = engine.markedBody(0);
        expect(marked).not.toBeNull();
        expect(C.stripMarks(marked)).toBe(f.body);
        expect(engine.applyReplaceToResults('裘月寒 → 裘寒月')).toBe(0);
        expect(calls.length).toBe(before);
    });

    it('词语替换可以只换选中的地方（比如只换世界书）', async () => {
        const { engine } = makeEngine(normal);
        await engine.run();
        engine.results[0].parsed.summary = '裘月寒来了';
        const pv = engine.previewReplaceInResults('裘月寒 → 裘寒月');
        const wheres = new Set(pv.hits.map((h) => h.where));
        expect(wheres.has('正文')).toBe(true);
        expect(wheres.has('摘要')).toBe(true);
        const other = '摘要';
        const raw = engine.results[0].raw;
        expect(engine.applyReplaceToResults('裘月寒 → 裘寒月', [other])).toBeGreaterThan(0);
        // 正文和原始回复没动，选中的那一处换掉了
        expect(engine.results[0].finalParas.join('')).toContain('裘月寒');
        expect(engine.results[0].raw).toBe(raw);
        expect(engine.results[0].appliedReplace).toBeUndefined();
        const left = engine.previewReplaceInResults('裘月寒 → 裘寒月').hits;
        expect(left.some((h) => h.where === other)).toBe(false);
        expect(left.some((h) => h.where === '正文')).toBe(true);
        expect(engine.results[0].parsed.summary).toBe('裘寒月来了');
        // 再把正文也换掉
        expect(engine.applyReplaceToResults('裘月寒 → 裘寒月', ['正文'])).toBeGreaterThan(0);
        expect(engine.results[0].finalParas.join('')).not.toContain('裘月寒');
        const marked = engine.markedBody(0);
        expect(C.stripMarks(marked)).toBe(engine.renderFloors()[0].body);
    });

    it('词语替换预览里单独取消的几处不换，其余照换', async () => {
        const { engine } = makeEngine(normal);
        await engine.run();
        engine.results[0].parsed.summary = '裘月寒来了，裘月寒又走了';
        engine.results[0].finalParas = [...engine.results[0].finalParas, '裘月寒看着裘月寒的影子。'];
        const pv = engine.previewReplaceInResults('裘月寒 → 裘寒月');
        expect(pv.hits.every((h, k) => h.id === k)).toBe(true);
        const sums = pv.hits.filter((h) => h.where === '摘要');
        expect(sums.length).toBe(2);
        const body = pv.hits.filter((h) => h.where === '正文');
        expect(body.length).toBeGreaterThan(1);
        // 取消摘要第二处、正文第一处
        const skip = new Set([sums[1].id, body[0].id]);
        expect(engine.applyReplaceToResults('裘月寒 → 裘寒月', null, { skip })).toBeGreaterThan(0);
        expect(engine.results[0].parsed.summary).toBe('裘寒月来了，裘月寒又走了');
        const left = engine.previewReplaceInResults('裘月寒 → 裘寒月').hits;
        expect(left.map((h) => h.where).sort()).toEqual(['摘要', '正文']);
        expect(left.find((h) => h.where === '正文').post).toBe(body[0].post);
        // 世界书、表格里有的也照换（没取消）
        expect(left.some((h) => h.where === '世界书' || h.where === '表格')).toBe(false);
    });

    it('分隔线不会把上一行变成 Markdown 标题，**第二话** 也认成章节标题', () => {
        const lines = C.formatBodyHeadings(['笑了很久。', '---', '**第二话 试着幼驯染**', '正文', '=====', '后文', '***'], {}, '话');
        expect(C.fixSeparators(lines, 'bt')).toEqual(['笑了很久。', '<bt>\n#第2话：试着幼驯染\n</bt>', '正文', '', '=====', '后文']);
        expect(C.formatBodyHeadings(['---', '## 第1话 雨夜', '正文'], {}, '话', { dropFirst: true })).toEqual(['---', '正文']);
        expect(C.fixSeparators(['---', '正文'], 'bt')).toEqual(['正文']);
    });

    it('楼层里可以额外放 AI 回复里的标签', async () => {
        const { engine } = makeEngine((layer) => normal(layer) + '\n<Plotline>伏笔一</Plotline>\n<Calculated_data>次数: 1</Calculated_data>', { floorTags: 'Plotline，<Calculated_data>, 没有的, 正文' });
        await engine.run();
        const mes = engine.renderFloors()[0].mes;
        expect(mes).toContain('<Plotline>\n伏笔一\n</Plotline>');
        expect(mes.indexOf('<Calculated_data>') > mes.indexOf('</正文>')).toBe(true);
        expect(mes).not.toContain('<没有的>');
        expect(mes.split('<正文>').length).toBe(2);
        engine.settings.floorTagsBefore = 'TimeFormat';
        engine.results[0].raw += '\n<TimeFormat>第一天 夜</TimeFormat>';
        const m2 = engine.renderFloors()[0].mes;
        expect(m2.indexOf('</bt>') < m2.indexOf('<TimeFormat>')).toBe(true);
        expect(m2.indexOf('</TimeFormat>') < m2.indexOf('<正文>')).toBe(true);
        const plain = makeEngine((layer) => normal(layer) + '\n<Plotline>伏笔一</Plotline>');
        await plain.engine.run();
        expect(plain.engine.renderFloors()[0].mes).not.toContain('Plotline');
    });

    it('正文中间的 <details> 折叠块（心理特写）留在原位置，不挪到正文后面', () => {
        const d = '<details><summary style="color:#FFB6C1">[诺艾尔]{心理特写}</summary>\n……心跳声却比什么时候都响。\n</details>';
        const r = C.splitBodyBlocks(`第一段。\n${d}\n第二段。\n<Calc>\nx\n</Calc>`, '正文', ['TimeFormat']);
        expect(r.body).toBe(`第一段。\n${d}\n第二段。\n`);
        expect(r.extras).toEqual(['<Calc>\nx\n</Calc>']);
    });

    it('TimeFormat 夹在正文中间时留在原位置，只有正文最前面那块放到正文前面', async () => {
        const { engine } = makeEngine((layer, last) => (/你是小说修改助手/.test(last) ? '<修改>\n[E2] 后面插入：<TimeFormat>\n『第二天 早上』\n</TimeFormat>\n</修改>' : normal(layer)), { floorTagsBefore: 'TimeFormat' });
        await engine.run();
        const r = engine.results[0];
        r.finalParas = ['<TimeFormat>', '『第一天 夜』', '</TimeFormat>', ...r.finalParas.slice(0, 2), '<TimeFormat>', '『第一天 深夜』', '</TimeFormat>', ...r.finalParas.slice(2)];
        r.markedParas = null;
        const mes = engine.renderFloors()[0].mes;
        const body = mes.slice(mes.indexOf('<正文>'), mes.indexOf('</正文>'));
        // 开头那块在正文前面，中间那块并成一行留在原位，没有重复
        expect(mes.indexOf('『第一天 夜』') < mes.indexOf('<正文>')).toBe(true);
        expect(body).toContain('<TimeFormat>『第一天 深夜』</TimeFormat>');
        expect(body).not.toContain('第一天 夜』');
        expect(mes.split('<TimeFormat>').length).toBe(3);
        // 按要求改时 AI 看得到中间那块（带段号），新插进去的也留在原位
        await engine.editLayer(0, '把时间分散到每个场景');
        const mes2 = engine.renderFloors()[0].mes;
        const body2 = mes2.slice(mes2.indexOf('<正文>'), mes2.indexOf('</正文>'));
        expect(body2).toContain('<TimeFormat>『第二天 早上』</TimeFormat>');
        expect(body2).toContain('<TimeFormat>『第一天 深夜』</TimeFormat>');
        // 清空设置就照旧全挪到正文前面
        engine.settings.bodyInlineTags = '';
        const mes3 = engine.renderFloors()[0].mes;
        expect(mes3.slice(mes3.indexOf('<正文>'), mes3.indexOf('</正文>'))).not.toContain('TimeFormat');
    });

    it('AI 在补丁、按要求改里写了 ⟪⟫：正文里去掉，换成高亮；旧存档里漏进去的也清掉', async () => {
        let eng = null;
        const { engine } = makeEngine((layer, last) => {
            if (/你是小说修改助手/.test(last)) return '<修改>\n[E1] 替换：她⟪换了一身衣服⟫。\n</修改>';
            const p = eng.layers[layer].paras[1];
            return reply({ patches: `P${p.id} | ${p.text.slice(0, 6)} | +⟪补的一句。⟫` });
        });
        eng = engine;
        await engine.run();
        const f0 = engine.results[0].finalParas.join('\n');
        expect(f0).toContain('补的一句。');
        expect(/[⟪⟫]/.test(f0)).toBe(false);
        expect(engine.markedBody(0)).toContain('\uE000补的一句。\uE001');
        await engine.editLayer(0, '改一下');
        expect(engine.results[0].finalParas).toContain('她换了一身衣服。');
        expect(engine.markedBody(0)).toContain('\uE000她换了一身衣服。\uE001');
        // 旧版本存下来的：正文里还带着 ⟪⟫
        const data = JSON.parse(JSON.stringify(engine.serialize()));
        data.results[1].finalParas = ['开头⟪旧版漏的⟫结尾', ...data.results[1].finalParas.slice(1)];
        data.results[1].markedParas = null;
        engine.restore(data);
        expect(engine.results[1].finalParas[0]).toBe('开头旧版漏的结尾');
        expect(engine.markedBody(1)).toContain('开头\uE000旧版漏的\uE001结尾');
        expect(/[⟪⟫]/.test(engine.renderFloors().find((x) => x.layer === 1).mes)).toBe(false);
    });

    it('手动编辑其他标签：能改能删，正文里夹的也算，可以撤销', async () => {
        const { engine } = makeEngine((layer) => normal(layer) + '\n<Plotline>伏笔一</Plotline>\n<Calculated_data>次数: 1</Calculated_data>', { floorTags: 'Plotline,Calculated_data' });
        await engine.run();
        engine.results[0].finalParas = [...engine.results[0].finalParas, '<状态栏>血量 10</状态栏>'];
        const blocks = engine.layerTagBlocks(0);
        expect(blocks).toEqual(['<状态栏>血量 10</状态栏>', '<Plotline>\n伏笔一\n</Plotline>', '<Calculated_data>\n次数: 1\n</Calculated_data>']);
        expect(engine.manualEditLayer(0, { tags: blocks.join('\n\n') })).toBeNull();
        expect(() => engine.manualEditLayer(0, { tags: '<Plotline>x</Plotline>\n漏了标签' })).toThrow('标签外面');
        engine.manualEditLayer(0, { tags: '<Plotline>\n伏笔二\n</Plotline>' });
        const mes = engine.renderFloors()[0].mes;
        expect(mes).toContain('伏笔二');
        expect(mes).not.toContain('伏笔一');
        expect(mes).not.toContain('Calculated_data');
        expect(mes).not.toContain('状态栏');
        expect(engine.results[0].finalParas.join('\n')).not.toContain('状态栏');
        engine.manualEditLayer(0, { tags: '' });
        expect(engine.renderFloors()[0].mes).not.toContain('Plotline');
        engine.undoLayer(0);
        engine.undoLayer(0);
        expect(engine.renderFloors()[0].mes).toContain('<状态栏>血量 10</状态栏>');
        expect(engine.renderFloors()[0].mes).toContain('伏笔一');
    });

    it('只重新输出 JSON：正文不动，表格换成新的，之后的层保留', async () => {
        let runningDuring = null;
        let jsonReply = '<表格>{"事件历史": [{"操作": "插入", "数据": {"事件": "补上的事件"}}]}</表格>';
        const { engine, calls } = makeEngine((layer, last) => {
            if (/只修正格式/.test(last)) return '还是坏的';
            if (/只按要求输出这一层的/.test(last)) {
                runningDuring = engine.running;
                return jsonReply;
            }
            const r = normal(layer);
            return layer === 0 ? r.replace(/<表格>[\s\S]*?<\/表格>/, '<表格>{坏</表格>') : r;
        });
        await engine.run();
        expect(engine.results[0].warnings[0]).toContain('表格');
        const bodies = engine.renderFloors().map((f) => f.body);
        const later = engine.results[2];
        const nr = await engine.regenJson(0, '事件要写全');
        const req = calls[calls.length - 1];
        expect(req.info.purpose).toBe('json');
        // 请求期间算运行中（停止按钮可用），完了恢复
        expect(runningDuring).toBe(true);
        expect(engine.running).toBe(false);
        expect(req.messages[0].role).toBe('system');
        expect(req.messages[1].content).toContain('事件要写全');
        expect(req.messages[1].content).toContain('{坏');
        expect(nr.warnings).toEqual([]);
        expect(engine.renderFloors().map((f) => f.body)).toEqual(bodies);
        expect(engine.renderFloors()[0].tableEdit).toContain('补上的事件');
        expect(engine.results[2]).toBe(later);
        expect(engine.exportTables().find((t) => t.name === '事件历史').data.slice(1).map((r) => r[0])).toEqual(['补上的事件', '事件2', '事件3']);
        expect(engine.results[0].calls.map((c) => c.purpose)).toEqual(['layer', 'repair', 'json']);
        // 回复里一段都没有：报错，原结果不变，但请求记下来
        jsonReply = '我看不到 JSON';
        await expect(engine.regenJson(0, '')).rejects.toThrow('回复里没有');
        expect(engine.results[0]).toBe(nr);
        expect(engine.results[0].calls.length).toBe(4);
        expect(engine.results[0].calls[3].problem).toContain('回复里没有');
    });

    it('只重新输出表格，并从这层一直改到最后一层：世界书不动，每层表格按前一层新结果接着算', async () => {
        const seen = [];
        const { engine, calls } = makeEngine((layer, last) => {
            if (/只按要求输出这一层的/.test(last)) {
                seen.push(last);
                const n = seen.length;
                // AI 多写了世界书也不用
                return `<世界书>{"角色": {"乱入": {"关键词": ["乱入"], "内容": "不该进来"}}}</世界书>\n<表格>{"事件历史": [{"操作": "插入", "数据": {"事件": "重写事件${n}"}}]}</表格>`;
            }
            return normal(layer);
        });
        await engine.run();
        const bodies = engine.renderFloors().map((f) => f.body);
        const wbBefore = JSON.stringify(engine.exportWorldbook());
        const got = [];
        const out = await engine.regenJsonRange(1, '', { part: 'table' }, (k, res) => got.push([k, res.ok]));
        expect(out.done).toEqual([1, 2]);
        expect(out.failed).toEqual([]);
        expect(got).toEqual([[1, true], [2, true]]);
        expect(engine.running).toBe(false);
        // 提示词只要表格，不带世界书任务
        expect(seen[0]).toContain('<表格>');
        expect(seen[0]).not.toContain('<改写判定>{');
        expect(seen[0]).not.toContain('<世界书>JSON');
        expect(calls[calls.length - 1].info.purpose).toBe('json');
        expect(engine.renderFloors().map((f) => f.body)).toEqual(bodies);
        { const A = JSON.parse(wbBefore).entries; const B = engine.exportWorldbook().entries; expect(Object.values(B).map((e) => [e.comment, e.content])).toEqual(Object.values(A).map((e) => [e.comment, e.content])); }
        expect(engine.exportTables().find((t) => t.name === '事件历史').data.slice(1).map((r) => r[0])).toEqual(['事件1', '重写事件1', '重写事件2']);
        expect(engine.results[2].undo[engine.results[2].undo.length - 1].label).toBe('只重新输出表格');
    });

    it('多选两段（世界书 + 表格）并指定改到第几层：只发这两段，结束层之后的层不动', async () => {
        const seen = [];
        const { engine } = makeEngine((layer, last) => {
            if (/只按要求输出这一层的/.test(last)) {
                seen.push(last);
                return `<世界书>{}</世界书>\n<表格>{"事件历史": [{"操作": "插入", "数据": {"事件": "重写事件${seen.length}"}}]}</表格>`;
            }
            return normal(layer);
        });
        await engine.run();
        const third = engine.results[2];
        const out = await engine.regenJsonRange(0, '', { part: ['表格', '世界书'], to: 1 });
        expect(out.done).toEqual([0, 1]);
        expect(out.total).toBe(2);
        expect(seen.length).toBe(2);
        expect(seen[0]).toContain('<世界书>JSON');
        expect(seen[0]).toContain('<表格>JSON');
        expect(seen[0]).not.toContain('<改写判定>{');
        expect(engine.results[2]).toBe(third);
        expect(engine.results[1].undo[engine.results[1].undo.length - 1].label).toBe('只重新输出世界书、表格');
        await expect(engine.regenJsonRange(2, '', { part: ['表格'], to: 1 })).rejects.toThrow('结束层');
    });

    it('色情标记：提示词要 <色情>，判「是」的层楼层标题末尾加 🔞；补判、手动勾都能改', async () => {
        const { engine, calls } = makeEngine((layer, last) => {
            if (/只按要求输出这一层的/.test(last)) return /第 3 层已经定稿/.test(last) ? '<色情>是</色情>' : '<色情>否</色情>';
            return normal(layer) + (layer === 1 ? '\n<色情>是</色情>' : layer === 0 ? '\n<色情>否</色情>' : '');
        });
        await engine.run();
        expect(calls[0].messages[calls[0].messages.length - 1].content).toContain('<色情>');
        const h = () => engine.renderFloors().map((f) => f.heading);
        expect(h()[0]).not.toContain('🔞');
        expect(h()[1].endsWith('🔞')).toBe(true);
        expect(h()[2]).not.toContain('🔞');
        // 楼层里不多出 <色情> 标签
        expect(engine.renderFloors()[1].extras.join('')).not.toContain('色情');
        // 只补判色情：提示词不带 JSON 任务，世界书表格不动
        const wbBefore = JSON.stringify(engine.exportWorldbook());
        const out = await engine.regenJsonRange(0, '', { part: ['色情'] });
        expect(out.done).toEqual([0, 1, 2]);
        const last = calls[calls.length - 1].messages.map((m) => m.content).join('\n');
        expect(last).toContain('<色情>');
        expect(last).not.toContain('JSON.parse');
        expect(h()[1]).not.toContain('🔞');
        expect(h()[2].endsWith('🔞')).toBe(true);
        expect(JSON.stringify(engine.exportWorldbook())).toBe(wbBefore);
        expect(engine.results[2].undo[engine.results[2].undo.length - 1].label).toBe('只重新输出色情');
        // 手动勾
        engine.manualEditLayer(0, { nsfw: true });
        expect(h()[0].endsWith('🔞')).toBe(true);
        expect(engine.results[0].raw).toContain('<色情>是</色情>');
        engine.manualEditLayer(0, { nsfw: false });
        expect(h()[0]).not.toContain('🔞');
    });

    it('色情标记可以关掉、换符号；<色情> 内容的判读', () => {
        const p = (x) => C.parseLayerResponse(`<bt>t</bt><摘要>s</摘要><补丁></补丁><色情>${x}</色情>`, {}).nsfw;
        expect(p('是')).toBe(true);
        expect(p('「否」')).toBe(false);
        expect(p('没有')).toBe(false);
        expect(p('看不出')).toBe(null);
        expect(C.parseLayerResponse('<bt>t</bt><摘要>s</摘要><补丁></补丁>', {}).nsfw).toBe(null);
    });

    it('改到最后时某层没换成或有 JSON 用不上：停在那层，后面的层不动', async () => {
        let mode = 'bad';
        const { engine } = makeEngine((layer, last) => {
            if (/只按要求输出这一层的/.test(last)) {
                if (/第 2 层已经定稿/.test(last)) return mode === 'bad' ? '<表格>{坏</表格>' : '我不回';
                return '<表格>{"事件历史": [{"操作": "插入", "数据": {"事件": "新"}}]}</表格>';
            }
            if (/只修正格式/.test(last)) return '还是坏的';
            return normal(layer);
        });
        await engine.run();
        const third = engine.results[2];
        const out = await engine.regenJsonRange(0, '', { part: 'table' });
        expect(out.done).toEqual([0, 1]);
        expect(out.paused.index).toBe(1);
        expect(out.paused.partial).toBe(true);
        expect(engine.results[2]).toBe(third);
        mode = 'none';
        const out2 = await engine.regenJsonRange(1, '', { part: 'table' });
        expect(out2.done).toEqual([]);
        expect(out2.failed.map((x) => x.index)).toEqual([1]);
        expect(out2.paused.index).toBe(1);
        expect(engine.results[2]).toBe(third);
        expect(engine.running).toBe(false);
    });

    it('前面有层在重做时，只看后面某一层也能显示正文', async () => {
        const { engine } = makeEngine((layer) => normal(layer));
        await engine.run();
        const body2 = engine.renderFloors().find((f) => f.layer === 2).body;
        engine.results[1] = { ...engine.results[1], status: 'running' };
        expect(engine.renderFloors().map((f) => f.layer)).toEqual([0]);
        const f = engine.renderFloors({ gaps: true }).find((x) => x.layer === 2);
        expect(f && f.body).toBe(body2);
    });

    it('改到最后时点暂停：当前层写完就停，后面的层不动', async () => {
        let engineRef;
        const { engine } = makeEngine((layer, last) => {
            if (/只按要求输出这一层的/.test(last)) {
                engineRef.pauseAfterCurrentLayer();
                return '<表格>{"事件历史": [{"操作": "插入", "数据": {"事件": "新"}}]}</表格>';
            }
            return normal(layer);
        });
        engineRef = engine;
        await engine.run();
        const third = engine.results[2];
        const out = await engine.regenJsonRange(0, '', { part: 'table' });
        expect(out.done).toEqual([0]);
        expect(out.userPaused).toBe(1);
        expect(engine.results[2]).toBe(third);
        expect(engine.running).toBe(false);
    });

    it('只重新输出 JSON：旧回复里同一标签出现两次（后一段坏的），换的是读的那一段', async () => {
        const { engine } = makeEngine((layer, last) => {
            if (/只按要求输出这一层的/.test(last)) return '<世界书>{"角色": {"林晚": {"关键词": ["林晚"], "内容": "新的林晚"}}}</世界书>\n<表格>{}</表格>';
            const r = normal(layer);
            return layer === 0 ? r + '\n<世界书>{坏的</世界书>' : r;
        });
        await engine.run();
        expect(engine.results[0].warnings.join('')).toContain('世界书');
        const nr = await engine.regenJson(0, '');
        expect(nr.warnings).toEqual([]);
        expect(JSON.stringify(engine.exportWorldbook())).toContain('新的林晚');
        expect(C.replaceTag('<a>1</a> x <a>2</a>', 'a', '9')).toBe('<a>1</a> x <a>9</a>');
    });

    it('下一层带上一层正文结尾和指定的标签', async () => {
        const { engine, calls } = makeEngine((layer) => normal(layer) + (layer === 0 ? '\n<Plotline>雨夜相遇，埋下伏笔</Plotline>' : ''), { prevTailChars: 30, carryTags: '<Plotline>，不存在的' });
        await engine.run();
        const p0 = calls[0].messages.map((m) => m.content).join('\n');
        const p1 = calls[1].messages.map((m) => m.content).join('\n');
        expect(p0).not.toContain('<上一层结尾>');
        const tail = engine.results[0].finalParas.join('\n').slice(-30);
        expect(p1).toContain('<上一层结尾>');
        expect(p1).toContain(tail.slice(-10));
        expect(p1).toContain('<Plotline>\n雨夜相遇，埋下伏笔\n</Plotline>');
        // 第 2 层没输出 Plotline，第 3 层沿用第 1 层的
        const p2 = calls[2].messages.map((m) => m.content).join('\n');
        expect(p2).toContain('来自第 1 层');
        expect(p2).toContain('<Plotline>\n雨夜相遇，埋下伏笔\n</Plotline>');
        expect(p1).not.toContain('<不存在的>');
        expect(C.splitTagList('<Plotline>，摘要、 a')).toEqual(['Plotline', '摘要', 'a']);
        expect(C.splitTagList('Calculated data, <Calculated_data>')).toEqual(['Calculated data', 'Calculated_data']);
    });

    it('已经处理的层：没放进去的按锚点重新放、改过之后已在正文里的自动去掉、可以清掉', async () => {
        const { engine, calls } = makeEngine((layer, last) => (/你是小说修改助手/.test(last) ? '<修改>\n[E1] 后面插入：第三句补充。\n</修改>' : normal(layer)));
        await engine.run();
        const r = engine.results[0];
        const first = r.finalParas.find((t) => t.length > 12);
        const anchor = first.slice(2, 10);
        r.patchStats = { ...r.patchStats, failed: [
            { patch: { pid: 99999, anchor, op: 'after', text: '【第一句补充】' }, reason: '段号不在本层' },
            { patch: { pid: 99999, anchor: '正文里没有这句', op: 'after', text: '第二句补充' }, reason: '段号不在本层' },
            { patch: { pid: 99999, anchor: '也没有这句', op: 'after', text: '第三句补充。' }, reason: '段号不在本层' },
        ] };
        const res = engine.retryFailedPatches(0);
        expect([res.applied, res.left]).toEqual([1, 2]);
        const nr = engine.results[0];
        expect(nr.finalParas.join('\n')).toContain(anchor + '【第一句补充】');
        expect(nr.undo[0].label).toBe('重新放句子');
        // 按意见改：提示词里带上还没放进去的；改完已经在正文里的从列表去掉
        await engine.editLayer(0, '把没放进去的加进去');
        const prompt = calls[calls.length - 1].messages.map((m) => m.content).join('\n');
        expect(prompt).toContain('上次没能放进正文的补充句子');
        expect(prompt).toContain('第二句补充');
        expect(engine.results[0].patchStats.failed.map((f) => f.patch.text)).toEqual(['第二句补充']);
        expect(engine.dropFailedPatches(0)).toBe(1);
        expect(engine.results[0].patchStats.failed).toEqual([]);
        engine.undoLayer(0);
    });

    it('按意见只改几处：AI 自己找段落，只换那几段，后面的层保留', async () => {
        let editReply = '<修改>\n[E1] 替换：改好的第一段。\n第二行也算新段。\n[E2] 删除\n[E99] 删除\n</修改>\n<摘要>新摘要</摘要>';
        const { engine, calls } = makeEngine((layer, last) => (/你是小说修改助手/.test(last) ? editReply : normal(layer)));
        await engine.run();
        const before = engine.results[0].finalParas.slice();
        const later = engine.results[1];
        const res = await engine.editLayer(0, '第一段改一下');
        expect(res.mode).toBe('edit');
        expect([res.applied, res.bad]).toEqual([2, 1]);
        const req = calls[calls.length - 1];
        expect(req.info.purpose).toBe('edit');
        expect(req.messages.map((m) => m.content).join('\n')).toContain(`[E1] ${before[0]}`);
        expect(req.messages.map((m) => m.content).join('\n')).not.toContain('本层原著原文');
        const after = engine.results[0].finalParas;
        expect(after.slice(0, 2)).toEqual(['改好的第一段。', '第二行也算新段。']);
        expect(after.slice(2)).toEqual(before.slice(2));
        expect(engine.results[0].parsed.summary).toBe('新摘要');
        expect(engine.results[1]).toBe(later);
        // 高亮：改出来的段落标上
        const mb = engine.markedBody(0);
        expect(mb).toContain('\uE000改好的第一段。\uE001');
        expect(mb).toContain('\uE000第二行也算新段。\uE001');

        // 勾了「带上原文」：提示词里多一段原著原文
        await engine.editLayer(0, '改回原文', { withSource: true });
        expect(calls[calls.length - 1].messages.map((m) => m.content).join('\n')).toContain('本层原著原文');

        // AI 说要整层重做：退回整层重做
        editReply = '<整层重做>要整体换写法</整层重做>';
        const n = calls.length;
        const res2 = await engine.editLayer(0, '整体换成第一人称', { keepLater: true });
        expect(res2.mode).toBe('full');
        expect(calls[n + 1].info.purpose).not.toBe('edit');
        expect(engine.results[0].status).toBe('done');
        // 没有能用的修改：报错，原结果不变
        editReply = '我不知道';
        const cur = engine.results[0];
        await expect(engine.editLayer(0, 'x')).rejects.toThrow('没有能用的');
        expect(engine.results[0]).toBe(cur);
    });

    it('按要求改往后连着改：同一个要求逐层改到指定层，不用改的、要整层重做的跳过，失败的保留', async () => {
        // 第 1 层改一段，第 2 层回空的 <修改>（不用改），第 3 层说要整层重做
        const edit = { 0: '<修改>\n[E1] 替换：第一层改好。\n</修改>', 1: '<修改></修改>', 2: '<整层重做>要整体换写法</整层重做>' };
        const { engine, calls } = makeEngine((layer, last) => (/你是小说修改助手/.test(last) ? edit[layer] : normal(layer)));
        await engine.run();
        expect(engine.layers.length).toBe(3);
        const keep1 = engine.results[1];
        const keep2 = engine.results[2];
        const seen = [];
        const out = await engine.editLayerRange(0, '把雨声删掉', { to: 2 }, (k, x) => seen.push([k, x.ok && x.res.mode]));
        expect(seen).toEqual([[0, 'edit'], [1, 'none'], [2, 'needs-full']]);
        expect([out.edited, out.unchanged, out.needsFull.map((x) => x.index), out.failed]).toEqual([[0], [1], [2], []]);
        expect(engine.results[0].finalParas[0]).toBe('第一层改好。');
        expect(engine.results[1].finalParas).toEqual(keep1.finalParas);
        expect(engine.results[2].finalParas).toEqual(keep2.finalParas);
        // 连着改时提示词告诉 AI 这层没问题就回空的修改；没有整层重做请求
        const editCalls = calls.filter((c) => c.info.purpose === 'edit');
        expect(editCalls.length).toBe(3);
        expect(editCalls[0].messages.map((m) => m.content).join('\n')).toContain('只输出一个空的 <修改></修改>');
        expect(calls[calls.length - 1].info.purpose).toBe('edit');
        expect(engine.running).toBeFalsy();
        expect(engine.editing.size).toBe(0);
        // 只改到第 2 层：第 3 层不发请求；某层失败保留原样，接着往后
        edit[0] = '我不知道';
        edit[1] = '<修改>\n[E1] 替换：第二层改好。\n</修改>';
        const n = calls.length;
        const cur0 = engine.results[0];
        const out2 = await engine.editLayerRange(0, '再改', { to: 1 });
        expect(calls.length - n).toBe(2);
        expect(out2.failed.map((x) => x.index)).toEqual([0]);
        expect(out2.edited).toEqual([1]);
        expect(engine.results[0]).toBe(cur0);
        expect(engine.results[1].finalParas[0]).toBe('第二层改好。');
        // 连着两层失败就停下
        edit[0] = edit[1] = edit[2] = '我不知道';
        const out3 = await engine.editLayerRange(0, '又改', {});
        expect(out3.failed.length).toBe(2);
        expect(out3.paused.index).toBe(1);
        await expect(engine.editLayerRange(2, 'x', { to: 1 })).rejects.toThrow('结束层');
    });

    it('按意见只改几处：第一层也带上事实账本、改写安排和专属提示词', async () => {
        const calls = [];
        const engine = C.createEngine({
            settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 1 },
            tableTemplate: TEMPLATE,
            ledgerManual: [{ from: 0, text: '奴隶制度已经废除' }],
            planFor: (i) => (i === 0 ? { instruction: '主角不收奴隶' } : null),
            callModel: async (messages, info) => {
                calls.push({ messages, info });
                return /你是小说修改助手/.test(messages[messages.length - 1].content) ? '<修改>\n[E1] 替换：新。\n</修改>' : normal(info.layer);
            },
        });
        engine.prepare(NOVEL);
        engine.setLayerNote(0, '这层要写雨');
        await engine.run();
        await engine.editLayer(0, '改一下');
        const p = calls[calls.length - 1].messages.map((m) => m.content).join('\n');
        expect(p).toContain('奴隶制度已经废除');
        expect(p).toContain('主角不收奴隶');
        expect(p).toContain('这层要写雨');
        // 正式处理第一层本来就带
        expect(calls[0].messages.map((m) => m.content).join('\n')).toContain('奴隶制度已经废除');
    });

    it('按意见只改几处：带世界书、表格、其他规则、上一层结尾、名称替换；能只补世界书和表格', async () => {
        let editReply = '<世界书>{"角色": {"林晚": {"关键词": ["林晚"], "内容": "补上的林晚"}}}</世界书>\n<表格>{"事件历史": [{"操作": "插入", "数据": {"事件": "改后的事件"}}]}</表格>';
        const { engine, calls } = makeEngine((layer, last) => (/你是小说修改助手/.test(last) ? editReply : normal(layer)), { extraRules: '别写脏话', prevTailChars: 20, wordReplace: '路长远 → 远', wbUpdateMode: 'auto' });
        await engine.run();
        const res = await engine.editLayer(1, '补一下林晚的世界书');
        const p = calls[calls.length - 1].messages.map((m) => m.content).join('\n');
        expect(p).toContain('别写脏话');
        expect(p).toContain('<上一层结尾>');
        expect(p).toContain('这一层上次输出的世界书');
        expect(p).toContain('路长远第2层');
        expect(p).toContain('这一层上次输出的表格操作');
        expect(res.mode).toBe('edit');
        expect(res.worldbook).toBe(1);
        expect(res.table).toBe(true);
        const wb = engine.exportWorldbook();
        expect(JSON.stringify(wb)).toContain('补上的林晚');
        expect(JSON.stringify(wb)).toContain('{{user}}第2层');
        // 合并进原来的表格操作：这一层原来的事件还在
        expect(engine.exportTables().find((t) => t.name === '事件历史').data.slice(1).map((r) => r[0])).toEqual(['事件1', '事件2', '改后的事件', '事件3']);
        // 写了整份替换才换掉
        editReply = '<表格>{"整份替换": true, "事件历史": [{"操作": "插入", "数据": {"事件": "只要这条"}}]}</表格>';
        await engine.editLayer(1, '表格重来');
        expect(engine.exportTables().find((t) => t.name === '事件历史').data.slice(1).map((r) => r[0])).toEqual(['事件1', '只要这条', '事件3']);
    });

    it('世界书一律整条替换：只有给 AI 看过旧内容的条目才替换，不接在后面', () => {
        const wb = { 角色: { 林晚: { 关键词: ['林晚'], 内容: '旧的完整内容' }, 裘月寒: { 关键词: ['裘月寒'], 内容: '裘的旧内容' } } };
        const delta = { 角色: { 林晚: { 关键词: ['林晚'], 内容: '新的完整内容' }, 裘月寒: { 关键词: ['裘月寒'], 内容: '追加一句' } } };
        const r = C.mergeWorldbook(wb, delta, { providedNames: new Set(['角色/林晚']), replaceOnly: true });
        expect(r.worldbook.角色.林晚.内容).toBe('新的完整内容');
        expect(r.worldbook.角色.裘月寒.内容).toBe('裘的旧内容');
        expect(r.log.map((x) => x.type)).toEqual(['replace', 'skip']);
        // 短的完整版也照样替换，不会当补充接在后面
        const r2 = C.mergeWorldbook(wb, { 角色: { 林晚: { 内容: '短' } } }, { providedNames: new Set(['角色/林晚']), replaceOnly: true });
        expect(r2.worldbook.角色.林晚.内容).toBe('短');
    });

    it('世界书整条替换（默认）：第 2 层没给 AI 看旧内容，另外合并；第 3 层看过、写了完整版，整条替换', async () => {
        const { engine, calls } = makeEngine((layer, prompt) => {
            if (prompt.includes('把新信息合进旧条目')) return JSON.stringify({ [prompt.match(/### (角色\/\S+)/)[1]]: '路长远第1层和第2层合并' });
            if (layer === 2) return reply({ title: '第3段', wb: { 角色: { 路长远: { 关键词: ['路长远'], 写法: '完整', 内容: '路长远第3层，完整的一整条人设' } } } });
            return normal(layer);
        });
        await engine.run();
        const p1 = calls[1].messages.map((m) => m.content).join('\n');
        expect(p1).toContain('完整一整条');
        expect(p1).toContain('其他已有条目');
        expect(p1).toContain('角色/路长远');
        const p2 = calls[2].messages.map((m) => m.content).join('\n');
        expect(p2).toContain('### 角色 / 路长远');
        const ent = Object.values(engine.exportWorldbook().entries).find((e) => e.comment === '角色 - {{user}}');
        expect(ent.content).toBe('{{user}}第3层，完整的一整条人设');
    });

    it('世界书：只共用一个泛称关键词的两条不合并，名字或别称对上才合并', () => {
        const wb = { 角色: { '守卫（红发）': { 关键词: ['守卫（红发）', '守卫', '红发守卫'], 内容: 'A' } } };
        expect(C.findEntryByKey(wb, '角色', '守卫（白发）', ['守卫（白发）', '守卫', '白发守卫'])).toBe(null);
        expect(C.findEntryByKey(wb, '角色', '红发守卫', ['红发守卫'])).toBe('守卫（红发）');
        expect(C.findEntryByKey(wb, '角色', '小红', ['小红', '守卫（红发）'])).toBe('守卫（红发）');
        const r = C.mergeWorldbook(wb, { 角色: { '守卫（白发）': { 关键词: ['守卫'], 内容: 'B' } } }, { replaceOnly: true });
        expect(Object.keys(r.worldbook.角色)).toEqual(['守卫（红发）', '守卫（白发）']);
    });

    it('世界书：换了名字就改名；看过旧条目整条替换，没看过只改名不动内容', () => {
        const wb = { 角色: { 甲: { 关键词: ['甲'], 内容: 'A' }, '魅魔（白发）': { 关键词: ['魅魔（白发）'], 内容: '旧' }, 乙: { 关键词: ['乙'], 内容: 'B' } } };
        const delta = { 角色: { 拉娜: { 关键词: ['拉娜', '魅魔（白发）'], 内容: '新的完整内容' } } };
        const r = C.mergeWorldbook(wb, delta, { providedNames: new Set(['角色/魅魔（白发）']), replaceOnly: true });
        expect(Object.keys(r.worldbook.角色)).toEqual(['甲', '拉娜', '乙']);
        expect(r.worldbook.角色.拉娜.内容).toBe('新的完整内容');
        expect(r.worldbook.角色.拉娜.关键词).toEqual(['魅魔（白发）', '拉娜']);
        expect(r.log.some((x) => x.type === 'rename' && x.from === '魅魔（白发）' && x.name === '拉娜')).toBe(true);
        // 没给 AI 看过旧内容：只改名、加关键词，旧内容不动（后面的层按新名字能挑出来带全文）
        const r2 = C.mergeWorldbook(wb, { 角色: { 拉娜: { 关键词: ['拉娜', '魅魔（白发）'], 内容: '改名' } } }, { replaceOnly: true });
        expect(Object.keys(r2.worldbook.角色)).toEqual(['甲', '拉娜', '乙']);
        expect(r2.worldbook.角色.拉娜.内容).toBe('旧');
        expect(r2.worldbook.角色.拉娜.关键词).toContain('拉娜');
        const r3 = C.mergeWorldbook(wb, { 角色: { 拉娜: { 关键词: ['魅魔（白发）'], 内容: '追加' } } }, { providedNames: new Set(['角色/魅魔（白发）']) });
        expect(r3.worldbook.角色['魅魔（白发）'].内容).toContain('追加');
    });

    it('主角替换 mixed：全名程序换，单字和列出的易混称呼才交给 AI', async () => {
        const s = { ...C.DEFAULT_SETTINGS, aliasReplaceBy: 'mixed', protagonistName: '张三', aliasAmbiguous: '老大' };
        expect(C.isAmbiguousAlias('三', s)).toBe(true);
        expect(C.isAmbiguousAlias('老大', s)).toBe(true);
        expect(C.isAmbiguousAlias('张三', s)).toBe(false);
        // 只有全名（和包含全名的写法）程序换；昵称一律交给 AI，免得新人物也被这么叫时换错
        expect(C.aiAliasesOf(s, { aliases: ['张三', '三', '三哥', '张哥', '张三君'] })).toEqual(['三', '三哥', '张哥', '老大']);
        expect(C.isAmbiguousAlias('张三君', s, {})).toBe(false);
        expect(C.isAmbiguousAlias('张哥', s, {})).toBe(true);
        // 没有易混称呼时，提示词里不让 AI 换名字
        const { engine, calls } = makeEngine(normal, { aliasReplaceBy: 'mixed', aliasAmbiguous: '' });
        await engine.run();
        const p0 = calls[0].messages.map((m) => m.content).join('\n');
        expect(p0).not.toContain('写成 {{user}}（用户的硬性要求');
        // 导出时全名由程序换掉
        expect(engine.renderFloors().map((f) => f.mes).join('\n')).not.toContain('路长远');
        // 列了易混称呼：提示词只交代那几个
        const m2 = makeEngine(normal, { aliasReplaceBy: 'mixed', aliasAmbiguous: '远' });
        await m2.engine.run();
        const q = m2.calls[0].messages.map((m) => m.content).join('\n');
        expect(q).toContain('「远」');
        expect(q).toContain('全名不用你换');
    });

    it('主人、少爷这类身份称谓不当成主角称呼，提示词里也让 AI 保留', () => {
        expect(C.isGenericTitle('主人')).toBe(true);
        expect(C.isGenericTitle('主人', ['主人'])).toBe(false);
        // 前后加了修饰的身份称谓还是身份称谓；名字加后缀的不算
        for (const t of ['小少爷', '我的主人', '主人大人', '好哥哥', '夫君', '爸爸', '老师们']) expect(C.isGenericTitle(t)).toBe(true);
        for (const t of ['三哥', '小明', '张三君', '阿远', '路公子']) expect(C.isGenericTitle(t)).toBe(false);
        expect(C.isGenericTitle('小少爷', ['小少爷'])).toBe(false);
        expect(C.mergeAliases(['张三'], ['小少爷', '阿三'], { protagonistName: '张三', blacklist: ['阿三'] })).toEqual(['张三']);
        expect(C.mergeAliases(['张三'], ['主人', '少爷', '三哥'], { protagonistName: '张三' })).toEqual(['张三', '三哥']);
        expect(C.mergeAliases(['张三', '主人'], ['主人'], { protagonistName: '张三', keep: ['主人'] })).toEqual(['张三', '主人']);
        const s = { ...C.DEFAULT_SETTINGS, aliasReplaceBy: 'ai', protagonistName: '张三', aliasBlacklist: ['老张'] };
        expect(C.aiAliasesOf(s, { aliases: ['张三', '主人', '老张', '三哥'] })).toEqual(['三哥']);
        const sec = C.buildUserNameSection(s, { aliases: ['张三', '主人'] }, true);
        expect(sec).toContain('身份称谓');
        expect(sec).toContain('「老张」');
        expect(/已知称呼：[^）]*主人/.test(sec)).toBe(false);
    });

    it('程序换主角称呼时不误换别人名字里的同样几个字', () => {
        expect(C.applyAliases('张三和张三丰见面，张三先说话', ['张三'], '{{user}}', ['张三丰'])).toBe('{{user}}和张三丰见面，{{user}}先说话');
        expect(C.applyAliases('张三和张三丰', ['张三'], '{{user}}')).toBe('{{user}}和{{user}}丰');
    });

    it('主角替换 mixed：翻译层整篇交给 AI 换，补丁层只交代易混称呼', async () => {
        const s = { ...C.DEFAULT_SETTINGS, aliasReplaceBy: 'mixed', protagonistName: '张三' };
        expect(C.buildUserNameSection(s, { aliases: ['张三'] }, true)).toContain('一律写成');
        expect(C.buildUserNameSection(s, { aliases: ['张三'] }, false)).toBe('');
    });

    it('合并修改给的表格操作', () => {
        const old = { 事件历史: [{ 操作: '插入', 数据: { 事件: 'A' } }], 角色特征表格: [{ 操作: '插入', 数据: { 角色名: '甲', 身份: '学生' } }] };
        const m = C.mergeTableOps(old, { 事件历史: [{ 操作: '插入', 数据: { 事件: 'A' } }, { 操作: '插入', 数据: { 事件: 'B' } }], 角色特征表格: [{ 操作: '插入', 数据: { 角色名: '乙' } }] });
        expect(m.事件历史.map((o) => o.数据.事件)).toEqual(['A', 'B']);
        expect(m.角色特征表格.map((o) => o.数据.角色名)).toEqual(['甲', '乙']);
        expect(old.事件历史.length).toBe(1);
        expect(C.mergeTableOps(old, { 整份替换: true, 事件历史: [] })).toEqual({ 事件历史: [] });
    });

    it('审阅里按意见改：只改几处后回到审阅', async () => {
        const { engine } = makeEngine((layer, last) => (/你是小说修改助手/.test(last) ? '<修改>\n[E0] 后面插入：开头加一段。\n</修改>' : normal(layer)), { reviewMode: 'every' });
        await engine.run();
        expect(engine.reviewing).toBe(0);
        const old = engine.results[0].finalParas.slice();
        const res = await engine.rejectSmart('开头加点东西');
        expect(res.mode).toBe('edit');
        expect(engine.reviewing).toBe(0);
        expect(engine.results[0].finalParas).toEqual(['开头加一段。', ...old]);
        // 原来补丁的高亮照留，新加的也标上
        const mb = engine.markedBody(0);
        expect(mb).toContain('\uE000开头加一段。\uE001');
        expect(mb).toContain('\uE000裘月寒抬眸道。\uE001');
    });

    it('审阅里按意见重做没成功：原来的这层和后面的层放回去，回到审阅', async () => {
        let fail = false;
        const { engine } = makeEngine((layer, last) => {
            if (fail) return '格式完全不对';
            if (/你是小说修改助手/.test(last)) return '<整层重做>要整层换写法</整层重做>';
            return normal(layer);
        }, { reviewMode: 'every' });
        await engine.run();
        expect(engine.reviewing).toBe(0);
        const old = engine.results[0];
        // 整层重做路线
        fail = true;
        const res = await engine.reject('换个写法');
        expect(res.restored).toBe(true);
        expect(engine.results[0]).toBe(old);
        expect(engine.reviewing).toBe(0);
        // 按意见改 → AI 要整层重做 → 重做失败
        fail = false;
        const r2 = await engine.rejectSmart('换个写法');
        expect(r2.mode).toBe('full');
        expect(engine.results[0].status).toBe('done');
        expect(engine.reviewing).toBe(0);
    });

    it('解析修改回复', () => {
        const r = C.parseEditResponse('<修改>\n[E3] 改成：甲\nE5 后面插入：乙\n丙\n[E2] 前面插入:丁\n[E7] 删掉\n[E4] 替换：\n</修改>');
        expect(r.ops).toEqual([
            { n: 3, op: 'replace', lines: ['甲'] },
            { n: 5, op: 'after', lines: ['乙', '丙'] },
            { n: 2, op: 'before', lines: ['丁'] },
            { n: 7, op: 'delete', lines: [] },
        ]);
        expect(C.applyEditOps(['a', 'b', 'c'], [{ n: 2, op: 'replace', lines: ['B'] }, { n: 2, op: 'delete', lines: [] }]).paras).toEqual(['a', 'B', 'c']);
        expect(C.parseEditResponse('<修改>\n[E1] 删除\n</修改>\n<新事实>\n- 林晚没有被卖掉\n2. 主角持有 500 DP\n</新事实>').facts).toEqual(['林晚没有被卖掉', '主角持有 500 DP']);
        expect(C.parseEditResponse('<新事实>无</新事实>').facts).toEqual([]);
    });

    it('层与层之间按设置等待，第一层不等', async () => {
        const origNow = Date.now;
        let fake = 1e12;
        Date.now = () => fake;
        try {
            const slept = [];
            const waits = [];
            let engine;
            engine = C.createEngine({
                settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 1, layerDelayMin: 3, layerDelayMax: 3 },
                tableTemplate: TEMPLATE,
                sleep: async (t) => {
                    slept.push(t);
                    fake += t;
                },
                onEvent: (type, p) => type === 'layer-wait' && waits.push(p),
                callModel: async (messages, info) => normal(info.layer),
            });
            engine.prepare(NOVEL);
            await engine.run();
            const n = engine.layers.length;
            expect(waits.map((w) => w.index)).toEqual(Array.from({ length: n - 1 }, (_, k) => k + 1));
            expect(waits.every((w) => w.ms === 3000)).toBe(true);
            expect(slept.reduce((a, b) => a + b, 0)).toBe(3000 * (n - 1));
        } finally {
            Date.now = origNow;
        }
    });

    it('自定义标签：加进输出格式、放进楼层、最新一份带给下一层', async () => {
        const { engine, calls } = makeEngine((layer) => normal(layer) + (layer === 0 ? '\n<StatusBlock>DP: 100\n道具：柴刀</StatusBlock>' : ''), { customTags: 'StatusBlock：DP 数量和道具' });
        await engine.run();
        const p0 = calls[0].messages.map((m) => m.content).join('\n');
        expect(p0).toContain('<StatusBlock>DP 数量和道具</StatusBlock>');
        expect(p0).toContain('每层都要输出 <StatusBlock>');
        const mes = engine.renderFloors()[0].mes;
        expect(mes.indexOf('<StatusBlock>') > mes.indexOf('</正文>')).toBe(true);
        expect(mes).toContain('DP: 100');
        const p1 = calls[1].messages.map((m) => m.content).join('\n');
        expect(p1).toContain('## 目前最新的 <StatusBlock>（来自第 1 层');
        // 清空就什么都不加
        const plain = makeEngine((layer) => normal(layer) + '\n<StatusBlock>DP: 1</StatusBlock>');
        await plain.engine.run();
        expect(plain.calls[0].messages.map((m) => m.content).join('\n')).not.toContain('StatusBlock');
        expect(plain.engine.renderFloors()[0].mes).not.toContain('StatusBlock');
    });

    it('每层存下发出去的提示词，改了可以用它重做这层', async () => {
        const { engine, calls } = makeEngine(normal);
        await engine.run();
        const r1 = engine.results[1];
        expect(r1.prompt).toContain('## 本层正文（第 2 层）');
        expect(r1.request.map((m) => m.content).join()).toContain(r1.prompt);
        const edited = r1.prompt.replace('## 本层正文', '## 特别要求\n多写雨\n\n## 本层正文');
        const n = calls.length;
        const res = await engine.redoWithPrompt(1, edited);
        expect(res.status).toBe('done');
        expect(calls[n].messages[calls[n].messages.length - 1].content).toContain('## 特别要求\n多写雨');
        expect(engine.results[1].customPrompt).toBe(true);
        expect(engine.results[2]).toBe(null);
    });

    it('任何一层都能带修改要求重做，不用等审阅', async () => {
        const { engine, calls } = makeEngine(normal);
        await engine.run();
        const n = calls.length;
        const res = await engine.redoWithFeedback(0, '对话多补神态');
        expect(res.status).toBe('done');
        const p = calls[n].messages.map((m) => m.content).join('\n');
        expect(p).toContain('对话多补神态');
        expect(p).toContain('你上一次的输出');
        // 修改要求放在提示词最后，不会埋在原文和上一次输出中间
        expect(p.trim().endsWith('对话多补神态')).toBe(true);
        expect(engine.results[1]).toBe(null);
    });

    it('整本处理中点停止：写到一半的那层回到未开始，不会一直标着处理中', async () => {
        const { engine } = makeEngine((layer) => {
            if (layer === 1) {
                engine.stop();
                throw new Error('aborted');
            }
            return normal(layer);
        });
        await engine.run();
        expect(engine.running).toBe(false);
        expect(engine.results[0].status).toBe('done');
        expect(engine.results[1]).toBe(null);
    });

    it('单层重做时可以停止，停了原来的结果放回去', async () => {
        let hang = false;
        let runningDuring = null;
        const { engine } = makeEngine((layer) => {
            if (hang) {
                runningDuring = engine.running;
                engine.stop();
                throw new Error('aborted');
            }
            return normal(layer);
        });
        await engine.run();
        const before = engine.results.slice();
        hang = true;
        const res = await engine.redoWithFeedback(1, '改改');
        expect(runningDuring).toBe(true);
        expect(res).toBe(null);
        expect(engine.running).toBe(false);
        expect(engine.results).toEqual(before);
        expect(engine.results[1]).toBe(before[1]);
    });

    it('逐层跑完：补丁、称呼、表格、世界书都进楼层', async () => {
        const { engine } = makeEngine(normal, { wbUpdateMode: 'auto' });
        expect(engine.layers.length).toBe(3);
        await engine.run();
        const floors = engine.renderFloors();
        expect(floors.length).toBe(3);
        expect(floors[0].mes).toContain('<bt>\n#第1章：第1段\n</bt>');
        expect(floors[0].mes).toContain('“你来了。”裘月寒抬眸道。');
        // 第二层才学到的称呼，第一层也替换
        expect(floors[0].mes).toContain('{{user}}推门而入');
        expect(floors[1].mes).toContain('{{user}}笑了笑');
        expect(floors[0].mes).not.toContain('路长远');
        // 每层都有表格指令，最终表格与逐层模拟一致
        for (const f of floors) expect(f.mes).toContain('<tableEdit>');
        const tables = engine.exportTables();
        expect(tables.find((t) => t.name === '时空表格').data.slice(1)).toEqual([['第3天', '', '雨夜', '']]);
        expect(tables.find((t) => t.name === '事件历史').data.slice(1).map((r) => r[0])).toEqual(['事件1', '事件2', '事件3']);
        // 世界书：主角条目 + 剧情条目，主角人设可单独导出
        const wb = engine.exportWorldbook();
        expect(Object.values(wb.entries).map((e) => e.comment)).toContain('角色 - {{user}}');
        // 第 3 层回的内容比旧内容短一大截，当补充接在后面，旧信息不丢
        expect(engine.exportPersona().description).toBe('{{user}}第1层\n\n{{user}}第2层\n\n{{user}}第3层');
    });

    it('格式错误会重试', async () => {
        const { engine, calls } = makeEngine((layer, _p, n) => (n === 1 ? '<bt>坏' : normal(layer)));
        await engine.run();
        expect(calls.length).toBe(4);
        expect(engine.renderFloors().length).toBe(3);
    });

    it('剧情改写：从触发层开始整层改写，标出起点，直到回归原文', async () => {
        const { engine } = makeEngine((layer) => {
            if (layer === 0) return normal(0);
            if (layer === 1)
                return reply({
                    title: '同行',
                    rewritten: '“走吧。”\n路长远牵起她的手。',
                    judge: { 触发: true, 规则: 'NTR', 说明: '裘月寒没有离开', 回归原文: false },
                });
            return reply({ title: '分别', rewritten: '“再会。”\n路长远和她一起离开。', judge: { 触发: false, 说明: '接回原文', 回归原文: true } });
        });
        await engine.run();
        const floors = engine.renderFloors();
        expect(floors[1].mes).toContain('<bt>\n#第2章：【改写起点】同行\n</bt>');
        expect(floors[1].mes).toContain('{{user}}牵起她的手');
        expect(floors[2].mes).toContain('<bt>\n#第3章：【改写中】分别\n</bt>');
        expect(engine.finalState().divergence.active).toBe(false);
    });

    it('改写中的下一层提示词带上之前的改动记录', async () => {
        const { engine } = makeEngine((layer) =>
            layer === 0 ? reply({ title: 'a', rewritten: 'x', judge: { 触发: true, 规则: '送女', 说明: '没有送出去' } }) : normal(layer),
        );
        await engine.run();
        const req = engine.buildRequestFor(1);
        expect(req.prompt).toContain('当前处于剧情改写状态');
        expect(req.prompt).toContain('没有送出去');
    });

    it('事实账本：改写层记下的事实全部带上，接回原文后照样带，作废的去掉', async () => {
        const { engine } = makeEngine((layer) => {
            if (layer === 0) return reply({ title: 'a', rewritten: 'x', judge: { 触发: true, 规则: '送女', 说明: '没送', 事实: ['裘月寒没有被送走', '路长远拿到了玉佩'] } });
            if (layer === 1) return reply({ title: 'b', rewritten: 'y', judge: { 触发: false, 说明: '接回', 回归原文: true, 事实: ['裘月寒留在宗门'], 作废: ['路长远拿到了玉佩'] } });
            return normal(layer);
        });
        await engine.run();
        const st = engine.finalState();
        expect(st.divergence.active).toBe(false);
        expect(st.divergence.facts.map((f) => f.text)).toEqual(['裘月寒没有被送走', '裘月寒留在宗门']);
        // 第 3 层已经接回原文，提示词里仍然带着账本
        const req = engine.buildRequestFor(2);
        expect(req.prompt).toContain('和原文不同的既成事实');
        expect(req.prompt).toContain('裘月寒留在宗门');
        expect(req.prompt).not.toContain('路长远拿到了玉佩');
        expect(req.prompt).toContain('与既成事实冲突');
    });

    it('事实账本：超过 8 条也全部带上，不截断', async () => {
        const facts = Array.from({ length: 12 }, (_, k) => `事实${k + 1}`);
        const { engine } = makeEngine((layer) =>
            layer === 0 ? reply({ title: 'a', rewritten: 'x', judge: { 触发: true, 规则: '送女', 说明: '改', 事实: facts } }) : normal(layer),
        );
        await engine.run();
        const req = engine.buildRequestFor(1);
        for (const f of facts) expect(req.prompt).toContain(`- ${f}\n`);
    });

    it('事实账本：手动加的从指定层起生效，删掉的 AI 事实不再收', async () => {
        const cfg = { ledgerManual: [{ from: 2, text: '用户加的事实' }], ledgerRemoved: ['裘月寒没有被送走'] };
        const engine = C.createEngine({
            settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 1, aliasReplaceBy: 'text' },
            tableTemplate: TEMPLATE,
            get ledgerManual() {
                return cfg.ledgerManual;
            },
            get ledgerRemoved() {
                return cfg.ledgerRemoved;
            },
            callModel: async (messages, info) =>
                info.layer === 0 ? reply({ title: 'a', rewritten: 'x', judge: { 触发: true, 规则: '送女', 说明: '改', 事实: ['裘月寒没有被送走', '另一条'] } }) : normal(info.layer),
        });
        engine.prepare(NOVEL);
        await engine.run();
        expect(engine.buildRequestFor(1).prompt).not.toContain('用户加的事实');
        const p2 = engine.buildRequestFor(2).prompt;
        expect(p2).toContain('用户加的事实');
        expect(p2).toContain('另一条');
        expect(p2).not.toContain('裘月寒没有被送走');
        // 改了账本（换新数组），回放重算
        cfg.ledgerManual = [];
        expect(engine.buildRequestFor(2).prompt).not.toContain('用户加的事实');
    });

    it('factList 收数组或换行字符串', () => {
        expect(C.factList(['a', ' - b ', ''])).toEqual(['a', 'b']);
        expect(C.factList('x\ny')).toEqual(['x', 'y']);
        expect(C.factList(null)).toEqual([]);
    });

    it('审阅：停在这一层，不通过就带意见重做', async () => {
        const { engine, calls } = makeEngine((layer, prompt) => {
            if (prompt.includes('修改要求（最优先')) return reply({ title: '重做', summary: '按意见改了' });
            return normal(layer);
        });
        engine.pauseAfterCurrentLayer();
        await engine.run();
        expect(engine.reviewing).toBe(0);
        expect(engine.renderFloors().length).toBe(1);
        await engine.reject('标题要更具体');
        expect(calls[calls.length - 1].messages[0].content).toContain('标题要更具体');
        expect(engine.renderFloors()[0].title).toBe('重做');
        engine.accept();
        await engine.run();
        expect(engine.renderFloors().length).toBe(3);
    });

    it('事件满了自动要求大总结', async () => {
        const { engine } = makeEngine(
            (layer, prompt) => {
                const r = normal(layer);
                return prompt.includes('大总结任务') ? r + '\n<大总结>前两层的总结</大总结>' : r;
            },
            { tableRoles: { summaryThreshold: 2 } },
        );
        await engine.run();
        const t = engine.exportTables();
        expect(t.find((x) => x.name === '大总结').data.slice(1)).toEqual([['前两层的总结']]);
        expect(t.find((x) => x.name === '事件历史').data.slice(1).map((r) => r[0])).toEqual(['事件3']);
    });

    it('大总结的楼层范围：从上一次总结之后的那一楼到上一楼', async () => {
        const template = C.parseTableTemplate({
            tableStructure: [
                { tableName: '事件历史', enable: true, columns: ['事件'] },
                { tableName: '大总结', enable: true, columns: ['内容', '层级', '楼层范围', '涉及角色'] },
            ],
        });
        const engine = C.createEngine({
            settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 1, aliasReplaceBy: 'text', tableRoles: { summaryThreshold: 1 } },
            tableTemplate: template,
            callModel: async (messages, info) => {
                const r = reply({ title: `第${info.layer + 1}段`, tb: { 事件历史: [{ 操作: '插入', 数据: { 事件: `事件${info.layer + 1}` } }] } });
                return messages[messages.length - 1].content.includes('大总结任务') ? r + `\n<大总结>总结到第${info.layer}层前</大总结>` : r;
            },
        });
        engine.prepare(NOVEL);
        await engine.run();
        expect(engine.renderFloors().length).toBe(3);
        const rows = engine.exportTables().find((x) => x.name === '大总结').data.slice(1);
        expect(rows.map((r) => r.slice(1))).toEqual([['大', '0-0', ''], ['大', '1-1', '']]);
    });

    it('序列化后恢复，能接着跑', async () => {
        const { engine } = makeEngine(normal);
        engine.pauseAfterCurrentLayer();
        await engine.run();
        engine.accept();
        const saved = JSON.parse(JSON.stringify(engine.serialize()));
        const { engine: e2 } = makeEngine(normal);
        e2.restore(saved);
        await e2.run();
        expect(e2.renderFloors().length).toBe(3);
    });

    it('聊天文件和角色卡', async () => {
        const { engine } = makeEngine(normal);
        await engine.run();
        const chat = C.buildChatArray(engine.renderFloors(), { charName: '修仙界', userName: 'fary' });
        expect(chat[0].character_name).toBe('修仙界');
        expect(chat.slice(1).every((m) => m.is_user === false && m.swipes[0] === m.mes)).toBe(true);
        expect(chat.slice(1).some((m) => m.mes.includes('{{user}}'))).toBe(true);
        const named = C.buildChatArray(engine.renderFloors(), { charName: '修仙界', userName: 'fary', replaceUserMacro: true });
        expect(named.slice(1).some((m) => m.mes.includes('{{user}}'))).toBe(false);
        expect(named.slice(1).some((m) => m.mes.includes('fary') && m.swipes[0] === m.mes)).toBe(true);
        const card = C.buildCharacterCard({ name: '修仙界', worldName: '修仙界', worldbook: engine.exportWorldbook() });
        expect(card.data.extensions.world).toBe('修仙界');
        expect(card.data.character_book.entries.length).toBeGreaterThan(0);
    });
});

describe('标题格式', () => {
    const L = (index, chapters, translate = false) => ({ index, chapters, translate });
    it('拆章节标题：中文数字、话/章、日文、英文、韩文', () => {
        expect(C.parseChapterTitle('第一百二十三章 雨夜')).toEqual({ num: 123, unit: '章', title: '雨夜' });
        expect(C.parseChapterTitle('第12話　出会い')).toEqual({ num: 12, unit: '话', title: '出会い' });
        expect(C.parseChapterTitle('Chapter 7: The Rain')).toEqual({ num: 7, unit: '', title: 'The Rain' });
        expect(C.parseChapterTitle('제3화 만남')).toEqual({ num: 3, unit: '话', title: '만남' });
        expect(C.parseChapterTitle('普通的一句话')).toBe(null);
        expect(C.detectChapterUnit(['第1话 a', '第2话 b', '第3章 c'])).toBe('话');
    });
    it('AI 标题用层号，原文标题用原文的章号和标题', () => {
        expect(C.formatHeading(L(4, ['第9章 雨夜']), '古庙', {}, '章')).toBe('#第5章：古庙');
        expect(C.formatHeading(L(4, ['第9话 雨夜']), '古庙', { titleMode: 'original' }, '话')).toBe('#第9话：雨夜');
        expect(C.formatHeading(L(0, ['第9话 雨夜']), '', { titleMode: 'original', chapterUnit: '章' }, '话')).toBe('#第9章：雨夜');
        // 翻译时：章号取原文，标题用 AI 给的译名
        expect(C.formatHeading(L(0, ['第3話 出会い'], true), '第3话 相遇', { titleMode: 'original' }, '话')).toBe('#第3话：相遇');
        expect(C.formatHeading(L(0, ['序章'], false), '', { titleMode: 'original' }, '章')).toBe('#序章');
        expect(C.formatHeading(L(0, []), '', {}, '章')).toBe('#第1章');
    });
});

describe('翻译模式', () => {
    const fill = (w) => `${w}。`.repeat(200);
    const JP = ['第1話 雨の夜', '「来たか」と月寒は言った。', '路長遠は扉を押して入った。', fill('雨の音がする'), '第2話 旅立ち', '「行こう」', '長安道人は笑った。', fill('風の音がする')].join('\n');
    const tr = (layer, prompt) => {
        const terms = layer === 0 ? '路長遠 → 路长远\n月寒 → 月寒（女主）' : '長安道人 → 长安道人';
        // 译文长度要像样（太短会被当成没译完）
        const pad = '\n' + '雨一直下个不停。'.repeat(30);
        const body = layer === 0 ? '第1话 雨夜\n“来了啊。”月寒说道。\n路长远推门而入。' + pad + '\n〔插图1〕' : '第2话 启程\n“走吧。”\n长安道人笑了。' + pad;
        return [`<bt>${layer === 0 ? '雨夜' : '启程'}</bt>`, `<摘要>摘要${layer}</摘要>`, `<正文>\n${body}\n</正文>`, '<改写判定>{"触发":false}</改写判定>', '<称呼></称呼>', '<世界书>{}</世界书>', '<表格>{}</表格>', `<新术语>\n${terms}\n</新术语>`].join('\n');
    };

    it('认出外文，整层翻译成中文，术语表逐层积累并只带本层出现的', async () => {
        expect(C.detectForeign(JP)).toBe(true);
        expect(C.detectForeign('第一章 雨夜\n“你来了。”路长远推门而入。'.repeat(20))).toBe(false);
        const prompts = [];
        const engine = C.createEngine({
            settings: { aliasReplaceBy: 'text', layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 0, titleMode: 'original', tablesEnabled: false },
            seedGlossary: [{ source: '雨の夜', target: '雨夜' }],
            callModel: async (messages, info) => {
                const p = messages[messages.length - 1].content;
                prompts.push(p);
                return tr(info.layer, p);
            },
        });
        engine.prepare(JP + '\n〔插图1〕');
        expect(engine.stats.translate).toBe(true);
        expect(engine.layers.length).toBe(2);
        await engine.run();
        expect(prompts[0]).toContain('完整翻译');
        expect(prompts[0]).not.toContain('<补丁>');
        expect(prompts[0]).toContain('雨の夜 → 雨夜');
        // 第二层原文里有「長安道人」但没有「路長遠」：只带出现了的术语
        expect(prompts[1]).not.toContain('路長遠 → 路长远');
        expect(prompts[1]).not.toContain('雨の夜 → 雨夜');
        expect(engine.finalState().glossary.map((g) => g.source)).toEqual(['雨の夜', '路長遠', '月寒', '長安道人']);
        const floors = engine.renderFloors();
        expect(floors[0].mes).toContain('<bt>\n#第1话：雨夜\n</bt>');
        expect(floors[0].mes).toContain('{{user}}推门而入。');
        expect(floors[0].mes).not.toContain('新术语');
        expect(floors[1].mes).toContain('#第2话：启程');
        // 正文开头那行章节标题和楼层标题重复，去掉
        expect(floors[0].body.startsWith('第1话')).toBe(false);
        expect(floors[0].mes.split('#第1话：雨夜').length).toBe(2);
    });

    it('正文里夹的别的标签挪到正文后面，协议标签丢掉，上一层结尾不带它们', async () => {
        expect(C.splitBodyBlocks('第一段\n<Calculated_data>\n次数: 1\n</Calculated_data>\n<b>粗体</b>不动\n<表格>{}</表格>\n<tableEdit>\ninsertRow(0, {})\n</tableEdit>\n最后一段', '正文')).toEqual({
            body: '第一段\n\n<b>粗体</b>不动\n\n\n最后一段'.replace(/\n{3,}/g, '\n\n'),
            extras: ['<Calculated_data>\n次数: 1\n</Calculated_data>'],
            kept: [],
        });
        const pad = '雨一直下个不停。'.repeat(40);
        const engine = C.createEngine({
            settings: { aliasReplaceBy: 'text', layerChars: 500, reviewMode: 'off', retries: 0, prevTailChars: 50 },
            callModel: async (messages, info) =>
                `<bt>雨夜</bt>\n<摘要>x</摘要>\n<正文>\n${pad}\n<状态栏>\n心情：好\n</状态栏>\n结尾这一句。\n<Calculated_data>次数: ${info.layer + 1}</Calculated_data>\n</正文>\n<改写判定>{"触发": false}</改写判定>\n<世界书>{}</世界书>\n<表格>{"事件历史": [{"操作": "插入", "数据": {"事件": "e${info.layer}"}}]}</表格>`,
        });
        engine.prepare(('第1話 雨の夜\n' + '雨の音がする。'.repeat(120) + '\n').repeat(2));
        await engine.run();
        const f = engine.renderFloors()[0];
        expect(f.body).not.toContain('<');
        expect(f.body.endsWith('结尾这一句。')).toBe(true);
        const mes = f.mes;
        expect(mes.indexOf('<状态栏>') > mes.indexOf('</正文>')).toBe(true);
        expect(mes.indexOf('<Calculated_data>') > mes.indexOf('</正文>')).toBe(true);
        if (f.tableEdit) expect(mes.indexOf('<tableEdit>') > mes.indexOf('</Calculated_data>')).toBe(true);
        const p1 = engine.results[1].prompt || '';
        const tail = p1.slice(p1.indexOf('<上一层结尾>'), p1.indexOf('</上一层结尾>'));
        expect(tail).toContain('结尾这一句。');
        expect(tail).not.toContain('Calculated_data');
        expect(tail).not.toContain('状态栏');
    });

    it('正文里的章节标题行改成 <bt>#第X话：标题</bt>', () => {
        expect(C.formatBodyHeadings(['第2话　启程', '“走吧。”', '第三话 夜行', '第3话说的是……这句不是标题因为太长了太长了太长了太长了太长了太长了太长了太长了'], {}, '话')).toEqual([
            '<bt>\n#第2话：启程\n</bt>',
            '“走吧。”',
            '<bt>\n#第3话：夜行\n</bt>',
            '第3话说的是……这句不是标题因为太长了太长了太长了太长了太长了太长了太长了太长了',
        ]);
        expect(C.formatBodyHeadings(['第一章雨夜'], {}, '章')).toEqual(['<bt>\n#第1章：雨夜\n</bt>']);
        // 章号和章名分两行（章号前面还带着转码留下的符号）：合成一个标题
        expect(C.formatBodyHeadings(['上一话的后记。', ',./第64话', '64-用一根橡皮筋就能原谅的恋情', '（好了，该怎么办呢……）'], {}, '章')).toEqual(['上一话的后记。', '<bt>\n#第64话：用一根橡皮筋就能原谅的恋情\n</bt>', '（好了，该怎么办呢……）']);
        expect(C.formatBodyHeadings(['第76话', '76——春天吹起清爽的风', '正文'], {}, '话')).toEqual(['<bt>\n#第76话：春天吹起清爽的风\n</bt>', '正文']);
        expect(C.formatBodyHeadings(['第8话', '8', '正文'], {}, '话')).toEqual(['<bt>\n#第8话\n</bt>', '正文']);
        // 编号对不上的下一行不动
        expect(C.formatBodyHeadings(['第9话', '10-别的', '正文'], {}, '话')).toEqual(['<bt>\n#第9话\n</bt>', '10-别的', '正文']);
        // 「36-标题」只有分层时认成了章节标题才排成标题，正文里别的「3-4个人」不动
        expect(C.formatBodyHeadings(['36-贤妻的条件', '正文', '3-4个人'], {}, '章', { chapters: ['36-贤妻的条件'] })).toEqual(['<bt>\n#第36章：贤妻的条件\n</bt>', '正文', '3-4个人']);
        expect(C.formatBodyHeadings(['36-贤妻的条件', '正文'], {}, '章')).toEqual(['36-贤妻的条件', '正文']);
        expect(C.parseChapterTitle('76——春天吹起清爽的风')).toEqual({ num: 76, unit: '', title: '春天吹起清爽的风' });
        expect(C.formatBodyHeadings(['', '第1话 雨夜', '正文', '\uE000第2章 新\uE001'], { chapterUnit: '话' }, '章', { dropFirst: true })).toEqual(['', '正文', '<bt>\n#第2话：新\n</bt>']);
    });

    it('术语表里删掉的词，AI 再报也不收；改过的译名优先', async () => {
        const cfg = {
            settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 0, tablesEnabled: false },
            seedGlossary: [{ source: '月寒', target: '月寒寒' }],
            glossaryRemoved: ['長安道人'],
            callModel: async (messages, info) => tr(info.layer),
        };
        const engine = C.createEngine(cfg);
        engine.prepare(JP);
        await engine.run();
        expect(engine.finalState().glossary.map((g) => `${g.source}=${g.target}`)).toEqual(['月寒=月寒寒', '路長遠=路长远']);
        // 引擎每次取最新的：恢复删掉的词后重放就会收
        cfg.glossaryRemoved = [];
        expect(engine.finalState().glossary.map((g) => g.source)).toContain('長安道人');
    });

    it('原文不带段号；AI 写成「P段号: 原文 → 译文」对照时只留译文', () => {
        const prompt = C.buildLayerPrompt({ index: 0, paras: [{ id: 1, text: '雨の音' }], chars: 3, chapters: [], translate: true }, { tablesEnabled: false, worldbookEnabled: false }, { worldbook: {}, aliases: [], divergence: {} });
        expect(prompt).toContain('<原文>\n雨の音\n</原文>');
        expect(prompt).toContain('不要复述原文');
        const echoed = 'P29: 黙り込む俺に希望を見て取ったのか。\n→ 也许是从我的沉默中看到了希望。\n\nP30: 「お願い」\n→ "求你了。"\n\n〔插图1〕\n\nP31: 鈴を振るような声。 → 清澈的嗓音。';
        expect(C.stripEchoedSource(echoed)).toBe('也许是从我的沉默中看到了希望。\n"求你了。"\n〔插图1〕\n清澈的嗓音。');
        expect(C.stripEchoedSource('[P1]第一段\n[P2]第二段')).toBe('第一段\n第二段');
        const normal = '“来了啊。”月寒说道。\n路长远推门而入。';
        expect(C.stripEchoedSource(normal)).toBe(normal);
    });

    it('整层重写时漏掉的插图占位行按位置补回', () => {
        const src = [{ text: 'a' }, { text: '〔插图1〕' }, { text: 'b' }, { text: 'c' }, { text: '〔插图2〕' }];
        expect(C.ensureImageMarkers(src, ['A', 'B', 'C', '〔插图2〕'])).toEqual(['A', '〔插图1〕', 'B', 'C', '〔插图2〕']);
    });

    it('术语表合并：已有的原文不覆盖', () => {
        const g = C.mergeGlossary([{ source: 'A', target: '甲', note: '' }], C.parseGlossaryLines('A → 乙\nB -> 丙（地名）\n无'));
        expect(g).toEqual([{ source: 'A', target: '甲', note: '' }, { source: 'B', target: '丙', note: '地名' }]);
    });
});

describe('酒馆预设条目', () => {
    const PRESET = {
        squash_system_messages: true,
        temperature: 0.9,
        prompts: [
            { identifier: 'main', name: '主提示', role: 'system', content: '你是作家 {{char}}' },
            { identifier: 'nsfw', name: '尺度', role: 'system', content: '可以写成人内容' },
            { identifier: 'charDescription', marker: true },
            { identifier: 'chatHistory', marker: true },
            { identifier: 'jb', name: '破限', role: 'user', content: '继续' },
            { identifier: 'deep', name: '深度提醒', role: 'system', content: '记住规则', injection_position: 1, injection_depth: 0 },
            { identifier: 'quiet', name: '后台用', role: 'system', content: '只在后台', injection_trigger: ['quiet'] },
            { identifier: 'orphan', name: '没放进顺序', role: 'system', content: '孤儿' },
        ],
        prompt_order: [
            { character_id: 100000, order: [{ identifier: 'main', enabled: true }] },
            {
                character_id: 100001,
                order: [
                    { identifier: 'main', enabled: true },
                    { identifier: 'nsfw', enabled: false },
                    { identifier: 'charDescription', enabled: true },
                    { identifier: 'chatHistory', enabled: true },
                    { identifier: 'jb', enabled: true },
                    { identifier: 'deep', enabled: true },
                    { identifier: 'quiet', enabled: false },
                ],
            },
        ],
    };

    it('按酒馆的顺序和开关导入，聊天记录换成本层提示词，没放进列表的不导入', () => {
        const r = C.parseSTPreset(PRESET);
        expect(r.entries.map((e) => e.id)).toEqual(['main', 'nsfw', C.PRESET_SLOT_ID, 'jb', 'deep', 'quiet']);
        expect(r.entries.map((e) => e.enabled)).toEqual([true, false, true, true, true, false]);
        expect(r.extras).toBeUndefined();
        expect(r.skipped).toBe(1);
        expect(r.droppedMarkers).toBe(1);
        expect(r.squash).toBe(true);
        expect(r.params.temperature).toBe(0.9);
    });

    it('和 TXT转世界书 一样：没有 100001 取最后一份列表，开关照酒馆里的（不看触发方式），没有列表按 prompts 原顺序', () => {
        const prompts = [
            { identifier: 'a', name: 'A', content: 'a' },
            { identifier: 'b', name: 'B', content: 'b', injection_trigger: ['continue'] },
            { identifier: 'c', name: 'C', content: 'c' },
        ];
        const prompt_order = [
            { character_id: 7, order: [{ identifier: 'a', enabled: true }, { identifier: 'b', enabled: true }, { identifier: 'c', enabled: true }] },
            { character_id: 8, order: [{ identifier: 'c', enabled: true }, { identifier: 'b', enabled: true }] },
        ];
        const r = C.parseSTPreset({ prompts, prompt_order });
        expect(r.entries.map((e) => [e.id, e.enabled])).toEqual([['c', true], ['b', true], [C.PRESET_SLOT_ID, true]]);
        expect(r.skipped).toBe(1);
        const t = TXT.parseTavernPreset({ prompts, prompt_order });
        expect(t.chain.map((m) => m.content)).toEqual(['c', 'b', '{PROMPT}']);
        expect(C.parseSTPreset({ prompts }).entries.map((e) => e.id)).toEqual(['a', 'b', 'c', C.PRESET_SLOT_ID]);
    });

    it('拼消息：关掉的不发，相对按顺序，深度 0 放在本层提示词后面，宏交给酒馆展开，相邻 system 合并', () => {
        const r = C.parseSTPreset(PRESET);
        const msgs = C.assemblePresetMessages({ entries: r.entries, squash: r.squash }, 'P', (t) => t.replace('{{char}}', '小说'));
        expect(msgs).toEqual([
            { role: 'system', content: '你是作家 小说' },
            { role: 'user', content: 'P' },
            { role: 'system', content: '记住规则' },
            { role: 'user', content: '继续' },
        ]);
        // 换个顺序、打开尺度条目
        const entries = r.entries.slice();
        entries[1] = { ...entries[1], enabled: true };
        entries.push(entries.shift());
        const m2 = C.assemblePresetMessages({ entries, squash: false }, 'P');
        expect(m2.map((m) => m.content)).toEqual(['可以写成人内容', 'P', '记住规则', '继续', '你是作家 {{char}}']);
    });

    it('旧的消息链转成条目，引擎按条目发', async () => {
        const preset = C.presetFromMessageChain([{ role: 'system', content: '系统', enabled: true }, { role: 'user', content: '前缀\n{PROMPT}', enabled: true }]);
        expect(C.assemblePresetMessages(preset, 'P')).toEqual([
            { role: 'system', content: '系统' },
            { role: 'user', content: '前缀' },
            { role: 'user', content: 'P' },
        ]);
        let seen;
        const engine = C.createEngine({
            settings: { aliasReplaceBy: 'text', layerChars: 500, reviewMode: 'off', tablesEnabled: false },
            preset,
            callModel: async (messages) => {
                seen = messages;
                return reply({});
            },
        });
        engine.prepare('第一章 开始\n' + '正文。'.repeat(50));
        await engine.run();
        expect(seen[0]).toEqual({ role: 'system', content: '系统' });
        expect(seen[2].content).toContain('## 本层正文');
    });
});

describe('没填主角原名', () => {
    it('AI 在第一层认出主角，后面的层和渲染都用它', async () => {
        const prompts = [];
        const engine = C.createEngine({
            settings: { aliasReplaceBy: 'text', layerChars: 500, reviewMode: 'off', tablesEnabled: false, retries: 0 },
            callModel: async (messages, info) => {
                prompts.push(messages.map((m) => m.content).join('\n'));
                return reply({ title: '雨夜' }) + (info.layer === 0 ? '\n<主角>路长远</主角>' : '\n<主角>夏怜雪</主角>');
            },
        });
        engine.prepare('第一章 开始\n' + '路长远推门进来。'.repeat(80) + '\n第二章 继续\n' + '路长远看着夏怜雪。'.repeat(80));
        expect(engine.layers.length).toBe(2);
        await engine.run();
        expect(prompts[0]).toContain('还不知道主角是谁');
        expect(prompts[0]).toContain('<主角>');
        expect(prompts[1]).toContain('主角是「路长远」');
        expect(prompts[1]).not.toContain('还不知道主角是谁');
        expect(engine.finalState().protagonist).toBe('路长远');
        const floors = engine.renderFloors();
        expect(floors[1].mes).toContain('{{user}}看着夏怜雪');
        // 用户填了原名就以用户的为准
        expect(C.protagonistOf({ protagonistName: '甲' }, { protagonist: '乙' })).toBe('甲');
    });
});

describe('每层摘要和剧情条目', () => {
    it('摘要写法可以改，剧情条目的位置、深度、顺序按设置导出', async () => {
        let prompt;
        const engine = C.createEngine({
            settings: { aliasReplaceBy: 'text', layerChars: 500, reviewMode: 'off', tablesEnabled: false, summaryGuide: '按「时间｜地点｜人物｜事件」写，50 字内', plotPosition: '4', plotDepth: 2, plotOrder: 300 },
            callModel: async (messages) => {
                prompt = messages.map((m) => m.content).join('\n');
                return reply({ title: '雨夜', summary: '夜｜古庙｜路长远｜避雨' });
            },
        });
        engine.prepare('第一章 开始\n' + '正文。'.repeat(50));
        await engine.run();
        expect(prompt).toContain('<摘要>按「时间｜地点｜人物｜事件」写，50 字内</摘要>');
        const e = Object.values(engine.exportWorldbook().entries).find((x) => x.comment.startsWith('剧情'));
        expect([e.comment, e.position, e.depth, e.order]).toEqual(['剧情 - 第1层 雨夜', 4, 2, 300]);
    });

    it('剧情条目和分类条目的顺序可以自动递增', () => {
        const plotEntries = [1, 2, 3].map((n) => ({ title: `第${n}层`, keys: [], content: 'x' }));
        const orders = (auto) => Object.values(C.worldbookToST({}, { plotEntries, plot: { order: 50, autoIncrement: auto } }).entries).map((x) => x.order);
        expect(orders(true)).toEqual([50, 51, 52]);
        expect(orders(false)).toEqual([50, 50, 50]);
        const cats = [C.normalizeCategory({ name: '角色', defaultOrder: 100, autoIncrementOrder: true })];
        const wb = C.worldbookToST({ 角色: { 甲: { 内容: 'a' }, 乙: { 内容: 'b' } } }, { categories: cats });
        expect(Object.values(wb.entries).map((x) => x.order)).toEqual([100, 101]);
    });
});

describe('酒馆世界书当作输出要求', () => {
    it('单独关掉的条目（书名::uid）不发，整本都关掉就不出这本', () => {
        const entries = { 5: { uid: 5, comment: '甲', content: 'a', order: 1 }, 7: { uid: 7, comment: '乙', content: 'b', order: 2 } };
        expect(C.outputRuleItems(entries).map((x) => x.key)).toEqual(['5', '7']);
        expect(C.buildOutputRules([{ name: '书', entries }], { skip: new Set(['书::5']) })).toBe('### 《书》\n【乙】\nb');
        expect(C.buildOutputRules([{ name: '书', entries }], { skip: ['书::5', '书::7'] })).toBe('');
        expect(C.buildOutputRules([{ name: '别的', entries }], { skip: ['书::5'] })).toContain('【甲】');
    });

    it('关掉的和空的条目不要，按顺序值排，放进每层提示词', async () => {
        const rules = C.buildOutputRules([
            { name: '文风', entries: { 0: { comment: '第二条', content: '多写心理', order: 200 }, 1: { comment: '第一条', content: '第三人称', order: 100 }, 2: { comment: '关掉的', content: 'x', disable: true }, 3: { comment: '空', content: ' ' } } },
            { name: '空书', entries: {} },
        ]);
        expect(rules).toBe('### 《文风》\n【第一条】\n第三人称\n\n【第二条】\n多写心理');
        let seen;
        const engine = C.createEngine({
            settings: { aliasReplaceBy: 'text', layerChars: 500, reviewMode: 'off', tablesEnabled: false },
            outputRules: rules,
            callModel: async (messages) => {
                seen = messages;
                return reply({});
            },
        });
        engine.prepare('第一章 开始\n' + '正文。'.repeat(50));
        await engine.run();
        const text = seen.map((m) => m.content).join('\n');
        expect(text).toContain('## 输出要求（来自酒馆里开着的世界书，写正文时必须遵守；补丁的补充内容、<改写正文>、译文都算正文）\n### 《文风》');
        // 放在剧情改写规则前面（用户要求），结尾再提醒一次
        expect(text.indexOf('## 输出要求')).toBeLessThan(text.indexOf('## 剧情改写规则'));
        expect(text.indexOf('## 输出要求')).toBeLessThan(text.indexOf('## 本层正文'));
        expect(text).toContain('照「输出要求（来自酒馆里开着的世界书）」里的每一条写');
    });
});

describe('世界书分类', () => {
    it('旧格式和 TXT转世界书 的分类都能认，导出按分类的位置、深度、顺序', () => {
        const cats = C.normalizeCategories([
            { name: '角色', enabled: true, constant: false, guide: '旧的写法' },
            { name: '地点', enabled: true, isBuiltin: true, entryExample: '地点名', keywordsExample: ['地名'], contentGuide: '写地点', defaultPosition: 4, defaultDepth: 2, defaultOrder: 200, autoIncrementOrder: true },
            { name: '地点', enabled: false },
        ]);
        expect(cats.length).toBe(2);
        expect(cats[0].contentGuide).toBe('旧的写法');
        const st = C.worldbookToST({ 地点: { 古庙: { 关键词: ['古庙'], 内容: 'a' }, 山门: { 关键词: ['山门'], 内容: 'b' } } }, { categories: cats });
        const es = Object.values(st.entries);
        expect(es.map((e) => [e.position, e.depth, e.order])).toEqual([[4, 2, 200], [4, 2, 201]]);
        const prompt = C.buildLayerPrompt({ index: 0, paras: [{ id: 1, text: 'x' }], chars: 1, chapters: [] }, { worldbookCategories: cats, tablesEnabled: false }, { worldbook: {}, aliases: [], divergence: {} });
        expect(prompt).toContain('地点（条目名如「地点名」，关键词如 ["地名"]）：写地点');
    });
});

describe('预设', () => {
    it('读取酒馆预设，聊天记录位置放提示词', () => {
        const r = C.parseTavernPreset({
            prompts: [
                { identifier: 'main', role: 'system', content: '你是作家' },
                { identifier: 'chatHistory', marker: true },
            ],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'chatHistory', enabled: true }] }],
            temperature: 0.8,
        });
        expect(C.applyMessageChain('P', r.chain)).toEqual([
            { role: 'system', content: '你是作家' },
            { role: 'user', content: 'P' },
        ]);
        expect(r.params.temperature).toBe(0.8);
    });
});

describe('小说导入：数字开头的列表不当章节', () => {
    it('「2、xxx。」带句末标点是正文列表，不算空章、不删', () => {
        const raw = ['第1章 开始', '能力分为几类：', '1、火元素：可以放火。', '2、电元素：超自然犯罪者能够释放电流，但具体等级无法确定。', '3、群体瞬移：可带着物品瞬移。', '他合上了档案。'].join('\n');
        const r = C.cleanText(raw, [], false, C.DEFAULT_CHAPTER_REGEX);
        expect(r.emptyChapters).toEqual([]);
        expect(r.text).toContain('2、电元素');
        const re = C.safeRegex(C.DEFAULT_CHAPTER_REGEX);
        expect(C.isChapterTitle('2、电元素：超自然犯罪者能够释放电流，但具体等级无法确定。', re)).toBe(false);
        expect(C.isChapterTitle('12、重逢', re)).toBe(true);
    });
});

describe('从旧聊天搬柏宝绘插图', () => {
    const tagA = '<bbi_image>少女站在雨中</bbi_image>';
    const tagB = '<bbi_image>城门夜景</bbi_image>';
    const tagC = '<bbi_image>结尾的山</bbi_image>';
    const book = '<bbi_image>插图1</bbi_image>';
    const entry = (path, seq) => ({ generationId: path, path, prompt: '', seed: null, status: 'ready', createdAt: 1, slotSeq: seq });
    const oldMsg = (layer, mes, store) => ({ name: '书', is_user: false, mes, swipe_id: 0, swipes: [mes], extra: { novel_importer: { layer }, bbiImage: { 0: store } } });
    const newMsg = (layer, mes, extra = {}) => ({ name: '书', is_user: false, mes, swipe_id: 0, swipes: [mes], extra: { novel_importer: { layer }, ...extra } });

    const oldChat = [
        { user_name: 'u', character_name: '书' },
        oldMsg(0, `<bt>\n第一章\n</bt>\n<content>\n第一段。\n${tagA}\n第二段。\n${book}\n第三段。\n${tagB}\n</content>`, {
            [C.bbiHash(tagA)]: [entry('/user/images/a.png', 0)],
            [C.bbiHash(book)]: [entry('/user/images/book.png', 1)],
            [C.bbiHash(tagB)]: [entry('/user/images/b.png', 2)],
        }),
        oldMsg(1, `<content>\n甲。\n乙。\n丙。\n丁。\n${tagC}\n</content>`, { [C.bbiHash(tagC)]: [entry('/user/images/c.png', 0)] }),
    ];

    it('没改过的段落原样放回，书内插图不重复搬，slotSeq 按新顺序重排', () => {
        const fresh = [
            { user_name: 'u' },
            newMsg(0, `<bt>\n第一章\n</bt>\n<content>\n第一段。\n第二段。\n${book}\n第三段。\n</content>`, { bbiImage: { 0: { [C.bbiHash(book)]: [entry('/user/images/book2.png', 0)] } } }),
        ];
        const { chat, stats } = C.carryBbiImages(fresh, oldChat);
        const m = chat[1];
        expect(m.mes).toBe(`<bt>\n第一章\n</bt>\n<content>\n第一段。\n${tagA}\n第二段。\n${book}\n第三段。\n${tagB}\n</content>`);
        expect(m.swipes[0]).toBe(m.mes);
        const st = m.extra.bbiImage['0'];
        expect(st[C.bbiHash(tagA)]).toEqual([entry('/user/images/a.png', 0)]);
        expect(st[C.bbiHash(book)]).toEqual([entry('/user/images/book2.png', 1)]);
        expect(st[C.bbiHash(tagB)]).toEqual([entry('/user/images/b.png', 2)]);
        expect(stats).toEqual({ layers: 1, tags: 2, images: 2, exact: 2, approx: 0, manual: 0, dropped: 0, approxList: [], droppedList: [], charFloors: 0, charOps: 0, charBase: false, cardAvatars: 0, cardNotes: 0 });
        expect(m.extra.novel_importer.layer).toBe(0);
    });

    it('改过的段落按大概位置放；关掉就不搬', () => {
        const fresh = [{ user_name: 'u' }, newMsg(1, `<content>\n新甲。\n新乙。\n新丙。\n新丁。\n</content>`)];
        const r = C.carryBbiImages(fresh, oldChat);
        expect(r.chat[1].mes).toBe(`<content>\n新甲。\n新乙。\n新丙。\n新丁。\n${tagC}\n</content>`);
        expect([r.stats.approx, r.stats.exact]).toEqual([1, 0]);
        const a = r.stats.approxList[0];
        expect([a.layer, a.oldBefore, a.oldAfter, a.newBefore, a.percent]).toEqual([1, '丁。', '', '新丁。', 100]);
        const off = C.carryBbiImages(fresh, oldChat, { changed: false });
        expect(off.chat[1]).toBe(fresh[1]);
        expect(off.stats.dropped).toBe(1);
        expect(off.stats.droppedList[0].oldBefore).toBe('丁。');
    });

    it('按大概位置放错了可以手动选放在哪段后面，正文重处理行号变了也认得；没搬的也能手动放', () => {
        const fresh = [{ user_name: 'u' }, newMsg(1, `<content>\n新甲。\n新乙。\n新丙。\n新丁。\n</content>`)];
        const auto = C.carryBbiImages(fresh, oldChat);
        const a = auto.stats.approxList[0];
        expect(a.key).toBe('L1#0');
        expect(a.choices).toEqual(['新甲。', '新乙。', '新丙。', '新丁。']);
        expect([a.pos, a.manual]).toEqual([3, false]);
        const r = C.carryBbiImages(fresh, oldChat, { manual: { 'L1#0': '新乙。' } });
        expect(r.chat[1].mes).toBe(`<content>\n新甲。\n新乙。\n${tagC}\n新丙。\n新丁。\n</content>`);
        expect([r.stats.approx, r.stats.manual, r.stats.approxList[0].manual, r.stats.approxList[0].pos]).toEqual([1, 1, true, 1]);
        expect(r.chat[1].extra.bbiImage['0'][C.bbiHash(tagC)]).toEqual([entry('/user/images/c.png', 0)]);
        // 放到开头
        const top = C.carryBbiImages(fresh, oldChat, { manual: { 'L1#0': '' } });
        expect(top.chat[1].mes).toBe(`<content>\n${tagC}\n新甲。\n新乙。\n新丙。\n新丁。\n</content>`);
        // 前面多了一段，按原文还是放在「新乙。」后面
        const fresh2 = [{ user_name: 'u' }, newMsg(1, `<content>\n序。\n新甲。\n新乙。\n新丙。\n新丁。\n</content>`)];
        expect(C.carryBbiImages(fresh2, oldChat, { manual: { 'L1#0': '新乙。' } }).chat[1].mes).toBe(`<content>\n序。\n新甲。\n新乙。\n${tagC}\n新丙。\n新丁。\n</content>`);
        // 选的那段被删了：退回大概位置
        const gone = C.carryBbiImages(fresh, oldChat, { manual: { 'L1#0': '不存在。' } });
        expect([gone.stats.manual, gone.chat[1].mes]).toEqual([0, auto.chat[1].mes]);
        // 关掉「改过的也搬」时，手动选过的照样放
        const off = C.carryBbiImages(fresh, oldChat, { changed: false, manual: { 'L1#0': '新甲。' } });
        expect(off.chat[1].mes).toBe(`<content>\n新甲。\n${tagC}\n新乙。\n新丙。\n新丁。\n</content>`);
        expect(C.carryBbiImages(fresh, oldChat, { changed: false }).stats.droppedList[0].choices).toEqual(['新甲。', '新乙。', '新丙。', '新丁。']);
    });

    it('旧聊天没有层号时按楼层顺序对；能读酒馆导出的 jsonl', () => {
        const plainOld = oldChat.map((m, i) => (i ? { ...m, extra: { bbiImage: m.extra.bbiImage } } : m));
        const text = plainOld.map((x) => JSON.stringify(x)).join('\n') + '\n';
        const parsed = C.parseChatJsonl(text);
        expect(parsed.length).toBe(3);
        const fresh = [{ user_name: 'u' }, newMsg(0, `<content>\n第一段。\n</content>`)];
        const { chat } = C.carryBbiImages(fresh, parsed);
        expect(chat[1].mes).toContain(`第一段。\n${tagA}`);
    });
});

describe('正文章节标题格式和楼层标题分开', () => {
    it('楼层标题用第X层时，正文里还是第X话', () => {
        const s = { titleFormat: '#第{n}层：{title}', titleTag: 'bt' };
        expect(C.formatBodyHeadings(['第四话 初战', '正文'], s, '话')).toEqual(['<bt>\n#第4话：初战\n</bt>', '正文']);
        expect(C.formatHeading({ index: 1, chapters: [] }, '初战与壁穴', s, '话')).toBe('#第2层：初战与壁穴');
    });
    it('可以单独设正文标题格式；空着时跟楼层标题一样', () => {
        expect(C.formatBodyHeadings(['第四话 初战'], { bodyTitleFormat: '{n}. {title}', titleTag: 'bt' }, '话')).toEqual(['<bt>\n4. 初战\n</bt>']);
        expect(C.formatBodyHeadings(['第四话 初战'], { titleFormat: '##第{n}{unit} {title}', titleTag: 'bt' }, '话')).toEqual(['<bt>\n##第4话 初战\n</bt>']);
    });
});

describe('自定义标签', () => {
    it('每行一个标签，下一行接着写要求', () => {
        expect(C.parseCustomTags('StatusBlock：DP 数量和道具\n  道具写成列表\n<Mood>: 心情\n\n')).toEqual([
            { tag: 'StatusBlock', rule: 'DP 数量和道具\n道具写成列表' },
            { tag: 'Mood', rule: '心情' },
        ]);
        expect(C.parseCustomTags('')).toEqual([]);
    });
});

describe('层与层之间随机等待', () => {
    it('在最少和最多之间取，填反了也行，都是 0 不等', () => {
        expect(C.layerDelayMs({ layerDelayMin: 2, layerDelayMax: 5 }, () => 0)).toBe(2000);
        expect(C.layerDelayMs({ layerDelayMin: 2, layerDelayMax: 5 }, () => 1)).toBe(5000);
        expect(C.layerDelayMs({ layerDelayMin: 5, layerDelayMax: 2 }, () => 0.5)).toBe(3500);
        expect(C.layerDelayMs({ layerDelayMin: 0, layerDelayMax: 0 })).toBe(0);
        expect(C.layerDelayMs({})).toBe(0);
    });
});

describe('楼层里写摘要', () => {
    const floor = { heading: '第1话：借伞', body: '正文一段', extras: ['<旁白>x</旁白>'], summary: '林夏借伞给{{user}}。', tableEdit: '<tableEdit>\n<!--\n-->\n</tableEdit>' };
    it('关着时不写', () => {
        expect(C.buildFloorText(floor, {})).not.toContain('Plotline');
    });
    it('开着时按格式写在正文和其他标签后面、tableEdit 前面', () => {
        const mes = C.buildFloorText(floor, { floorSummaryEnabled: true });
        expect(mes).toContain('</正文>\n<旁白>x</旁白>\n<Plotline>\n<details><summary>摘要</summary>\n林夏借伞给{{user}}。\n</details>\n</Plotline>\n<tableEdit>');
    });
    it('自定义格式；本层没摘要时不写空壳', () => {
        expect(C.buildFloorText(floor, { floorSummaryEnabled: true, floorSummaryTemplate: '<sum>{{ 摘要 }}</sum>' })).toContain('<sum>林夏借伞给{{user}}。</sum>');
        expect(C.buildFloorText({ ...floor, summary: '' }, { floorSummaryEnabled: true })).not.toContain('Plotline');
    });
});

describe('楼层摘要替换 AI 自己写的同名标签', () => {
    it('extras 里已有 <Plotline> 时换成本层摘要，只留一份', () => {
        const floor = { heading: 'h', body: 'b', extras: ['<Calculated_data>\nx\n</Calculated_data>', '<Plotline>\n<details><summary>摘要</summary>\n...\n</details>\n</Plotline>'], summary: '真摘要' };
        const mes = C.buildFloorText(floor, { floorSummaryEnabled: true });
        expect(mes.match(/<Plotline>/g).length).toBe(1);
        expect(mes).toContain('</Calculated_data>\n<Plotline>\n<details><summary>摘要</summary>\n真摘要\n</details>\n</Plotline>');
        expect(mes).not.toContain('...');
        expect(C.buildFloorText(floor, {})).toContain('...');
    });
});

describe('楼层正文前后空行', () => {
    it('默认 <正文> 后、</正文> 前各空一行，关掉就不空', () => {
        const floor = { heading: 'h', body: '第一行\n第二行' };
        expect(C.buildFloorText(floor, {})).toContain('<正文>\n\n第一行\n第二行\n\n</正文>');
        expect(C.buildFloorText(floor, { bodyBlankLines: false })).toContain('<正文>\n第一行\n第二行\n</正文>');
    });
});

describe('数字-标题的章节和 null 前缀', () => {
    it('null  36-贤妻的条件 认成第 36 章标题，正文里的「3-5分钟后…。」不算', () => {
        const paras = C.splitParagraphs('◇◆◇◆◇\nnull  36-贤妻的条件\n「嗯……」\n3-5分钟后，他回来了。');
        expect(paras[1]).toBe('36-贤妻的条件');
        const layers = C.splitLayers(paras, { chapterRegex: C.DEFAULT_CHAPTER_REGEX });
        expect(layers[0].chapters).toEqual(['36-贤妻的条件']);
    });
});

describe('数字-标题解析', () => {
    it('原文标题模式下 36-贤妻的条件 → 第36章：贤妻的条件', () => {
        expect(C.formatHeading({ index: 0, chapters: ['36-贤妻的条件'] }, '', { titleMode: 'original', chapterUnit: '章' }, '章')).toBe('#第36章：贤妻的条件');
    });
});

describe('搬柏宝绘的本聊天角色', () => {
    const floor = (layer, mes, extra = {}) => ({ name: 'x', is_user: false, mes, swipe_id: 0, extra: { novel_importer: { layer }, ...extra } });
    it('手动基线搬到新聊天头，每层增量搬到同一层，没了的层并到前面最近的一层', () => {
        const base = { version: 3, entries: [{ name: '冬岛', fields: { hair: 'black hair' } }] };
        const oldChat = [
            { chat_metadata: { baibai_image_char_tags: base } },
            floor(0, 'a', { bbiCharChanges: { v: 1, swipe: 0, ops: [{ kind: 'new', name: '春町' }] } }),
            floor(1, 'b', { bbiCharChanges: { v: 1, swipe: 0, ops: [{ kind: 'set', name: '春町', field: 'hair', value: 'red hair' }] } }),
            floor(2, 'c', { bbiCharChanges: { v: 1, swipe: 1, ops: [{ kind: 'set', name: '别的 swipe' }] } }),
        ];
        const fresh = C.buildChatArray([{ layer: 0, mes: 'a' }, { layer: 2, mes: 'c' }]);
        const { chat, stats } = C.carryBbiImages(fresh, oldChat);
        expect(chat[0].chat_metadata.baibai_image_char_tags).toEqual(base);
        expect(chat[1].extra.bbiCharChanges.ops.map((o) => o.kind)).toEqual(['new', 'set']);
        expect(chat[2].extra.bbiCharChanges).toBeUndefined();
        expect([stats.charBase, stats.charFloors, stats.charOps]).toEqual([true, 1, 2]);
    });
});

describe('搬记忆表格 v2 资料卡的头像', () => {
    const KEY = 'memory_enhancement_v2_character_card';
    const PIC = 'data:image/jpeg;base64,AAAA';
    it('头像、原图路径、置顶、标签、备注搬到新聊天头；按楼层算出来的状态不搬', () => {
        const oldChat = [
            {
                chat_metadata: {
                    [KEY]: {
                        avatars: { 春町: PIC, 冬岛: PIC, 坏的: 'http://x/y.png' },
                        avatarFull: { 春町: '/user/images/柏宝绘_春町/a.png', 没头像的: '/user/images/x.png', 冬岛: 'http://外面的' },
                        notes: { 春町: '喜欢喝茶' },
                        tags: { 春町: ['同学', '同学'], 空的: [] },
                        pins: ['春町'],
                        status: { 春町: { 好感: 50 } },
                        history: { 春町: { 好感: [{ f: 1, v: 50 }] } },
                        appear: { 春町: { first: 1, last: 3, count: 3, recent: [1, 2, 3] } },
                        version: 1,
                    },
                },
            },
            { name: 'x', is_user: false, mes: 'a', swipe_id: 0, extra: { novel_importer: { layer: 0 } } },
        ];
        const fresh = C.buildChatArray([{ layer: 0, mes: '改过的正文' }]);
        const { chat, stats } = C.carryBbiImages(fresh, oldChat);
        const card = chat[0].chat_metadata[KEY];
        expect(card.avatars).toEqual({ 春町: PIC, 冬岛: PIC });
        expect(card.avatarFull).toEqual({ 春町: '/user/images/柏宝绘_春町/a.png' });
        expect(card.notes).toEqual({ 春町: '喜欢喝茶' });
        expect(card.tags).toEqual({ 春町: ['同学'] });
        expect(card.pins).toEqual(['春町']);
        expect(card.status).toBeUndefined();
        expect(card.history).toBeUndefined();
        expect(card.appear).toBeUndefined();
        expect([stats.cardAvatars, stats.cardNotes]).toEqual([2, 3]);
        // 旧聊天那份没被改
        expect(Object.keys(oldChat[0].chat_metadata[KEY].avatars).length).toBe(3);
    });

    it('旧聊天没有资料卡数据时新聊天头不多出这一项；新聊天已有的头像不被盖掉', () => {
        const floor = { name: 'x', is_user: false, mes: 'a', swipe_id: 0, extra: { novel_importer: { layer: 0 } } };
        const a = C.carryBbiImages(C.buildChatArray([{ layer: 0, mes: 'a' }]), [{ chat_metadata: {} }, floor]);
        expect(KEY in a.chat[0].chat_metadata).toBe(false);
        expect([a.stats.cardAvatars, a.stats.cardNotes]).toEqual([0, 0]);
        const fresh = C.buildChatArray([{ layer: 0, mes: 'a' }]);
        fresh[0].chat_metadata[KEY] = { avatars: { 春町: 'data:image/png;base64,NEW' } };
        const b = C.carryBbiImages(fresh, [{ chat_metadata: { [KEY]: { avatars: { 春町: PIC, 夏川: PIC } } } }, floor]);
        expect(b.chat[0].chat_metadata[KEY].avatars).toEqual({ 春町: 'data:image/png;base64,NEW', 夏川: PIC });
        expect(b.stats.cardAvatars).toBe(1);
    });
});

describe('按要求改的记录', () => {
    it('每次改了哪些段、从什么改成什么记在这层上；撤销后记录跟着回去', async () => {
        const fill = (w) => `${w}。`.repeat(200);
        const NOVEL = ['第一章 雨夜', '“你来了。”', '路长远推门而入。', fill('雨声'), '第二章 同行', '“走吧。”', '长安道人笑了笑。', fill('风声')].join('\n');
        let editReply = '<修改>\n[E1] 替换：改好的第一段。\n[E2] 后面插入：新加的一段。\n[E3] 删除\n[E99] 删除\n</修改>';
        const engine = C.createEngine({
            settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 1, tablesEnabled: false, aliasReplaceBy: 'text' },
            callModel: async (messages, info) => (info.purpose === 'edit' ? editReply : reply({ title: `第${info.layer + 1}段`, patches: info.layer === 0 ? 'P2 | 你来了。” | +裘月寒抬眸道。' : '' })),
        });
        engine.prepare(NOVEL);
        await engine.run();
        const before = engine.results[0].finalParas.slice();
        expect(engine.results[0].edits).toBeUndefined();
        await engine.editLayer(0, '第一段改一下');
        const r = engine.results[0];
        expect(r.edits.length).toBe(1);
        expect(r.edits[0].feedback).toBe('第一段改一下');
        expect(r.edits[0].changes).toEqual([
            { op: 'replace', n: 1, before: [before[0]], after: ['改好的第一段。'] },
            { op: 'after', n: 2, before: [], after: ['新加的一段。'], near: before[1] },
            { op: 'delete', n: 3, before: [before[2]], after: [] },
        ]);
        // 再改一次：接在后面
        editReply = '<修改>\n[E1] 替换：第二次改的第一段。\n</修改>';
        await engine.editLayer(0, '再改');
        expect(engine.results[0].edits.map((x) => x.feedback)).toEqual(['第一段改一下', '再改']);
        expect(engine.results[0].edits[1].changes[0].before).toEqual(['改好的第一段。']);
        // 存进度再读回来还在
        const e2 = C.createEngine({ settings: { layerChars: 500, tablesEnabled: false }, callModel: async () => '' });
        e2.restore(JSON.parse(JSON.stringify(engine.serialize())));
        expect(e2.results[0].edits.length).toBe(2);
        // 撤销一步，记录也回到上一步
        engine.undoLayer(0);
        expect(engine.results[0].edits.length).toBe(1);
        engine.undoLayer(0);
        expect(engine.results[0].edits).toBeUndefined();
    });

    it('describeEditOps：和原来一样的替换不算改动', () => {
        const ops = C.parseEditResponse('<修改>\n[E1] 替换：甲\n[E2] 替换：改了\n[E0] 后面插入：最前面\n</修改>').ops;
        expect(C.describeEditOps(['甲', '乙'], ops)).toEqual([
            { op: 'replace', n: 2, before: ['乙'], after: ['改了'] },
            { op: 'after', n: 0, before: [], after: ['最前面'], near: '' },
        ]);
    });
});

describe('1.7.3 检查出来的问题', () => {
    const fill = (w) => `${w}。`.repeat(200);
    const NOVEL = ['第一章 雨夜', '“你来了。”', '路长远推门而入。', fill('雨声'), '第二章 同行', '“走吧。”', '长安道人笑了笑。', fill('风声')].join('\n');
    const ok = (layer) => reply({ title: `第${layer + 1}段`, summary: `摘要${layer + 1}`, wb: { 角色: { 某人: { 关键词: ['某人'], 内容: `内容${layer + 1}` } } } });
    const make = (callModel, extra = {}) => {
        const engine = C.createEngine({ settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 2, tablesEnabled: false, aliasReplaceBy: 'text', ...extra }, callModel });
        engine.prepare(NOVEL);
        return engine;
    };

    it('回复被截断、要的段没写：不当成完整的收下，重来一次', async () => {
        let n = 0;
        const engine = make(async (_m, info) => {
            if (info.purpose) return ok(info.layer);
            n++;
            // 第一次：到了最大输出长度，<世界书> 没写出来
            if (n === 1) return { text: ok(0).replace(/<世界书>[\s\S]*$/, ''), truncated: 'length' };
            return ok(info.layer);
        });
        await engine.run();
        const r = engine.results[0];
        expect(r.status).toBe('done');
        expect(r.attempts).toBe(2);
        expect(r.calls[0].truncated).toBe('length');
        expect(r.calls[0].problem).toContain('截断');
        expect(Object.keys(engine.finalState().worldbook.角色 || {})).toContain('某人');
    });

    it('中转站从不发结束标记、模型又总是不写某一段：重试过后收下并提醒，不让这层失败', async () => {
        let n = 0;
        const engine = make(async (_m, info) => {
            if (info.layer === 0) n++;
            return { text: ok(info.layer).replace(/<世界书>[\s\S]*$/, ''), truncated: 'noend' };
        });
        await engine.run();
        expect(n).toBe(3);
        expect(engine.results[0].status).toBe('done');
        expect(engine.results[0].warnings.join('；')).toContain('<世界书>');
        // 接口明说到了最大输出长度的，试完还是缺就算失败
        const e2 = make(async (_m, info) => ({ text: ok(info.layer).replace(/<世界书>[\s\S]*$/, ''), truncated: 'length' }));
        await e2.run();
        expect(e2.results[0].status).toBe('failed');
        expect(e2.results[0].error).toContain('最大输出长度');
    });

    it('没说截断但要的段整块没有：收下，但要提醒', async () => {
        const engine = make(async (_m, info) => (info.layer === 0 ? ok(0).replace(/<世界书>[\s\S]*$/, '') : ok(info.layer)));
        await engine.run();
        expect(engine.results[0].status).toBe('done');
        expect(engine.results[0].warnings.join('；')).toContain('<世界书>');
        expect((engine.results[1].warnings || []).join('；')).not.toContain('<世界书>');
    });

    it('<改写判定> 没写完就断了：算格式错误', () => {
        const cut = reply({}).replace(/<改写判定>[\s\S]*$/, '<改写判定>{"触发": true, "规则": "某条');
        const p = C.parseLayerResponse(cut, { sourceChars: 20 });
        expect(p.ok).toBe(false);
        expect(p.errors.join('；')).toContain('截断');
    });

    it('点停止时请求被掐断：这层回到没开始，不记成失败', async () => {
        for (const [retries, stopAt] of [[0, 1], [2, 1], [2, 3]]) {
            let n = 0;
            const events = [];
            const engine = C.createEngine({
                settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries, tablesEnabled: false },
                callModel: async () => {
                    n++;
                    if (n === stopAt) {
                        engine.stop();
                        throw new Error('请求超时或已停止');
                    }
                    return '格式不对的回复';
                },
                onEvent: (t) => t === 'layer-failed' && events.push(t),
            });
            engine.prepare(NOVEL);
            await engine.run();
            expect(events).toEqual([]);
            expect(!!engine.results[0] && engine.results[0].status === 'failed').toBe(false);
        }
    });

    it('修 JSON 格式时点停止：这层不算完成，坏的那块不会被悄悄丢掉', async () => {
        let n = 0;
        const engine = make(async () => {
            n++;
            if (n === 1) return reply({}).replace('<世界书>{}</世界书>', '<世界书>{"角色": 张三 ::: 不是 JSON }</世界书>');
            engine.stop();
            throw new Error('请求超时或已停止');
        });
        await engine.run();
        expect(!!engine.results[0] && engine.results[0].status === 'done').toBe(false);
    });

    it('手动改的标题、摘要，「只重新输出 JSON」以后还在', async () => {
        const engine = make(async (_m, info) => ok(info.layer));
        await engine.run();
        engine.manualEditLayer(0, { title: '我改的标题', summary: '我写的摘要' });
        await engine.regenJson(0);
        expect(engine.results[0].parsed.title).toBe('我改的标题');
        expect(engine.results[0].parsed.summary).toBe('我写的摘要');
    });

    it('AI 认主角：名字里带「看、不、出、留」的字照样认，「看不出」这类回答不认', () => {
        const hero = (name) => C.parseLayerResponse(reply({}).replace('<称呼></称呼>', `<称呼></称呼>\n<主角>${name}</主角>`), { sourceChars: 20 }).protagonist;
        for (const name of ['楚留香', '岳不群', '出云', '林凡']) expect(hero(name)).toBe(name);
        for (const name of ['看不出', '看不出来', '无', '不确定', '未知', '留空']) expect(hero(name) || '').toBe('');
    });

    it('表格单元格里的反斜杠换成全角，不会把后面的引号转义掉', () => {
        expect(C.cleanCell('路径\\')).not.toContain('\\');
        expect(C.cleanCell('a\\b')).toBe('a＼b');
    });

    it('很长的小说追加正文不会因为段落太多报错', () => {
        const engine = C.createEngine({ settings: { layerChars: 200000, reviewMode: 'off', tablesEnabled: false, repeatParaLimit: 0 }, callModel: async () => reply({}) });
        const lines = [];
        for (let i = 0; i < 140000; i++) lines.push(`第${i}句话，凑一行不重复的字${i}。`);
        engine.prepare(lines.join('\n'));
        const before = engine.layers.length;
        expect(() => engine.appendText(`${lines.join('\n')}\n第一千章 新的\n新加的一段正文，写了点东西。`)).not.toThrow();
        expect(engine.layers.length >= before).toBe(true);
    });

    it('存进度时每层的完整消息不把提示词再存一遍，读回来是原样', async () => {
        const engine = make(async (_m, info) => ok(info.layer));
        await engine.run();
        const r = engine.results[0];
        expect(r.prompt.length > 200).toBe(true);
        const full = JSON.stringify(r.request);
        const saved = JSON.parse(JSON.stringify(engine.serialize()));
        // 存下来的那份里提示词只出现一次（在 prompt 里），内存里的结果没被动过
        expect(JSON.stringify(saved.results[0].request).length < full.length - r.prompt.length / 2).toBe(true);
        expect(JSON.stringify(engine.results[0].request)).toBe(full);
        const e2 = make(async (_m, info) => ok(info.layer));
        e2.restore(saved);
        expect(JSON.stringify(e2.results[0].request)).toBe(full);
        expect(e2.results[0].requestPacked).toBeUndefined();
    });

    it('只要一层的楼层时和全部拼出来的那一层一样', async () => {
        const engine = make(async (_m, info) => ok(info.layer), { titleMode: 'original' });
        await engine.run();
        const all = engine.renderFloors({ gaps: true });
        for (const f of all) expect(engine.renderFloors({ gaps: true, only: f.layer })).toEqual([f]);
        expect(engine.renderFloors({ gaps: true, only: 999 })).toEqual([]);
    });

    it('预设方案库不算进重放的签名：改了它不用重算', async () => {
        const engine = make(async (_m, info) => ok(info.layer));
        await engine.run();
        const a = engine.finalState();
        engine.settings.presetLibrary = [{ name: 'x', preset: { entries: [] } }];
        expect(engine.finalState()).toBe(a);
    });

    it('自定义称呼默认是空的（空着用 {{user}}），不带作者自己的名字', () => {
        expect(C.DEFAULT_SETTINGS.aliasTarget).toBe('');
        expect(C.aliasTargetOf({ ...C.DEFAULT_SETTINGS, aliasMode: 'custom' })).toBe('{{user}}');
    });
});

describe('多卷小说：认卷号、排序、合并', () => {
    it('认出各种写法的卷号，全角数字和中文数字也认', () => {
        expect(C.volumeInfo('八男？别闹了！ 01.epub').num).toBe(1);
        expect(C.volumeInfo('八男？别闹了！ ０９.epub').num).toBe(9);
        expect(C.volumeInfo('29.epub').num).toBe(29);
        expect(C.volumeInfo('某书 第十二卷.txt').num).toBe(12);
        expect(C.volumeInfo('某书 第一百零五卷.txt').num).toBe(105);
        expect(C.volumeInfo('Book Vol.3.epub').num).toBe(3);
        expect(C.volumeInfo('86 卷五.txt').num).toBe(5);
        expect(C.volumeInfo('书 05 (1).epub').num).toBe(5);
        expect(C.volumeInfo('05.5.epub').num).toBe(5.5);
        expect(C.volumeInfo('书 03（下）.epub').num).toBe(3);
        expect(C.volumeInfo('书 03（下）.epub').sub).toBe(3);
        expect(Number.isFinite(C.volumeInfo('无编号.txt').num)).toBe(false);
    });

    it('10 排在 9 后面；带书名的和光秃秃的卷号混在一起也按卷号排，认不出的放最后', () => {
        const names = ['30.epub', '八男？别闹了！ 10.epub', '无编号.txt', '29.epub', '八男？别闹了！ 02.epub', '八男？别闹了！ ０９.epub', '八男？别闹了！ 01.epub', '书 03（下）.epub', '书 03（上）.epub'];
        expect(C.sortVolumes(names)).toEqual(['八男？别闹了！ 01.epub', '八男？别闹了！ 02.epub', '书 03（上）.epub', '书 03（下）.epub', '八男？别闹了！ ０９.epub', '八男？别闹了！ 10.epub', '29.epub', '30.epub', '无编号.txt']);
        // 文件对象按 name 排，不改原数组
        const files = [{ name: 'a 2.txt' }, { name: 'a 1.txt' }];
        expect(C.sortVolumes(files).map((f) => f.name)).toEqual(['a 1.txt', 'a 2.txt']);
        expect(files[0].name).toBe('a 2.txt');
    });

    it('查出重复和缺的卷，书名取去掉卷号后最常见的', () => {
        const chk = C.checkVolumes(['a 01.epub', 'a 02.epub', 'a 05.epub', 'a 02 (1).epub']);
        expect(chk.duplicates).toEqual([2]);
        expect(chk.missing).toEqual([3, 4]);
        expect(chk.unknown).toBe(0);
        expect(C.volumeBookName(['29.epub', '八男？别闹了！ 01.epub', '八男？别闹了！ 02.epub'])).toBe('八男？别闹了！');
        expect(C.volumeBookName(['某书 第三卷.epub', '某书 第十二卷.epub'])).toBe('某书');
        expect(C.volumeBookName(['29.epub', '30.epub'])).toBe('小说 第29-30卷');
    });

    it('合并时插图编号顺延，正文里的〔插图N〕跟着改', () => {
        const r = C.mergeVolumeTexts([
            { text: '第一卷\n〔插图1〕', images: [{ id: 1, name: 'a' }] },
            { text: '第二卷\n〔插图1〕\n〔插图2〕', images: [{ id: 1 }, { id: 2 }] },
            { text: '第三卷', images: [] },
        ]);
        expect(r.text).toBe('第一卷\n〔插图1〕\n\n第二卷\n〔插图2〕\n〔插图3〕\n\n第三卷');
        expect(r.images.map((im) => im.id)).toEqual([1, 2, 3]);
    });
});

describe('1.8.6 检查出来的问题：记忆表格', () => {
    // 和用户的模板同样的几种表：角色名开头的、拥有人 + 物品名的、角色 + 任务的
    const T2 = C.parseTableTemplate({
        tableStructure: [
            { tableName: '时空表格', enable: true, columns: ['日期', '时间', '地点（当前描写）', '此地角色'] },
            { tableName: '角色特征表格', enable: true, columns: ['角色名', '身体特征', '性格', '职业'] },
            { tableName: '任务、命令或者约定表格', enable: true, columns: ['角色', '任务', '地点', '持续时间'] },
            { tableName: '事件历史', enable: true, columns: ['事件', '日期', '地点', '情绪'] },
            { tableName: '重要物品表格', enable: true, columns: ['拥有人', '物品描述', '物品名', '重要原因'] },
            { tableName: '大总结', enable: true, columns: ['内容'] },
        ],
    });
    const CHAR = 1;
    const TASK = 2;
    const ITEM = 4;
    const fresh = (rows = {}) => {
        const st = { tables: C.createTableState(T2) };
        for (const [i, list] of Object.entries(rows)) st.tables.rows[i] = list.map((r) => r.slice());
        return st;
    };
    /** 走一层：换算成指令再模拟执行，返回 { plan, st, rows } */
    const step = (st, ops, opts) => {
        const plan = C.planTableActions(st, ops, opts);
        const next = { tables: C.simulateTableActions(st, plan.actions) };
        return { plan, st: next, rows: next.tables.rows };
    };

    it('同一个人的几件物品各占一行，不会互相覆盖', () => {
        // 同一层插入两件
        let s = step(fresh(), {
            重要物品表格: [
                { 操作: '插入', 数据: { 拥有人: '林凡', 物品名: '青锋剑', 物品描述: '青色长剑', 重要原因: '师父所赠' } },
                { 操作: '插入', 数据: { 拥有人: '林凡', 物品名: '玉佩', 物品描述: '温润的玉佩', 重要原因: '母亲遗物' } },
            ],
        });
        expect(s.rows[ITEM].map((r) => r[2])).toEqual(['青锋剑', '玉佩']);
        // 后面的层写「更新」但物品名是新的：新增一行，原来的两件不动
        s = step(s.st, { 重要物品表格: [{ 操作: '更新', 主键: '林凡', 数据: { 物品名: '储物戒', 物品描述: '能装东西的戒指' } }] });
        expect(s.rows[ITEM]).toEqual([
            ['林凡', '青色长剑', '青锋剑', '师父所赠'],
            ['林凡', '温润的玉佩', '玉佩', '母亲遗物'],
            ['林凡', '能装东西的戒指', '储物戒', ''],
        ]);
        // 按物品名更新：只改那一件，不会改成四不像
        s = step(s.st, { 重要物品表格: [{ 操作: '更新', 主键: '林凡', 数据: { 物品名: '玉佩', 重要原因: '已经碎了' } }] });
        expect(s.plan.actions).toEqual([{ type: 'update', tableIndex: ITEM, rowIndex: 1, data: { 0: '林凡', 3: '已经碎了' } }]);
        expect(s.rows[ITEM][1]).toEqual(['林凡', '温润的玉佩', '玉佩', '已经碎了']);
        expect(s.rows[ITEM][0][3]).toBe('师父所赠');
        // 明说「插入」一件已经有的：当成更新，不重复
        s = step(s.st, { 重要物品表格: [{ 操作: '插入', 数据: { 拥有人: '林凡', 物品名: '青锋剑', 重要原因: '斩过妖兽' } }] });
        expect(s.rows[ITEM].length).toBe(3);
        expect(s.rows[ITEM][0]).toEqual(['林凡', '青色长剑', '青锋剑', '斩过妖兽']);
        expect(s.plan.log.join('；')).toContain('当成更新');
    });

    it('多行表：物品名一样才算同一件；没写物品名又有好几件时不乱改', () => {
        const base = () => fresh({ [ITEM]: [['林凡', '妙玉宫的白玉令牌', '妙玉宫令牌', '进城用'], ['林凡', '神剑', '断念', ''], ['苏幼绾', '黑布罩着的鸟笼', '黑布鸟笼', '']] });
        // 空格、大小写不一样不要紧
        let s = step(base(), { 重要物品表格: [{ 操作: '更新', 主键: '林凡', 数据: { 物品名: ' 妙玉宫 令牌', 重要原因: '被收走了' } }] });
        expect(s.rows[ITEM][0]).toEqual(['林凡', '妙玉宫的白玉令牌', '妙玉宫令牌', '被收走了']);
        expect(s.rows[ITEM].length).toBe(3);
        // 名字只是包含关系的不猜：「断念剑鞘」是另一件，不会把「断念」那行改掉
        s = step(base(), { 重要物品表格: [{ 操作: '更新', 主键: '林凡', 数据: { 物品名: '断念剑鞘', 重要原因: '配套的' } }] });
        expect(s.rows[ITEM].map((r) => r[2])).toEqual(['妙玉宫令牌', '断念', '黑布鸟笼', '断念剑鞘']);
        expect(s.rows[ITEM][1]).toEqual(['林凡', '神剑', '断念', '']);
        // 没写物品名，林凡有两件：跳过并说明，不改第一件
        s = step(base(), { 重要物品表格: [{ 操作: '更新', 主键: '林凡', 数据: { 重要原因: '不知道说的哪件' } }] });
        expect(s.plan.actions).toEqual([]);
        expect(s.plan.log.join('；')).toContain('有 2 行');
        // 只有一件的人不用写物品名
        s = step(base(), { 重要物品表格: [{ 操作: '更新', 主键: '苏幼绾', 数据: { 重要原因: '里面装着幼绾' } }] });
        expect(s.rows[ITEM][2][3]).toBe('里面装着幼绾');
        // 删除：写了物品名删那一件；没写又有好几件就不删
        s = step(base(), { 重要物品表格: [{ 操作: '删除', 主键: '林凡', 数据: { 物品名: '断念' } }] });
        expect(s.rows[ITEM].map((r) => r[2])).toEqual(['妙玉宫令牌', '黑布鸟笼']);
        s = step(base(), { 重要物品表格: [{ 操作: '删除', 主键: '林凡' }] });
        expect(s.rows[ITEM].length).toBe(3);
        expect(s.plan.log.join('；')).toContain('不知道删哪一行');
        // 主键写成了物品名：也找得到
        s = step(base(), { 重要物品表格: [{ 操作: '更新', 主键: '断念', 数据: { 重要原因: '斩了大魔' } }] });
        expect(s.rows[ITEM][1]).toEqual(['林凡', '神剑', '断念', '斩了大魔']);
        expect(s.rows[ITEM].length).toBe(3);
    });

    it('「多行表」设置：只写表名时自己找带「名」的列；清空就按普通表处理', () => {
        const cols = (roles) => T2.tables.map((tb) => C.multiRowIdCol(tb, { ...C.DEFAULT_TABLE_ROLES, ...roles }));
        expect(cols({})).toEqual([-1, -1, -1, -1, 2, -1]);
        expect(cols({ multiRow: ['重要物品表格'] })[ITEM]).toBe(2);
        expect(cols({ multiRow: ['重要物品表格: 物品描述'] })[ITEM]).toBe(1);
        expect(cols({ multiRow: ['重要物品表格：没有这一列'] })[ITEM]).toBe(2);
        expect(cols({ multiRow: ['任务、命令或者约定表格：任务', '重要物品表格：物品名'] })).toEqual([-1, -1, 1, -1, 2, -1]);
        expect(cols({ multiRow: [] })).toEqual([-1, -1, -1, -1, -1, -1]);
        // 任务表设成多行表后，同一个人换了任务内容就是新的一行
        const roles = { multiRow: ['任务、命令或者约定表格：任务'] };
        let s = step(fresh({ [TASK]: [['林凡', '替师姐找药', '药王谷', '一月']] }), { '任务、命令或者约定表格': [{ 操作: '更新', 主键: '林凡', 数据: { 任务: '三年后回宗门', 地点: '青云宗' } }] }, { roles });
        expect(s.rows[TASK].map((r) => r[1])).toEqual(['替师姐找药', '三年后回宗门']);
        // 提示词里把规则告诉 AI
        const p = C.buildLayerPrompt({ index: 0, chars: 4, paras: [{ id: 1, text: '林凡下山' }], chapters: [], translate: false }, { tablesEnabled: true, worldbookEnabled: false }, { tables: C.createTableState(T2), aliases: [], worldbook: {} });
        expect(p).toContain('同一个「拥有人」可以有多行，靠「物品名」区分');
        expect(p).toContain('留空的列会保持原来的内容');
    });

    it('第一列是名字的表：对已有的角色写「插入」当成更新，不插出重复的行', () => {
        let s = step(fresh({ [CHAR]: [['赵清雪', '', '清冷', '']] }), {
            角色特征表格: [
                { 操作: '插入', 数据: { 角色名: '赵清雪', 性格: '外冷内热', 职业: '剑修' } },
                { 操作: '插入', 主键: '赵清雪', 数据: { 身体特征: '白衣' } },
            ],
        });
        expect(s.rows[CHAR]).toEqual([['赵清雪', '白衣', '外冷内热', '剑修']]);
        expect(s.plan.actions.map((a) => a.type)).toEqual(['update']);
        // 同一张表只提一句
        expect(s.plan.log).toEqual(['「角色特征表格」已经有「赵清雪」，这次的「插入」当成更新']);
        // 同一层先删再插（换掉整行）：照旧是删旧的、插新的，不会把新内容并到要删的那行上
        for (const ops of [
            [{ 操作: '删除', 主键: '赵清雪' }, { 操作: '插入', 数据: { 角色名: '赵清雪', 性格: '重新写的' } }],
            [{ 操作: '插入', 数据: { 角色名: '赵清雪', 性格: '重新写的' } }, { 操作: '删除', 主键: '赵清雪' }],
        ]) {
            s = step(fresh({ [CHAR]: [['赵清雪', '白衣', '清冷', '剑修']] }), { 角色特征表格: ops });
            expect(s.rows[CHAR]).toEqual([['赵清雪', '', '重新写的', '']]);
        }
        // 同一层对还没有的角色写两条：并成一行，后一条留空的格子不冲掉前一条写的
        s = step(fresh(), {
            角色特征表格: [
                { 操作: '插入', 数据: { 角色名: '苏青绮', 性格: '温柔', 职业: '医师' } },
                { 操作: '更新或插入', 主键: '苏青绮', 数据: { 性格: '', 身体特征: '青衣' } },
            ],
        });
        expect(s.rows[CHAR]).toEqual([['苏青绮', '青衣', '温柔', '医师']]);
    });

    it('更新时留空的格子不冲掉已有内容（提示词让 AI「原文没写的列留空」）', () => {
        const st = fresh({ [CHAR]: [['赵清雪', '白衣/长发及腰', '清冷', '剑修']] });
        let s = step(st, { 角色特征表格: [{ 操作: '更新', 主键: '赵清雪', 数据: { 角色名: '赵清雪', 身体特征: '', 性格: '外冷内热', 职业: '' } }] });
        expect(s.plan.actions).toEqual([{ type: 'update', tableIndex: CHAR, rowIndex: 0, data: { 0: '赵清雪', 2: '外冷内热' } }]);
        expect(s.rows[CHAR]).toEqual([['赵清雪', '白衣/长发及腰', '外冷内热', '剑修']]);
        // 整条都是空的：什么都不做
        s = step(st, { 角色特征表格: [{ 操作: '更新', 主键: '赵清雪', 数据: { 角色名: '赵清雪', 身体特征: '', 性格: '', 职业: '' } }] });
        expect(s.plan.actions).toEqual([]);
        // 要清掉就写「无」
        s = step(st, { 角色特征表格: [{ 操作: '更新', 主键: '赵清雪', 数据: { 职业: '无' } }] });
        expect(s.rows[CHAR][0][3]).toBe('无');
        // 原来的状态没被动过
        expect(st.tables.rows[CHAR]).toEqual([['赵清雪', '白衣/长发及腰', '清冷', '剑修']]);
        // 只保留一行的表也一样：这层原文没提日期，之前记下的日期留着
        s = step(fresh({ 0: [['入秋第三天', '清晨', '妙玉宫山门', '林凡/夏怜雪']] }), { 时空表格: [{ 操作: '更新', 数据: { 日期: '', 时间: '正午', '地点（当前描写）': '山道', 此地角色: '林凡' } }] });
        expect(s.rows[0]).toEqual([['入秋第三天', '正午', '山道', '林凡']]);
    });

    it('名字格是「主名|外号」时，数据里只写主名或外号不会把外号弄丢', () => {
        const st = fresh({ [CHAR]: [['裘月寒|圣女|月寒', '', '冷淡', '']] });
        for (const name of ['裘月寒', '圣女']) {
            const s = step(st, { 角色特征表格: [{ 操作: '更新', 主键: name, 数据: { 角色名: name, 职业: '魔门圣女' } }] });
            expect(s.rows[CHAR]).toEqual([['裘月寒|圣女|月寒', '', '冷淡', '魔门圣女']]);
        }
        // 明确写了新的「主名|外号」才整格换
        const s = step(st, { 角色特征表格: [{ 操作: '更新', 主键: '裘月寒', 数据: { 角色名: '裘月寒|圣女|老妖怪的徒弟' } }] });
        expect(s.rows[CHAR][0][0]).toBe('裘月寒|圣女|老妖怪的徒弟');
    });

    it('任务表（第一列不是名字）：同一层内容对不上的两条算两行，重复插入一样的不会变两行', () => {
        let s = step(fresh(), {
            '任务、命令或者约定表格': [
                { 操作: '更新或插入', 主键: '林凡', 数据: { 角色: '林凡', 任务: '三年后回宗门', 地点: '青云宗', 持续时间: '三年' } },
                { 操作: '更新或插入', 主键: '林凡', 数据: { 角色: '林凡', 任务: '替师姐找药', 地点: '药王谷', 持续时间: '一月' } },
                { 操作: '更新或插入', 主键: '赵清雪', 数据: { 任务: '守山门' } },
                { 操作: '更新或插入', 主键: '赵清雪', 数据: { 持续时间: '七天' } },
            ],
        });
        expect(s.rows[TASK]).toEqual([
            ['林凡', '三年后回宗门', '青云宗', '三年'],
            ['林凡', '替师姐找药', '药王谷', '一月'],
            ['赵清雪', '守山门', '', '七天'],
        ]);
        // 只是后面的列前后写得不一样（同一件事改了口）：还是一行，后写的算数
        let c = step(fresh(), {
            '任务、命令或者约定表格': [
                { 操作: '更新或插入', 主键: '林凡', 数据: { 任务: '替师姐找药', 持续时间: '一月' } },
                { 操作: '更新或插入', 主键: '林凡', 数据: { 持续时间: '半月' } },
                { 操作: '更新或插入', 主键: '林凡', 数据: { 任务: '替师姐找药', 地点: '药王谷' } },
            ],
        });
        expect(c.rows[TASK]).toEqual([['林凡', '替师姐找药', '药王谷', '半月']]);
        // 后面的层又「插入」一条一模一样的：不重复；插入不一样的任务：新增一行（和以前一样）
        s = step(s.st, {
            '任务、命令或者约定表格': [
                { 操作: '插入', 数据: { 角色: '林凡', 任务: '替师姐找药', 地点: '药王谷' } },
                { 操作: '插入', 数据: { 角色: '赵清雪', 任务: '下山历练' } },
            ],
        });
        expect(s.rows[TASK].map((r) => `${r[0]}:${r[1]}`)).toEqual(['林凡:三年后回宗门', '林凡:替师姐找药', '赵清雪:守山门', '赵清雪:下山历练']);
        // 同一个人有两行时，更新写了哪条任务就改哪条（以前一律改第一行）；删除也一样
        s = step(s.st, { '任务、命令或者约定表格': [{ 操作: '更新', 主键: '林凡', 数据: { 任务: '替师姐找药', 持续时间: '还剩十天' } }] });
        expect(s.rows[TASK][0]).toEqual(['林凡', '三年后回宗门', '青云宗', '三年']);
        expect(s.rows[TASK][1]).toEqual(['林凡', '替师姐找药', '药王谷', '还剩十天']);
        s = step(s.st, { '任务、命令或者约定表格': [{ 操作: '删除', 主键: '林凡', 数据: { 任务: '替师姐找药' } }] });
        expect(s.rows[TASK].map((r) => `${r[0]}:${r[1]}`)).toEqual(['林凡:三年后回宗门', '赵清雪:守山门', '赵清雪:下山历练']);
        // 只有一行的人，更新照旧直接改那一行
        s = step(s.st, { '任务、命令或者约定表格': [{ 操作: '更新', 主键: '林凡', 数据: { 任务: '提前回宗门', 持续时间: '一年' } }] });
        expect(s.rows[TASK][0]).toEqual(['林凡', '提前回宗门', '青云宗', '一年']);
    });

    it('主角一层写成 {{user}}、一层写成原名，算同一行；带给 AI 的相关行也找得到', () => {
        const hero = { heroNames: ['林凡', '{{user}}', 'fary'] };
        let s = step(fresh(), { 角色特征表格: [{ 操作: '插入', 数据: { 角色名: '{{user}}', 性格: '散漫' } }], 重要物品表格: [{ 操作: '插入', 数据: { 拥有人: '{{user}}', 物品名: '断念' } }] }, hero);
        s = step(s.st, { 角色特征表格: [{ 操作: '更新', 主键: '林凡', 数据: { 角色名: '林凡', 职业: '郎中' } }], 重要物品表格: [{ 操作: '更新', 主键: '林凡', 数据: { 物品名: '断念', 重要原因: '斩了大魔' } }] }, hero);
        s = step(s.st, { 角色特征表格: [{ 操作: '插入', 主键: '<user>', 数据: { 身体特征: '少年' } }, { 操作: '更新', 主键: 'Fary', 数据: { 性格: '散漫毒舌' } }] }, hero);
        expect(s.rows[CHAR]).toEqual([['{{user}}', '少年', '散漫毒舌', '郎中']]);
        expect(s.rows[ITEM]).toEqual([['{{user}}', '', '断念', '斩了大魔']]);
        // 别的角色不受影响
        s = step(s.st, { 角色特征表格: [{ 操作: '更新', 主键: '赵清雪', 数据: { 性格: '清冷' } }] }, hero);
        expect(s.rows[CHAR].map((r) => r[0])).toEqual(['{{user}}', '赵清雪']);
        // 原文里只有原名，{{user}} 那一行也要带给 AI
        const p = C.buildLayerPrompt({ index: 0, chars: 6, paras: [{ id: 1, text: '林凡进城给人看病。' }], chapters: [], translate: false }, { tablesEnabled: true, worldbookEnabled: false, protagonistName: '林凡' }, { tables: s.st.tables, aliases: ['林凡'], worldbook: {} });
        expect(p).toContain('{{user}},少年,散漫毒舌,郎中');
        expect(p).not.toContain('赵清雪,,清冷');
    });

    it('整本跑下来：前面几层的表格状态不会被后面的层改到', async () => {
        const replies = [
            reply({ tb: { 角色特征表格: [{ 操作: '插入', 数据: { 角色名: '赵清雪', 性格: '清冷' } }], 重要物品表格: [{ 操作: '插入', 数据: { 拥有人: '赵清雪', 物品名: '霜华剑' } }] } }),
            reply({ tb: { 角色特征表格: [{ 操作: '插入', 数据: { 角色名: '赵清雪', 性格: '', 职业: '剑修' } }], 重要物品表格: [{ 操作: '更新', 主键: '赵清雪', 数据: { 物品名: '玉簪' } }] } }),
        ];
        const fill = (w) => `${w}。`.repeat(200);
        const engine = C.createEngine({ settings: { layerChars: 500, protagonistName: '林凡', reviewMode: 'off', retries: 0, worldbookEnabled: false }, tableTemplate: T2, callModel: async () => replies.shift() });
        engine.prepare(['第一章 一', fill('赵清雪练剑'), '第二章 二', fill('赵清雪下山')].join('\n'));
        await engine.run();
        const s1 = engine.replay(1);
        const s2 = engine.replay(2);
        expect(s1.tables.rows[CHAR]).toEqual([['赵清雪', '', '清冷', '']]);
        expect(s2.tables.rows[CHAR]).toEqual([['赵清雪', '', '清冷', '剑修']]);
        expect(s1.tables.rows[ITEM].map((r) => r[2])).toEqual(['霜华剑']);
        expect(s2.tables.rows[ITEM].map((r) => r[2])).toEqual(['霜华剑', '玉簪']);
        expect(engine.results[1].tableLog.join('；')).toContain('当成更新');
        // 没动的行两层共用同一份，不再每层整张拷贝
        expect(s2.tables.rows[ITEM][0]).toBe(s1.tables.rows[ITEM][0]);
        expect(engine.renderFloors({})[1].tableEdit).toContain('updateRow(1, 0, {"0":"赵清雪", "3":"剑修"})');
    });
});

describe('1.8.6 检查出来的问题：其他', () => {
    const fill = (w) => `${w}。`.repeat(200);
    const NOVEL = ['第一章 雨夜', '“你来了。”', '路长远推门而入。', fill('雨声'), '第二章 同行', '“走吧。”', '长安道人笑了笑。', fill('风声')].join('\n');

    it('世界书和表格都坏了，只重新输出表格后，「世界书格式坏了」的提醒还在', async () => {
        const bad = reply({}).replace(/<世界书>[\s\S]*?<\/世界书>/, '<世界书>{"角色": {"某人": {"内容": "没写完</世界书>').replace(/<表格>[\s\S]*?<\/表格>/, '<表格>{"角色特征表格": [{"操作": </表格>');
        const engine = C.createEngine({
            settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 0, aliasReplaceBy: 'text' },
            tableTemplate: TEMPLATE,
            callModel: async (_m, info) => {
                if (info.purpose === 'json') return '<表格>{"角色特征表格": [{"操作": "插入", "数据": {"角色名": "长安道人", "性格": "爱笑"}}]}</表格>';
                // 修格式的小请求也修不好
                if (info.purpose) return '修不了';
                return info.layer === 0 ? bad : reply({});
            },
        });
        engine.prepare(NOVEL);
        await engine.run();
        expect(engine.results[0].status).toBe('done');
        expect(engine.results[0].warnings.filter((w) => /格式坏了/.test(w)).length).toBe(2);
        await engine.regenJson(0, '', { part: ['表格'] });
        const w = engine.results[0].warnings;
        expect(w.some((x) => x.startsWith('<世界书> 格式坏了'))).toBe(true);
        expect(w.some((x) => x.startsWith('<表格> 格式坏了'))).toBe(false);
        expect(engine.replay(1).tables.rows[1]).toEqual([['长安道人', '', '爱笑', '']]);
        // 「只重出表格，往后改」不会因为这层世界书原来就坏着而停下来
        const out = await engine.regenJsonRange(0, '', { part: ['表格'] });
        expect(out.paused).toBe(null);
        expect(out.done).toEqual([0, 1]);
        expect(engine.results[0].warnings.some((x) => x.startsWith('<世界书> 格式坏了'))).toBe(true);
    });

    it('整段没写的（回复里没有 <世界书>、<表格>）只补上一段后，还缺的那段接着提醒', async () => {
        const engine = C.createEngine({
            settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 0, aliasReplaceBy: 'text' },
            tableTemplate: TEMPLATE,
            callModel: async (_m, info) => {
                if (info.purpose === 'json') return '<表格>{}</表格>';
                return info.layer === 0 ? reply({}).replace(/<世界书>[\s\S]*$/, '') : reply({});
            },
        });
        engine.prepare(NOVEL);
        await engine.run();
        expect(engine.results[0].warnings.join('；')).toContain('回复里没有 <世界书>、<表格>，');
        await engine.regenJson(0, '', { part: ['表格'] });
        const w = engine.results[0].warnings.join('；');
        expect(w).toContain('回复里没有 <世界书>，');
        expect(w).not.toContain('<表格>');
    });

    it('卷号：书名里的「Lv999」不是卷号；「第二季 03」按季再按卷排', () => {
        expect(C.volumeInfo('Lv999的村民 01.epub').num).toBe(1);
        expect(C.volumeInfo('Lv999的村民 10.epub').label).toBe('第 10 卷');
        expect(C.volumeBookName(['Lv999的村民 01.epub', 'Lv999的村民 02.epub'])).toBe('Lv999的村民');
        expect(C.checkVolumes(['Lv999的村民 01.epub', 'Lv999的村民 02.epub']).duplicates).toEqual([]);
        // v、vol 前面不是字母时照旧认
        expect(C.volumeInfo('转生史莱姆 v10.epub').num).toBe(10);
        expect(C.volumeInfo('Level 99 恶役千金 Vol.2.epub').num).toBe(2);
        expect(C.volumeBookName(['转生史莱姆 v1.epub', '转生史莱姆 v2.epub'])).toBe('转生史莱姆');
        // 季 / 部后面还有卷号
        const s2 = C.volumeInfo('某某物语 第二季 03.txt');
        expect([s2.major, s2.num, s2.label]).toEqual([2, 3, '第 2 季 第 3 卷']);
        const names = ['某某物语 第二季 01.txt', '某某物语 第一季 02.txt', '某某物语 第二季 02.txt', '某某物语 第一季 01.txt'];
        expect(C.sortVolumes(names)).toEqual(['某某物语 第一季 01.txt', '某某物语 第一季 02.txt', '某某物语 第二季 01.txt', '某某物语 第二季 02.txt']);
        expect(C.checkVolumes(names)).toEqual({ duplicates: [], missing: [], unknown: 0 });
        expect(C.checkVolumes(['a 第一部 第1卷.txt', 'a 第一部 第3卷.txt', 'a 第二部 第1卷.txt']).missing).toEqual([2]);
        // 后面没有别的数字：季 / 部本身就是卷号（和以前一样）
        expect(C.volumeInfo('某某物语 第二季.txt').num).toBe(2);
        expect(C.volumeInfo('某某物语 第二季.txt').major).toBe(0);
        expect(C.volumeInfo('某书 第一部 上.epub').num).toBe(1);
    });

    it('世界书合并只拷贝动到的条目：传进来的那本不变，没动的条目共用同一份', () => {
        const wb = { 角色: { 甲: { 关键词: ['甲'], 内容: '甲的旧内容' }, 乙: { 关键词: ['乙'], 内容: '乙的内容' } }, 地点: { 山: { 关键词: ['山'], 内容: '一座山' } } };
        const before = JSON.stringify(wb);
        const r = C.mergeWorldbook(wb, { 角色: { 甲: { 关键词: ['甲', '阿甲'], 内容: '甲后来当了掌门' }, 丙: { 内容: '刚上山的弟子' } } }, { providedNames: new Set(['角色/甲']), replaceOnly: true });
        expect(JSON.stringify(wb)).toBe(before);
        expect(r.worldbook.角色.甲).toEqual({ 关键词: ['甲', '阿甲'], 内容: '甲后来当了掌门' });
        expect(Object.keys(r.worldbook.角色)).toEqual(['甲', '乙', '丙']);
        expect(r.worldbook.角色.乙).toBe(wb.角色.乙);
        expect(r.worldbook.地点).toBe(wb.地点);
        expect(r.worldbook.角色.甲).not.toBe(wb.角色.甲);
        // 同一次里对同一条写两遍、改名，也都不动原来那本
        const r2 = C.mergeWorldbook(wb, { 角色: { 甲真名: { 关键词: ['甲'], 内容: '知道真名后的完整版' } } }, { providedNames: new Set(['角色/甲']), replaceOnly: true });
        expect(Object.keys(r2.worldbook.角色)).toEqual(['甲真名', '乙']);
        expect(JSON.stringify(wb)).toBe(before);
    });

    it('手动改世界书、后面的层接着改：前面几层的状态都不变', async () => {
        const engine = C.createEngine({
            settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 0, tablesEnabled: false, aliasReplaceBy: 'text', divergenceEnabled: true },
            callModel: async (_m, info) =>
                reply({
                    wb: { 角色: { 长安道人: { 关键词: ['长安道人'], 内容: `第 ${info.layer + 1} 层的完整内容` }, [`路人${info.layer}`]: { 关键词: [`路人${info.layer}`], 内容: '路过' } } },
                    rewritten: info.layer === 1 ? '路长远换了条路走。\n长安道人跟了上去。' : undefined,
                    judge: info.layer === 1 ? { 触发: true, 规则: '规则', 说明: '换了条路', 回归原文: false, 事实: ['路长远换了条路'] } : undefined,
                }),
        });
        engine.prepare(NOVEL);
        await engine.run();
        const snap = () => [0, 1, 2].map((k) => JSON.stringify(engine.replay(k)));
        const before = snap();
        const s1 = engine.replay(1);
        const s2 = engine.replay(2);
        // 第 2 层没动「路人0」：和第 1 层共用同一个条目；动了的「长安道人」各是各的
        expect(s2.worldbook.角色.路人0).toBe(s1.worldbook.角色.路人0);
        expect(s1.worldbook.角色.长安道人.内容).toBe('第 1 层的完整内容');
        expect(s2.worldbook.角色.长安道人.内容).toBe('第 2 层的完整内容');
        expect(s1.divergence.notes).toEqual([]);
        expect(s2.divergence.notes.length).toBe(1);
        // 手动改、删（记在最后一层上）
        engine.editEntry('角色', '路人0', { content: '手动改过' });
        engine.deleteEntry('角色', '路人1');
        const after = snap();
        expect(after[0]).toBe(before[0]);
        expect(after[1]).toBe(before[1]);
        expect(engine.replay(1).worldbook.角色.路人0.内容).toBe('路过');
        expect(engine.finalState().worldbook.角色.路人0.内容).toBe('手动改过');
        expect(Object.keys(engine.finalState().worldbook.角色)).toEqual(['长安道人', '路人0']);
    });

    it('查看表格：后面的层新认出的主角称呼，导出时前面写进表格的也跟着换', async () => {
        const replies = [
            reply({ tb: { 角色特征表格: [{ 操作: '插入', 数据: { 角色名: '裘月寒', 性格: '对路长远和长安道人都冷淡' } }] } }),
            reply({ alias: '长安道人', tb: {} }),
        ];
        const engine = C.createEngine({ settings: { layerChars: 500, protagonistName: '路长远', reviewMode: 'off', retries: 0, worldbookEnabled: false, aliasReplaceBy: 'text' }, tableTemplate: TEMPLATE, callModel: async () => replies.shift() });
        engine.prepare(NOVEL);
        await engine.run();
        const cell = () => engine.exportTables()[1].data[1][2];
        expect(cell()).toBe('对{{user}}和{{user}}都冷淡');
        // 连着导出几次结果一样；改了替换方式马上跟着变
        expect(cell()).toBe('对{{user}}和{{user}}都冷淡');
        engine.settings.wordReplaceMode = 'text';
        engine.settings.wordReplace = '冷淡 → 疏远';
        expect(cell()).toBe('对{{user}}和{{user}}都疏远');
        engine.settings.aliasReplaceBy = 'ai';
        expect(cell()).toBe('对路长远和长安道人都疏远');
    });
});
