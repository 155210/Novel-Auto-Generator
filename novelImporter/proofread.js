// ============================================================
// novelImporter/proofread.js - 译文校对（原文对照）：纯逻辑层
//
// 拿外文原文和已有的中文译文，按章对齐，多章拼成约 2 万字一层，
// 每层让 AI 对照原文找出译文里有问题的句子，给出改法；用户审过以后程序把采用的改法换回译文。
//
// 不碰 DOM、不碰网络。浏览器里挂到 window.NovelImporterProofread，测试里 eval 后取 globalThis.NovelImporterProofread。
//
// 设计要点：
// - 译文按「行」保存原样（缩进、空行都留着），导出时只换掉采用的那几处，其余一个字不动
// - 每条修改记的是译文第几行、第几个字开始、原来是什么，和分层无关：重新分层不会让已有的修改失效
// - 章节对齐按章号；章号对不上或没有章号的，按顺序和字数比例对（动态规划，允许某一边多出几章）
// - 分层只在章节之间切，一章不会被拆开
// ============================================================

(function (root) {
    'use strict';

    const CN_NUM = '0-9０-９一二三四五六七八九十百千万零两〇';

    // 日文网文常见的章节标题：第1話、１話、第一章、プロローグ、幕間、閑話、あとがき……
    const DEFAULT_SOURCE_CHAPTER_REGEX = `^(?:第[${CN_NUM}]+[章话話回节節幕][^\\n]{0,40}|[0-9０-９]{1,4}\\s*[話话章][^\\n]{0,40}|[0-9０-９]{1,4}[.．、 \u3000\\-－—][^\\n]{1,40}|(?:Chapter|CHAPTER|Ch\\.)\\s*[0-9]+[^\\n]{0,60}|(?:序章|終章|终章|プロローグ|エピローグ|幕間|閑話|閒話|間章|番外編?|外伝|あとがき|書き下ろし|Prologue|Epilogue|PROLOGUE|EPILOGUE)[^\\n]{0,40})$`;
    // 中文译文：第1话、第一章、序章、尾声、幕间、闲话、后记……
    const DEFAULT_TARGET_CHAPTER_REGEX = `^(?:第[${CN_NUM}]+[章话話回节節幕][^\\n]{0,40}|[0-9０-９]{1,4}\\s*[話话章][^\\n]{0,40}|[0-9０-９]{1,4}[.．、 \u3000\\-－—][^\\n]{1,40}|(?:Chapter|CHAPTER|Ch\\.)\\s*[0-9]+[^\\n]{0,60}|(?:序章|楔子|序幕|尾声|尾聲|终章|終章|幕间|幕間|闲话|閑話|间章|間章|番外篇?|外传|后记|後記|プロローグ|エピローグ|Prologue|Epilogue|PROLOGUE|EPILOGUE)[^\\n]{0,40})$`;

    const DEFAULTS = {
        layerChars: 20000, // 每层大约多少字（按译文算），只在章节之间切
        concurrency: 2, // 同时校对几层
        model: 'main', // main：主 API；side：剧情地图预扫描用的模型
        usePreset: 'fail', // off 不套酒馆预设；fail AI 不按格式回（多半是拒绝）时套预设再试；on 每次都套
        fluency: true, // 也改读不通的句子
        doubtMarks: true, // 译文里（）括起来的是译者拿不准的句子，重点核对，改好后去掉括号
        extra: '', // 用户额外的要求
        sourceRegex: '', // 空 = 默认
        targetRegex: '',
    };

    function safeRegex(src) {
        try {
            return new RegExp(src);
        } catch (e) {
            return null;
        }
    }

    // 「十二」「一百零三」「１２」→ 数字；转不了返回 NaN
    const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    const CN_UNIT = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
    function toInt(str) {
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

    const PROLOGUE = /^(?:序章|楔子|序幕|プロローグ|prologue)/i;
    const EPILOGUE = /^(?:尾声|尾聲|终章|終章|エピローグ|epilogue)/i;
    const AFTERWORD = /^(?:后记|後記|あとがき)/i;

    /** 章节标题的「身份」：{num} 有章号；{kind:'P'|'E'|'A'} 序章、尾声、后记；都不是返回 {} */
    function chapterKey(title) {
        const t = String(title || '').trim();
        let m = new RegExp(`^第\\s*([${CN_NUM}]+)\\s*[章话話回节節幕]`).exec(t);
        if (m) return { num: toInt(m[1]) };
        m = /^([0-9０-９]{1,4})\s*[話话章]/.exec(t) || /^([0-9０-９]{1,4})(?:[.．、 \u3000]|[\-－—]+)/.exec(t) || /^(?:Chapter|CHAPTER|Ch\.)\s*([0-9]+)/.exec(t);
        if (m) return { num: toInt(m[1]) };
        if (PROLOGUE.test(t)) return { kind: 'P' };
        if (EPILOGUE.test(t)) return { kind: 'E' };
        if (AFTERWORD.test(t)) return { kind: 'A' };
        return {};
    }

    function normalizeLines(text) {
        return String(text || '')
            .replace(/^\ufeff/, '')
            .replace(/\r\n?/g, '\n')
            .split('\n');
    }

    // 「1、xxx」「2. xxx」这种带句末标点的多半是正文里的列表，不当章节标题
    const NUMBERED_LINE = /^[0-9０-９]{1,5}[.．、 \u3000\-－—]/;
    const SENTENCE_TAIL = /[。！？!?；;…]["”’」』]?$/;
    function isTitle(line, regex) {
        const t = String(line || '').replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
        if (!regex || !t || t.length > 45) return false;
        if (NUMBERED_LINE.test(t) && SENTENCE_TAIL.test(t)) return false;
        return regex.test(t);
    }

    /** 数字数：不算空白 */
    function countChars(s) {
        return String(s || '').replace(/[\s\u3000]/g, '').length;
    }

    /**
     * 按章节标题切。lines 是原样的行数组。
     * 返回 [{title, start, end, chars, key}]，start 是标题那一行（第一章之前的内容 title 为空、start 0），end 不含。
     * 第一章之前只有空白时不算一章。
     */
    function splitChapters(lines, regexSrc) {
        const regex = safeRegex(regexSrc);
        const heads = [];
        lines.forEach((l, i) => {
            if (isTitle(l, regex)) heads.push(i);
        });
        const out = [];
        const make = (start, end, title) => {
            let chars = 0;
            for (let i = start; i < end; i++) chars += countChars(lines[i]);
            return { title, start, end, chars, key: title ? chapterKey(title) : { kind: 'pre' } };
        };
        const first = heads.length ? heads[0] : lines.length;
        const pre = make(0, first, '');
        if (pre.chars > 0) out.push(pre);
        heads.forEach((h, k) => out.push(make(h, k + 1 < heads.length ? heads[k + 1] : lines.length, lines[h].trim())));
        return out;
    }

    /** 两章像不像同一章：章号一样最像，章号不同很不像；没有章号的看是不是都是序章 / 尾声 */
    function matchScore(a, b, ratio) {
        let s = 0;
        const ka = a.key || {};
        const kb = b.key || {};
        if (Number.isFinite(ka.num) && Number.isFinite(kb.num)) s += ka.num === kb.num ? 4 : -4;
        else if (ka.kind && kb.kind) s += ka.kind === kb.kind ? 3 : -2;
        else if (Number.isFinite(ka.num) || Number.isFinite(kb.num)) s -= 1;
        // 字数比例：和全书的比例越接近越像
        if (a.chars && b.chars && ratio) {
            const d = Math.abs(Math.log(b.chars / a.chars / ratio));
            s += d < 0.4 ? 1 : d < 0.9 ? 0 : d < 1.6 ? -1 : -2;
        } else if (!a.chars !== !b.chars) s -= 1;
        return s;
    }

    function median(arr) {
        if (!arr.length) return 0;
        const s = arr.slice().sort((x, y) => x - y);
        const m = s.length >> 1;
        return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    }

    /**
     * 原文章节和译文章节对齐。
     * @returns {{pairs:[{s,t,ratio,odd}], onlySource:number[], onlyTarget:number[], ratio:number}}
     *   pairs 按顺序；s/t 是两边章节下标；odd 表示字数比例和全书差太多（可能漏译、对错章）
     */
    function alignChapters(src, tgt) {
        const totalS = src.reduce((n, c) => n + c.chars, 0);
        const totalT = tgt.reduce((n, c) => n + c.chars, 0);
        const ratio = totalS && totalT ? totalT / totalS : 1;
        const n = src.length;
        const m = tgt.length;
        const GAP = -1.5;
        // 动态规划：score[i][j] = 前 i 章原文和前 j 章译文的最好得分
        const W = m + 1;
        const score = new Float64Array((n + 1) * W);
        const move = new Uint8Array((n + 1) * W); // 1 对上 2 原文多 3 译文多
        for (let i = 1; i <= n; i++) {
            score[i * W] = i * GAP;
            move[i * W] = 2;
        }
        for (let j = 1; j <= m; j++) {
            score[j] = j * GAP;
            move[j] = 3;
        }
        for (let i = 1; i <= n; i++) {
            for (let j = 1; j <= m; j++) {
                const d = score[(i - 1) * W + j - 1] + matchScore(src[i - 1], tgt[j - 1], ratio);
                const u = score[(i - 1) * W + j] + GAP;
                const l = score[i * W + j - 1] + GAP;
                let best = d;
                let mv = 1;
                if (u > best) {
                    best = u;
                    mv = 2;
                }
                if (l > best) {
                    best = l;
                    mv = 3;
                }
                score[i * W + j] = best;
                move[i * W + j] = mv;
            }
        }
        const pairs = [];
        const onlySource = [];
        const onlyTarget = [];
        let i = n;
        let j = m;
        while (i > 0 || j > 0) {
            const mv = move[i * W + j];
            if (mv === 1) {
                pairs.push({ s: i - 1, t: j - 1 });
                i--;
                j--;
            } else if (mv === 2) {
                onlySource.push(i - 1);
                i--;
            } else {
                onlyTarget.push(j - 1);
                j--;
            }
        }
        pairs.reverse();
        onlySource.reverse();
        onlyTarget.reverse();
        const ratios = pairs.filter((p) => src[p.s].chars && tgt[p.t].chars).map((p) => tgt[p.t].chars / src[p.s].chars);
        const med = median(ratios) || ratio;
        for (const p of pairs) {
            const a = src[p.s].chars;
            const b = tgt[p.t].chars;
            p.ratio = a ? b / a : 0;
            // 比全书的比例少一半以上或多一倍以上：多半漏译了一大段，或者两章对错了
            p.odd = !a || !b || p.ratio < med * 0.55 || p.ratio > med * 1.8;
        }
        return { pairs, onlySource, onlyTarget, ratio: med };
    }

    /**
     * 对好的章拼成层：按译文字数，到「大约 target」就切，只在章与章之间切。
     * 一章超过 target 的单独一层（不拆）。
     * @returns [{index, from, to, chars, srcChars}]  from/to 是 pairs 的下标（含 to）
     */
    function buildLayers(pairs, src, tgt, target) {
        target = Math.max(2000, Number(target) || DEFAULTS.layerChars);
        const layers = [];
        let cur = null;
        const push = () => {
            if (cur) layers.push(cur);
            cur = null;
        };
        pairs.forEach((p, k) => {
            const c = tgt[p.t].chars;
            const sc = src[p.s].chars;
            // 加上这一章会超出太多（超过 1.2 倍），先把前面的切成一层
            if (cur && cur.chars + c > target * 1.2) push();
            if (!cur) cur = { index: 0, from: k, to: k, chars: 0, srcChars: 0 };
            cur.to = k;
            cur.chars += c;
            cur.srcChars += sc;
            if (cur.chars >= target) push();
        });
        push();
        // 最后一层太短，并进上一层（并完别超过 1.5 倍）
        if (layers.length > 1) {
            const last = layers[layers.length - 1];
            const prev = layers[layers.length - 2];
            if (last.chars < target * 0.3 && prev.chars + last.chars <= target * 1.5) {
                prev.to = last.to;
                prev.chars += last.chars;
                prev.srcChars += last.srcChars;
                layers.pop();
            }
        }
        layers.forEach((l, i) => (l.index = i));
        return layers;
    }

    /** 层的身份：两边各从哪一行到哪一行。重新分层时一样的层保留结果 */
    function layerKey(layer, pairs, src, tgt) {
        const a = pairs[layer.from];
        const b = pairs[layer.to];
        return `${src[a.s].start}-${src[b.s].end}|${tgt[a.t].start}-${tgt[b.t].end}`;
    }

    /**
     * 一层里要发给 AI 的内容：原文（不带编号）和译文（每个非空行一个 T 编号）。
     * @returns {{source:string, paras:[{n,line,text}], chapters:string[]}}
     */
    function layerContent(layer, pairs, src, tgt, sLines, tLines) {
        const source = [];
        const paras = [];
        const chapters = [];
        for (let k = layer.from; k <= layer.to; k++) {
            const p = pairs[k];
            const sc = src[p.s];
            const tc = tgt[p.t];
            for (let i = sc.start; i < sc.end; i++) {
                const t = sLines[i].trim();
                if (t) source.push(t);
            }
            for (let i = tc.start; i < tc.end; i++) {
                const t = tLines[i].trim();
                if (t) paras.push({ n: paras.length + 1, line: i, text: t });
            }
            chapters.push(tc.title || sc.title || '（开头）');
        }
        return { source: source.join('\n'), paras, chapters };
    }

    // 译者用来标「拿不准」的括号：全角（）和半角 ()，里面至少两个字
    const DOUBT_RE = /[（(][^（）()\n]{2,}?[）)]/g;

    /** 本层译文里带括号的地方：[{n, text}] */
    function findDoubts(paras) {
        const out = [];
        for (const p of paras) {
            const hits = p.text.match(DOUBT_RE);
            if (hits) for (const h of hits) out.push({ n: p.n, text: h });
        }
        return out;
    }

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

    /** 「原文 → 译名（说明）」一行一条，和小说翻译、小说导入改写同一格式 */
    function parseGlossaryLines(text) {
        const out = [];
        for (const line of String(text || '').split('\n')) {
            const t = line.trim();
            if (!t || t === '无') continue;
            const m = t.match(/^[-*·]?\s*(.+?)\s*(?:→|->|=>)\s*(.+?)\s*(?:（(.*)）|\((.*)\))?\s*$/);
            if (m) out.push({ source: m[1].trim(), target: m[2].trim(), note: (m[3] || m[4] || '').trim() });
        }
        return normalizeGlossary(out);
    }

    function glossaryToLines(list) {
        return normalizeGlossary(list)
            .map((t) => `${t.source} → ${t.target}${t.note ? `（${t.note}）` : ''}`)
            .join('\n');
    }

    /** 已有的原文不覆盖：用户和前面的层定好的译名优先 */
    function mergeGlossary(list, items) {
        const base = normalizeGlossary(list);
        const known = new Set(base.map((it) => it.source));
        const added = normalizeGlossary(items).filter((it) => !known.has(it.source));
        return { list: added.length ? base.concat(added) : base, added };
    }

    const TYPES = ['误译', '漏译', '多译', '术语', '不通顺', '存疑句'];

    /**
     * 拼一层的提示词。
     * opts: {glossary, fluency, doubtMarks, extra, note（这层的重做意见）, prevItems（上次的结果，重做时带上）}
     */
    function buildPrompt(content, opts = {}) {
        const { source, paras, chapters } = content;
        const gl = normalizeGlossary(opts.glossary).filter((t) => source.includes(t.source) || paras.some((p) => p.text.includes(t.target)));
        const doubts = opts.doubtMarks !== false ? findDoubts(paras) : [];
        const parts = [];
        parts.push(`你是专业的日译中校对。下面是同一段小说的日文原文和中文译文（${chapters.length} 章：${chapters.join('、')}）。译文是机器翻译后人工润色的，可能有误译、漏译、读不通的地方。请逐句对照原文检查译文，只把有问题的句子挑出来给出改法。`);
        parts.push(`## 要找的问题
- 误译：意思和原文不符（主语或人称弄错、谁对谁做了什么弄反、否定和肯定弄反、语气、时态、因果关系错了等）
- 漏译：原文有、译文里漏掉的句子或关键信息
- 多译：译文里有、原文没有的内容（译者明显是有意加的说明除外）
- 术语：人名、地名、招式、称呼等和术语表或前后文译法不一致${opts.fluency !== false ? '\n- 不通顺：中文读不懂、意思含糊、明显翻译腔、语序别扭。按原文意思改成通顺自然的中文。只改确实别扭的，不要为了换个说法而改' : ''}${opts.doubtMarks !== false ? '\n- 存疑句：译者把拿不准的句子用（）括了起来。每一处都要对照原文核对：译得对就只去掉括号，译得不对就改对并去掉括号。括号里如果是正常的注释（读音、译注、动作描写等），不用管' : ''}`);
        parts.push(`## 不要改
- 意思正确、只是用词和风格不同的句子
- 译者有意的口语化、网络用语、语气词（只要意思对）
- 段落划分、章节标题的格式
- 日文原文本身`);
        parts.push(`## 输出格式
只输出下面两个标签，不要输出别的内容，不要输出整段译文。

<校对>
@@ T段号 | 问题类型
原文：对应的日文原句
现译：从译文 T段号 那一段原样复制的、需要改的那一句（一字不差，包括标点和括号；尽量短，但要能在那一段里唯一找到）
改为：改好以后的这一句（会整句替换「现译」）
说明：一句话说明问题出在哪
</校对>
<新术语>
日文原文 → 译文里用的译名（说明）
</新术语>

- 问题类型只能是：${TYPES.join('、')}
- 每条只改一句，同一句有几个问题合成一条
- 漏译：「现译」写漏掉内容前面紧挨着的那一句，「改为」写这一句再加上补译的内容
- 「现译」必须原样出现在 T段号 那一段里，否则程序没法替换
- 没有问题就输出 <校对>无</校对>
- <新术语> 只写术语表里还没有的人名、地名、招式、组织等专有名词，用译文里现在的译法；没有就写「无」`);
        if (gl.length) parts.push(`## 术语表（日文 → 译名）\n${gl.map((t) => `${t.source} → ${t.target}${t.note ? `（${t.note}）` : ''}`).join('\n')}`);
        if (opts.extra && String(opts.extra).trim()) parts.push(`## 用户的额外要求\n${String(opts.extra).trim()}`);
        if (doubts.length) parts.push(`## 本层译文里带括号的地方（共 ${doubts.length} 处，逐一核对原文）\n${doubts.map((d) => `T${d.n}：${d.text}`).join('\n')}`);
        parts.push(`## 日文原文\n${source}`);
        parts.push(`## 中文译文（每段开头是段号）\n${paras.map((p) => `T${p.n} ${p.text}`).join('\n')}`);
        if (opts.note && String(opts.note).trim()) {
            const prev = (opts.prevItems || []).filter((it) => it.find);
            if (prev.length) parts.push(`## 上次给的修改\n${prev.map((it) => `T${it.n}：${it.find} → ${it.replace}`).join('\n')}`);
            parts.push(`## 用户对这层的意见（重做时照这个来）\n${String(opts.note).trim()}`);
        }
        parts.push('现在开始逐句对照，按上面的格式输出 <校对> 和 <新术语>。');
        return parts.join('\n\n');
    }

    function extractTag(raw, tag) {
        const s = String(raw || '');
        const open = `<${tag}>`;
        const close = `</${tag}>`;
        // 取最后一个完整的（模型先「想」一遍格式时会提到标签名）
        let end = s.lastIndexOf(close);
        while (end >= 0) {
            const start = s.lastIndexOf(open, end);
            if (start >= 0) return { found: true, closed: true, content: s.slice(start + open.length, end).trim() };
            end = s.lastIndexOf(close, end - 1);
        }
        const start = s.lastIndexOf(open);
        if (start >= 0) return { found: true, closed: false, content: s.slice(start + open.length).trim() };
        return { found: false, closed: false, content: '' };
    }

    const FIELD_RE = /^(原文|现译|現訳|改为|改為|说明|說明)\s*[:：]\s?(.*)$/;
    const FIELD_NAME = { 原文: 'src', 现译: 'find', 現訳: 'find', 改为: 'replace', 改為: 'replace', 说明: 'note', 說明: 'note' };

    /** 去掉 AI 有时给句子加的外层引号、书名号 */
    function unquote(s) {
        let t = String(s || '').trim();
        const m = /^[`「『"]([\s\S]*)[`」』"]$/.exec(t);
        if (m && !/[「『"`]/.test(m[1])) t = m[1];
        return t;
    }

    /**
     * 解析 AI 的回复。
     * @returns {{ok:boolean, error?:string, items:[{n,type,src,find,replace,note}], terms:[]}}
     */
    function parseReply(raw) {
        const body = extractTag(raw, '校对');
        if (!body.found) return { ok: false, error: '回复里没有 <校对>', items: [], terms: [] };
        const items = [];
        let cur = null;
        let field = null;
        const text = body.content.replace(/^```[a-z]*\s*|```\s*$/gi, '');
        for (const rawLine of text.split('\n')) {
            const line = rawLine.replace(/\s+$/, '');
            const head = /^@@\s*T?\s*(\d+)\s*(?:[|｜]\s*(.*))?$/.exec(line.trim());
            if (head) {
                cur = { n: Number(head[1]), type: (head[2] || '').trim().replace(/[\s@]+$/, ''), src: '', find: '', replace: '', note: '' };
                if (!TYPES.includes(cur.type)) cur.type = TYPES.find((t) => cur.type.includes(t)) || cur.type || '误译';
                items.push(cur);
                field = null;
                continue;
            }
            if (!cur) continue;
            const f = FIELD_RE.exec(line.trim());
            if (f) {
                field = FIELD_NAME[f[1]];
                cur[field] = f[2];
            } else if (field && line.trim()) cur[field] += '\n' + line.trim();
        }
        for (const it of items) {
            it.find = unquote(it.find);
            it.replace = unquote(it.replace);
            it.src = it.src.trim();
            it.note = it.note.trim();
        }
        const good = items.filter((it) => it.find && it.find !== it.replace);
        if (!body.closed && !good.length && !/^(无|没有|无问题)[。.]?$/.test(body.content.trim())) return { ok: false, error: '<校对> 没写完（回复被截断）', items: [], terms: [] };
        const termTag = extractTag(raw, '新术语');
        return { ok: true, truncated: !body.closed, items: good, terms: termTag.found ? parseGlossaryLines(termTag.content) : [] };
    }

    // 宽松比对时不算数的字符：空白、标点、符号（AI 抄句子时常把这些写得和原文不一样）
    const LOOSE_SKIP = /[\s\u200b-\u200f\u2028-\u202f\u2060\ufeff\u00ad\u3000\p{P}\p{S}]/u;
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
        map.push(i);
        return { out, map };
    }

    const P_FOLD = { '（': '(', '）': ')', '。': '.', '！': '!', '？': '?', '，': ',', '“': '"', '”': '"', '‘': "'", '’': "'", '：': ':', '；': ';', '～': '~', '『': '「', '』': '」' };
    const foldP = (c) => P_FOLD[c] || c;

    function looseIndex(text, find, allowRepeat) {
        const a = squeeze(text);
        const b = squeeze(find).out;
        if (!b) return null;
        const p = a.out.indexOf(b);
        // 段号那一段里出现几次就取第一次；在别的段里找时要求只有一处
        if (p < 0 || (!allowRepeat && a.out.indexOf(b, p + 1) >= 0)) return null;
        const start = a.map[p];
        // 结尾：最后一个对上的字后面
        const lastIdx = a.map[p + b.length - 1];
        let end = lastIdx + 1;
        if (/[\uD800-\uDBFF]/.test(text[lastIdx])) end++;
        // 「现译」开头、结尾带标点或括号时，原文那里的一串标点也一起换掉（存疑句要连括号去掉）。
        // 只在那串标点的最外一个和「现译」的对得上时才算（全角半角不分）
        const isP = (c) => /[\p{P}\p{S}]/u.test(c);
        const tail = String(find).match(/[\p{P}\p{S}]*$/u)[0];
        if (tail) {
            let e = end;
            while (e < text.length && e - end < tail.length + 1 && isP(text[e])) e++;
            for (; e > end; e--) if (foldP(text[e - 1]) === foldP(tail[tail.length - 1])) break;
            end = e;
        }
        const lead = String(find).match(/^[\p{P}\p{S}]*/u)[0];
        let s = start;
        if (lead) {
            let b = start;
            while (b > 0 && start - b < lead.length + 1 && isP(text[b - 1])) b--;
            for (; b < start; b++) if (foldP(text[b]) === foldP(lead[0])) break;
            s = b;
        }
        return { pos: s, len: end - s, loose: true };
    }

    /**
     * 在译文里找到「现译」：先在 T段号 那一段原样找，再在整层原样找（只有一处才算），再不看标点空格找。
     * @param paras 本层 [{n,line,text}]；lines 译文全部行（原样）
     * @returns {{line,pos,len,loose?:boolean}|null}
     */
    function locate(item, paras, lines) {
        const find = item.find;
        if (!find) return null;
        const own = paras.find((p) => p.n === item.n);
        const order = own ? [own].concat(paras.filter((p) => p !== own)) : paras;
        const done = (line, pos, len, loose) => ({ line, pos, len, orig: lines[line].substr(pos, len), ...(loose ? { loose: true } : {}) });
        if (own) {
            const pos = lines[own.line].indexOf(find);
            if (pos >= 0) return done(own.line, pos, find.length);
        }
        const exact = paras.filter((p) => lines[p.line].includes(find));
        if (exact.length === 1) return done(exact[0].line, lines[exact[0].line].indexOf(find), find.length);
        for (const p of order) {
            const r = looseIndex(lines[p.line], find, p === own);
            if (r) return done(p.line, r.pos, r.len, true);
        }
        return null;
    }

    /** 一条修改现在要换成什么：用户改过就用改过的 */
    function effectiveReplace(it) {
        return it.edit !== undefined && it.edit !== null ? it.edit : it.replace;
    }

    /**
     * 把采用的修改换进译文，返回新的全文和没用上的（和别的修改重叠、位置对不上原句）。
     * items: [{id, status, at:{line,pos,len}, find, replace, edit}]；只用 status === 'ok' 且 at 有值的。
     */
    function applyItems(lines, items) {
        const byLine = new Map();
        const skipped = [];
        for (const it of items) {
            if (it.status !== 'ok') continue;
            if (!it.at) {
                skipped.push({ id: it.id, reason: '在译文里没找到这句' });
                continue;
            }
            const arr = byLine.get(it.at.line) || [];
            arr.push(it);
            byLine.set(it.at.line, arr);
        }
        const out = lines.slice();
        let applied = 0;
        for (const [line, arr] of byLine) {
            const text = lines[line];
            arr.sort((a, b) => a.at.pos - b.at.pos || a.id - b.id);
            const keep = [];
            let end = -1;
            for (const it of arr) {
                if (it.at.orig !== undefined && text.substr(it.at.pos, it.at.len) !== it.at.orig) {
                    skipped.push({ id: it.id, reason: '译文这一行和校对时不一样了' });
                    continue;
                }
                if (it.at.pos < end) {
                    skipped.push({ id: it.id, reason: '和前面一条修改的是同一处' });
                    continue;
                }
                keep.push(it);
                end = it.at.pos + it.at.len;
            }
            let t = text;
            for (let k = keep.length - 1; k >= 0; k--) {
                const it = keep[k];
                t = t.slice(0, it.at.pos) + effectiveReplace(it) + t.slice(it.at.pos + it.at.len);
                applied++;
            }
            out[line] = t;
        }
        return { text: out.join('\n'), lines: out, applied, skipped };
    }

    /** 两句话不同的部分：去掉相同的开头和结尾，中间的就是改动 */
    function diffMiddle(a, b) {
        a = String(a || '');
        b = String(b || '');
        let p = 0;
        while (p < a.length && p < b.length && a[p] === b[p]) p++;
        let s = 0;
        while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
        return { pre: a.slice(0, p), a: a.slice(p, a.length - s), b: b.slice(p, b.length - s), post: a.slice(a.length - s) };
    }

    /** 修改清单（采用了的），给人看的纯文本 */
    function changeList(items, tgtChapters, opts = {}) {
        const chapterOf = (line) => {
            let t = '';
            for (const c of tgtChapters) {
                if (c.start <= line) t = c.title || '（开头）';
                else break;
            }
            return t;
        };
        const rows = items.filter((it) => (opts.all ? true : it.status === 'ok') && it.at).sort((a, b) => a.at.line - b.at.line || a.at.pos - b.at.pos);
        const out = [];
        let last = null;
        for (const it of rows) {
            const ch = chapterOf(it.at.line);
            if (ch !== last) {
                out.push(`\n## ${ch}`);
                last = ch;
            }
            out.push(`【${it.type}】第 ${it.at.line + 1} 行${opts.all ? `（${it.status === 'ok' ? '采用' : it.status === 'no' ? '不采用' : '未定'}）` : ''}`);
            if (it.src) out.push(`原文：${it.src}`);
            out.push(`原译：${it.find}`);
            out.push(`改为：${effectiveReplace(it)}`);
            if (it.note) out.push(`说明：${it.note}`);
            out.push('');
        }
        return out.join('\n').trim() + '\n';
    }

    /** 粗算 token：中日文一字约一个 token，英文四个字母一个 */
    function estimateTokens(text) {
        const s = String(text || '');
        const cjk = (s.match(/[\u3000-鿿＀-￯]/g) || []).length;
        return Math.round(cjk + (s.length - cjk) / 4);
    }

    root.NovelImporterProofread = {
        DEFAULTS,
        DEFAULT_SOURCE_CHAPTER_REGEX,
        DEFAULT_TARGET_CHAPTER_REGEX,
        TYPES,
        toInt,
        chapterKey,
        normalizeLines,
        countChars,
        splitChapters,
        alignChapters,
        buildLayers,
        layerKey,
        layerContent,
        findDoubts,
        normalizeGlossary,
        parseGlossaryLines,
        glossaryToLines,
        mergeGlossary,
        buildPrompt,
        extractTag,
        parseReply,
        locate,
        effectiveReplace,
        applyItems,
        diffMiddle,
        changeList,
        estimateTokens,
    };
})(typeof window !== 'undefined' ? window : globalThis);
