// ============================================================
// novelImporter/proofread.js - 对照原文校对译文：章节对齐
//
// 小说是外文翻译过来的中文译文时，可以另选一份外文原文：每层处理时把这层对应的原文章节一起发给 AI，
// 让它对照原文校对译文（误译、漏译、括号里的存疑句），改动和补丁一样进楼层。
// 这里只做纯逻辑：切原文章节、按章号把原文章节和译文章节对齐、找译文里括起来的存疑句。
//
// 不碰 DOM、不碰网络。在 core.js 之前加载，挂到 window.NovelImporterProofread；测试里 eval 后取 globalThis.NovelImporterProofread。
//
// 章节对齐按章号；章号对不上或没有章号的，按顺序和字数比例对（动态规划，允许某一边多出几章）
// ============================================================

(function (root) {
    'use strict';

    const CN_NUM = '0-9０-９一二三四五六七八九十百千万零两〇';

    // 日文网文常见的章节标题：第1話、１話、第一章、プロローグ、幕間、閑話、あとがき……
    const DEFAULT_SOURCE_CHAPTER_REGEX = `^(?:第[${CN_NUM}]+[章话話回节節幕][^\\n]{0,40}|[0-9０-９]{1,4}\\s*[話话章][^\\n]{0,40}|[0-9０-９]{1,4}[.．、 \u3000\\-－—][^\\n]{1,40}|(?:Chapter|CHAPTER|Ch\\.)\\s*[0-9]+[^\\n]{0,60}|(?:序章|終章|终章|プロローグ|エピローグ|幕間|閑話|閒話|間章|番外編?|外伝|あとがき|書き下ろし|Prologue|Epilogue|PROLOGUE|EPILOGUE)[^\\n]{0,40})$`;
    // 中文译文：第1话、第一章、序章、尾声、幕间、闲话、后记……
    const DEFAULT_TARGET_CHAPTER_REGEX = `^(?:第[${CN_NUM}]+[章话話回节節幕][^\\n]{0,40}|[0-9０-９]{1,4}\\s*[話话章][^\\n]{0,40}|[0-9０-９]{1,4}[.．、 \u3000\\-－—][^\\n]{1,40}|(?:Chapter|CHAPTER|Ch\\.)\\s*[0-9]+[^\\n]{0,60}|(?:序章|楔子|序幕|尾声|尾聲|终章|終章|幕间|幕間|闲话|閑話|间章|間章|番外篇?|外传|后记|後記|プロローグ|エピローグ|Prologue|Epilogue|PROLOGUE|EPILOGUE)[^\\n]{0,40})$`;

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

    root.NovelImporterProofread = {
        DEFAULT_SOURCE_CHAPTER_REGEX,
        DEFAULT_TARGET_CHAPTER_REGEX,
        toInt,
        chapterKey,
        normalizeLines,
        countChars,
        splitChapters,
        alignChapters,
        findDoubts,
    };
})(typeof window !== 'undefined' ? window : globalThis);
