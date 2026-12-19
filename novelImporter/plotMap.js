/**
 * 小说导入改写 · 剧情地图
 *
 * 正式改写前先摸清每层讲了什么，再决定怎么改：
 * - 免费统计（纯代码，不调 AI）：章节目录、角色出场、关键词雷达、人名共现、新角色登场、节奏、章节长度异常
 * - 预扫描（便宜模型，每层只要短输出）：一句话剧情、摘要、出场人物、关系变化、毒点
 * - 规划：每层改写指令、接回点、跳过、书签待办，AI 提议改写点、先改大纲
 *
 * 浏览器端 IIFE，不碰 DOM，挂在 window.NovelImporterPlotMap；测试里直接 eval。
 */
(function (root) {
    'use strict';

    // ============================================
    // 免费统计
    // ============================================

    const DEFAULT_KEYWORDS = ['送给', '献给', '献上', '嫁给', '婚约', '退婚', '背叛', '强占', '夺走', '委身', '侍寝', '玷污'];
    const FIGHT_WORDS = ['剑', '刀', '拳', '掌', '杀', '战', '斩', '血', '攻击', '交手', '出手', '爆发', '轰'];
    const ROMANCE_WORDS = ['脸红', '心跳', '吻', '拥抱', '抱住', '羞', '温柔', '牵手', '依偎', '喜欢', '情意'];

    // 「XX道」「XX说」前面经常出现、但不是人名的词
    const NAME_STOP = new Set(
        '众人 他们 她们 我们 你们 自己 对方 少年 少女 老者 男子 女子 那人 此人 有人 一人 两人 二人 心中 心里 忍不住 低声 轻声 冷声 沉声 笑着 只是 不过 于是 然后 突然 连忙 急忙 微微 淡淡 缓缓 轻轻 默默 继续 开口 说话 知道 一边 一声 这时 此时 那时 随即 当即 立刻 顿时 不禁 不由 还是 但是 可是 因为 所以 如果 虽然 一个 这个 那个 什么 怎么 为何 已经 正在 回头 转头 点头 摇头 叹息 叹了 哼了 大声 小声 喃喃 问道 答道 解释 说明 补充 回答 反问 追问 心想 暗道 暗想 想到 看着 望着 盯着 听到 听着 看到 掌柜 小二 侍女 弟子 师父 师尊 师兄 师姐 师妹 师弟 前辈 晚辈 公子 小姐 姑娘 夫人 老爷 大人 陛下 殿下'.split(
            ' ',
        ),
    );
    const NAME_VERB_RE = /([一-龥]{2,4})(?=(?:笑道|问道|答道|喝道|怒道|叹道|冷笑道|轻声道|低声道|开口道|说道|道：|道:|道，|说：|说:|说，|点了点头|摇了摇头|皱眉|微微一笑|一愣|一怔))/g;

    const layerText = (layer) => (layer.paras || []).map((p) => p.text).join('\n');

    function countOf(text, word) {
        if (!word) return 0;
        let n = 0;
        let i = text.indexOf(word);
        while (i >= 0) {
            n++;
            i = text.indexOf(word, i + word.length);
        }
        return n;
    }

    /** 从原文里猜人名：统计「XX道」「XX说」前面反复出现的两三个字，按次数排 */
    function guessNames(layers, { limit = 60, minCount = 5 } = {}) {
        const counts = new Map();
        for (const l of layers) {
            const text = layerText(l);
            NAME_VERB_RE.lastIndex = 0;
            let m;
            while ((m = NAME_VERB_RE.exec(text))) {
                // 前面粘上的「的」「着」「对」这类字去掉（「看着裘月寒笑道」取「裘月寒」）
                const w = m[1].replace(/^[的了着在和与对向把被让给是也就都又将却便才看见听朝冲跟同]+/, '');
                if (w.length < 2) continue;
                if (NAME_STOP.has(w) || /[的了着么呢吧啊呀]/.test(w)) continue;
                counts.set(w, (counts.get(w) || 0) + 1);
            }
        }
        // 短的是长名字的后几个字（「月寒」和「裘月寒」），并进长的
        const list = [...counts.entries()].filter(([, n]) => n >= minCount);
        const names = new Set(list.map(([w]) => w));
        const merged = new Map();
        for (const [w, n] of list) {
            const full = w.length <= 3 ? [...names].find((x) => x.length > w.length && x.endsWith(w)) : null;
            const key = full || w;
            merged.set(key, (merged.get(key) || 0) + n);
        }
        return [...merged.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([name, count]) => ({ name, count }));
    }

    /** 名单：每行「名字 / 别名 / 别名」，# 开头的行忽略 */
    function parseNameList(text) {
        return String(text || '')
            .split(/\n+/)
            .map((line) => line.replace(/#.*$/, '').trim())
            .filter(Boolean)
            .map((line) => {
                const parts = line
                    .split(/[/／|｜,，、]/)
                    .map((x) => x.trim())
                    .filter(Boolean);
                return { name: parts[0], aliases: [...new Set(parts)] };
            })
            .filter((x) => x.name);
    }

    /** 把扫描出的人物合进名单：新人加一行；名单里已有的人，补上原文写法（热力图按原文数次数） */
    function mergeScanNames(namesText, scans, exclude = []) {
        const skip = new Set(exclude.filter(Boolean));
        const count = new Map();
        const forms = new Map();
        for (const sc of scans) {
            if (!sc) continue;
            for (const c of sc.characters || []) count.set(c, (count.get(c) || 0) + 1);
            for (const [n, list] of Object.entries(sc.nameForms || {})) {
                if (!forms.has(n)) forms.set(n, new Set());
                for (const f of list) forms.get(n).add(f);
            }
        }
        const lines = String(namesText || '').split('\n');
        let extended = 0;
        const have = new Set();
        for (let k = 0; k < lines.length; k++) {
            const [entry] = parseNameList(lines[k]);
            if (!entry) continue;
            const extra = [...new Set(entry.aliases.flatMap((a) => [...(forms.get(a) || [])]))].filter((f) => !entry.aliases.includes(f));
            if (extra.length) {
                lines[k] = `${lines[k].replace(/\s+$/, '')} / ${extra.join(' / ')}`;
                extended++;
            }
            for (const a of [...entry.aliases, ...extra]) have.add(a);
        }
        const add = [...count.entries()]
            .filter(([n]) => n && n.length <= 12 && !have.has(n) && !skip.has(n))
            .sort((a, b) => b[1] - a[1])
            .map(([n]) => [n, ...[...(forms.get(n) || [])].filter((f) => f !== n)].join(' / '));
        const text = [lines.join('\n').trim(), ...add].filter(Boolean).join('\n');
        return { text, added: add.length, extended };
    }

    function parseWordList(text) {
        return [
            ...new Set(
                String(text || '')
                    .split(/[\n,，、]+/)
                    .map((x) => x.trim())
                    .filter(Boolean),
            ),
        ];
    }

    /** 每个人名在一段文字里出现几次（别名合计；长别名先数，免得「月寒」把「裘月寒」又数一遍） */
    function nameCounts(text, names) {
        const out = {};
        for (const n of names) {
            const aliases = [...n.aliases].sort((a, b) => b.length - a.length);
            let rest = text;
            let c = 0;
            for (const a of aliases) {
                const k = countOf(rest, a);
                if (k) {
                    c += k;
                    rest = rest.split(a).join('\u0000');
                }
            }
            if (c) out[n.name] = c;
        }
        return out;
    }

    const median = (arr) => {
        if (!arr.length) return 0;
        const s = [...arr].sort((a, b) => a - b);
        const m = s.length >> 1;
        return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    };

    /** 对话占比：引号里的字数 / 总字数 */
    function dialogueRatio(text) {
        const q = text.match(/[“「『"][^”」』"]{0,400}[”」』"]/g) || [];
        const n = q.reduce((a, x) => a + x.length, 0);
        return text.length ? n / text.length : 0;
    }

    /**
     * 整本书的免费统计。layers 是 core 分好的层；opts：
     * names [{name, aliases}]、keywords [词]、isChapterTitle(text) 判断章节标题行
     */
    function analyze(layers, opts = {}) {
        const names = opts.names || [];
        const keywords = opts.keywords && opts.keywords.length ? opts.keywords : DEFAULT_KEYWORDS;
        const isTitle = opts.isChapterTitle || (() => false);
        const rows = [];
        const firstSeen = {};
        const pairTotals = {};
        // 章节长度：按标题行切，记下每章在哪层开头
        const chapters = [];
        let cur = null;
        for (const l of layers) {
            for (const p of l.paras || []) {
                if (isTitle(p.text)) {
                    cur = { title: p.text.trim(), layer: l.index, chars: 0 };
                    chapters.push(cur);
                } else if (cur) cur.chars += p.text.length;
            }
        }
        const med = median(chapters.map((c) => c.chars));
        for (const c of chapters) {
            c.flag = med && c.chars < med * 0.35 ? 'short' : med && c.chars > med * 2.2 ? 'long' : '';
        }

        for (const l of layers) {
            const text = layerText(l);
            const counts = nameCounts(text, names);
            for (const [n, c] of Object.entries(counts)) if (c >= 3 && firstSeen[n] === undefined) firstSeen[n] = l.index;
            // 同一段里一起出现的两个人
            const pairs = {};
            for (const p of l.paras || []) {
                const here = Object.keys(nameCounts(p.text, names));
                for (let a = 0; a < here.length; a++)
                    for (let b = a + 1; b < here.length; b++) {
                        const key = [here[a], here[b]].sort().join('|');
                        pairs[key] = (pairs[key] || 0) + 1;
                        pairTotals[key] = (pairTotals[key] || 0) + 1;
                    }
            }
            const kw = {};
            for (const w of keywords) {
                const c = countOf(text, w);
                if (c) kw[w] = c;
            }
            const fight = FIGHT_WORDS.reduce((a, w) => a + countOf(text, w), 0);
            const romance = ROMANCE_WORDS.reduce((a, w) => a + countOf(text, w), 0);
            const dlg = dialogueRatio(text);
            const per10k = (n) => (text.length ? (n * 10000) / text.length : 0);
            const pace = per10k(fight) > 25 ? '战斗' : per10k(romance) > 8 ? '感情' : dlg > 0.45 ? '对话' : '日常';
            rows.push({
                layer: l.index,
                chars: l.chars || text.length,
                chapters: chapters.filter((c) => c.layer === l.index).map((c) => c.title),
                odd: chapters.filter((c) => c.layer === l.index && c.flag).map((c) => ({ title: c.title, chars: c.chars, flag: c.flag })),
                names: counts,
                pairs,
                keywords: kw,
                keywordTotal: Object.values(kw).reduce((a, b) => a + b, 0),
                pace,
                dialogue: Math.round(dlg * 100),
                fight: Math.round(per10k(fight)),
                romance: Math.round(per10k(romance)),
                newNames: [],
            });
        }
        for (const [n, i] of Object.entries(firstSeen)) if (rows[i]) rows[i].newNames.push(n);
        // 关键词命中多的层：总数 ≥ 3，且在全书前 15%
        const totals = rows.map((r) => r.keywordTotal).filter((x) => x > 0);
        const cut = totals.length ? [...totals].sort((a, b) => b - a)[Math.max(0, Math.ceil(totals.length * 0.15) - 1)] : Infinity;
        for (const r of rows) r.hot = r.keywordTotal >= 3 && r.keywordTotal >= cut;
        const pairs = Object.entries(pairTotals)
            .sort((a, b) => b[1] - a[1])
            .map(([k, n]) => ({ a: k.split('|')[0], b: k.split('|')[1], count: n }));
        return { rows, chapters, medianChapter: med, pairs, names: names.map((n) => n.name), keywords };
    }

    // ============================================
    // 规划数据：每层的指令、标记、扫描结果
    // ============================================

    /** plan 的形状，缺的字段补上 */
    function normalizePlan(plan) {
        const p = plan && typeof plan === 'object' ? plan : {};
        return {
            names: typeof p.names === 'string' ? p.names : '',
            keywords: typeof p.keywords === 'string' ? p.keywords : DEFAULT_KEYWORDS.join('、'),
            volumeSize: Math.max(2, Number(p.volumeSize) || 10),
            layers: p.layers && typeof p.layers === 'object' ? p.layers : {},
            suggestions: Array.isArray(p.suggestions) ? p.suggestions : [],
            hero: typeof p.hero === 'string' ? p.hero : '', // 预扫描投票认出的主角
            overallReq: typeof p.overallReq === 'string' ? p.overallReq : '', // 整体改写：用户想怎么改
            overall: p.overall && typeof p.overall === 'object' ? p.overall : null, // 整体改写：AI 出的方案 {idea, facts}
            gen: Number(p.gen) || 0, // 改写点是第几版（每出一版新的改写点 +1）
            adopted: Array.isArray(p.adopted) ? p.adopted : [], // 采用改写点时写进去的 [{layer, text, gen, resume}]，换新一版时用来撤掉
        };
    }

    /** 各层扫描里 AI 认出的主角，取出现最多的（至少两层一致，只扫了一层就用那一层的） */
    function voteHero(plan) {
        const count = new Map();
        for (const x of Object.values((plan && plan.layers) || {})) {
            const h = x && x.scan && x.scan.hero;
            if (h) count.set(h, (count.get(h) || 0) + 1);
        }
        const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
        if (!top) return '';
        const total = [...count.values()].reduce((a, b) => a + b, 0);
        return top[1] >= 2 || total === 1 ? top[0] : '';
    }

    /** 某层的规划（没有就给空的） */
    function layerPlan(plan, i) {
        const x = (plan && plan.layers && plan.layers[i]) || {};
        return {
            instruction: x.instruction || '', // D1 每层改写指令
            outline: x.outline || '', // D5 定下来的新大纲
            outlines: Array.isArray(x.outlines) ? x.outlines : [], // D8 候选新大纲
            resume: !!x.resume, // D6 从这层接回原文
            skip: !!x.skip, // D11 跳过这层（不出楼层）
            condense: !!x.condense, // D11 压缩这层（水章写短）
            insert: x.insert || '', // D10 这层后面插一段自创剧情
            bookmark: !!x.bookmark, // C8
            todo: !!x.todo, // C8 待决定
            note: x.note || '',
            scan: x.scan || null, // B1 预扫描结果 {hash, oneLine, summary, characters, relations, toxic, tags}
            scanError: x.scanError || '', // 最近一次扫描失败的原因（旧结果还留着）
        };
    }

    function setLayerPlan(plan, i, patch) {
        const p = normalizePlan(plan);
        const cur = { ...((p.layers || {})[i] || {}), ...patch };
        // 清掉空字段，存档小一点
        for (const k of Object.keys(cur)) if (cur[k] === '' || cur[k] === false || cur[k] == null || (Array.isArray(cur[k]) && !cur[k].length)) delete cur[k];
        const layers = { ...p.layers };
        if (Object.keys(cur).length) layers[i] = cur;
        else delete layers[i];
        return { ...p, layers };
    }

    /**
     * 出了新一版改写点：版本号 +1，之前采用的算旧版。
     * prevPoints：上一版整体方案的改写点。老版本采用时没有记录，这里把还原样留在各层指令里的那几条补记上，好在下次采用时撤掉。
     */
    function bumpPlanGen(plan, prevPoints) {
        let p = normalizePlan(plan);
        if (Array.isArray(prevPoints) && prevPoints.length) {
            const have = new Set(p.adopted.map((a) => `${a.layer}\u0000${a.text}`));
            const add = [];
            for (const x of prevPoints) {
                const text = String((x && x.change) || '').trim();
                if (!text || have.has(`${x.layer}\u0000${text}`)) continue;
                if (!layerPlan(p, x.layer).instruction.includes(text)) continue;
                have.add(`${x.layer}\u0000${text}`);
                add.push({ layer: x.layer, text, gen: p.gen, resume: null });
            }
            if (add.length) p = { ...p, adopted: [...p.adopted, ...add] };
        }
        return { ...p, gen: p.gen + 1 };
    }

    /** 清空所有层的改写指令（新大纲、插入等不动），返回 { plan, count } */
    function clearAllInstructions(plan) {
        let p = normalizePlan(plan);
        let count = 0;
        for (const k of Object.keys(p.layers)) {
            if (!layerPlan(p, Number(k)).instruction) continue;
            p = setLayerPlan(p, Number(k), { instruction: '' });
            count += 1;
        }
        return { plan: { ...p, adopted: [] }, count };
    }

    function removeOnce(instr, text) {
        const i = instr.indexOf(text);
        if (i < 0) return null;
        return (instr.slice(0, i) + instr.slice(i + text.length)).replace(/\n{2,}/g, '\n').replace(/^\n+|\n+$/g, '');
    }

    /**
     * 撤掉旧版改写点写进各层的指令（用户手改过、对不上原文的那条不动）和顺带标的接回。
     * 返回 { plan, layers: 撤了哪些层, kept: 对不上没撤的条数 }
     */
    function stripOldAdopted(plan, minLayer = 0) {
        let p = normalizePlan(plan);
        // minLayer：新方案只管第几层往后（从 0 数），前面层的旧指令是定稿，不撤
        const min = Math.max(0, Math.floor(Number(minLayer)) || 0);
        const isOld = (a) => (Number(a.gen) || 0) < p.gen && (Number(a.layer) || 0) >= min;
        const old = p.adopted.filter(isOld);
        if (!old.length) return { plan: p, layers: [], kept: 0 };
        const layers = new Set();
        let kept = 0;
        for (const a of old) {
            const lp = layerPlan(p, a.layer);
            const next = removeOnce(lp.instruction, String(a.text || ''));
            if (next === null) kept += 1;
            else {
                p = setLayerPlan(p, a.layer, { instruction: next });
                layers.add(a.layer);
            }
            if (a.resume !== null && a.resume !== undefined && layerPlan(p, a.resume).resume) p = setLayerPlan(p, a.resume, { resume: false });
        }
        const gone = new Set(old);
        p = { ...p, adopted: p.adopted.filter((a) => !gone.has(a)) };
        return { plan: p, layers: [...layers].sort((x, y) => x - y), kept };
    }

    /**
     * 采用一条改写点：整体方案的先撤掉旧版写进去的，再把这条接在这层指令后面（同样的话已经在就不重复）。
     * 返回 { plan, replaced: stripOldAdopted 的结果 }
     */
    function adoptPoint(plan, s, opts = {}) {
        // 只有整体方案的改写点会被新一版换掉；单独的「AI 提议」不记、不撤
        const overall = !!opts.overall;
        const r = overall ? stripOldAdopted(plan, opts.minLayer) : { plan: normalizePlan(plan), layers: [], kept: 0 };
        let p = r.plan;
        const text = String((s && s.change) || '').trim();
        if (!s || !text) return { plan: p, replaced: r };
        const lp = layerPlan(p, s.layer);
        const has = lp.instruction.includes(text);
        if (!has) p = setLayerPlan(p, s.layer, { instruction: lp.instruction ? `${lp.instruction}\n${text}` : text });
        let resume = null;
        if (s.resume !== null && s.resume !== undefined && s.resume >= s.layer && !layerPlan(p, s.resume).resume) {
            p = setLayerPlan(p, s.resume, { resume: true });
            resume = s.resume;
        }
        if (overall && (!has || resume !== null)) p = { ...p, adopted: [...p.adopted, { layer: s.layer, text, gen: p.gen, resume }] };
        return { plan: p, replaced: r };
    }

    /** 这层有没有用户要的改写（指令、新大纲、插入、压缩） */
    function hasRewritePlan(lp) {
        return !!(lp.instruction.trim() || lp.outline.trim() || lp.insert.trim() || lp.condense);
    }

    // 简单的字符串哈希，判断原文变没变（缓存用）
    function hashText(s) {
        let h = 2166136261;
        const str = String(s);
        for (let i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return (h >>> 0).toString(36) + ':' + str.length;
    }

    // ============================================
    // 预扫描（B1、C5、G5）
    // ============================================

    const DEFAULT_TOXIC = `- 主角把自己的女人送给别人（送女）
- 主角的女人被他人染指、背叛主角（NTR、绿帽）
- 主角被无脑虐、降智`;

    function buildScanPrompt(layer, opts = {}) {
        const text = layerText(layer);
        const names = (opts.names || []).map((n) => n.aliases.join('/')).join('；');
        return [
            `你是网文剧情分析助手。下面是一部长篇小说的第 ${layer.index + 1} 层（约 ${text.length} 字）。只读、不改写，按要求输出一个 JSON。`,
            opts.prevOneLine ? `## 上一层剧情\n${opts.prevOneLine}` : '',
            names ? `## 已知人物（同一人的不同叫法用 / 分隔，统一用第一个名字）\n${names}` : '',
            `## 读者的雷点（本层出现就写进 毒点，附原文证据）\n${opts.toxicRules || DEFAULT_TOXIC}${opts.judgeNotes ? `\n${opts.judgeNotes}` : ''}${opts.protagonist ? `\n- 本书主角是「${opts.protagonist}」` : '\n- 主角是全书的视角人物、戏份最多的那个人（第一人称小说里就是「我」，写出「我」的名字）；先判断出主角，写进 "主角"，再按主角判断雷点'}\n- 每条毒点写清 "涉及"：除主角以外做这件事的那个人；写不出这个人就不要算`,
            opts.extra && String(opts.extra).trim() ? `## 额外要求\n${String(opts.extra).trim()}` : '',
            `## 原文\n<原文>\n${text}\n</原文>`,
            `## 输出格式（只输出这个 JSON，别的什么都不要写）
{"一句话": "30 字以内概括本层主线", "摘要": "100 到 200 字，谁做了什么、结果如何", "人物": ["本层出场的主要人物，用中文规范名；原文里写法不一样（日文假名、繁体或日文汉字、英文）时写成 中文名/原文写法，比如 真田夜云/真田夜雲、希娜/ヒナ"], "关系": [{"甲": "人名", "乙": "人名", "变化": "比如 结拜、翻脸、订婚、表白"}], "毒点": [{"雷点": "命中的雷点", "涉及": "主角以外的那个人", "证据": "原文里的一句话"}], "标签": ["从 战斗 感情 日常 修炼 阴谋 转折 高潮 水章 里选，最多 3 个"], "主角": "主角的名字（看不出写空字符串）"}
键和字符串一律用英文双引号，没有的写空数组。
所有内容用简体中文写：原文是日文、英文等外文也要翻成中文，人名用中文写法，不要照抄外文。`,
        ]
            .filter(Boolean)
            .join('\n\n');
    }

    /** 扫描结果的一句话和摘要还是日文（假名多）/ 韩文，说明 AI 没翻成中文 */
    function scanNotChinese(scan) {
        if (!scan) return false;
        const t = `${scan.oneLine || ''}${scan.summary || ''}`;
        // 平假名中文里几乎不出现；片假名可能是中文摘要里引用的外来词，按占比算
        const hira = (t.match(/[\u3041-\u309f]/g) || []).length;
        const kata = (t.match(/[\u30a1-\u30ff]/g) || []).length;
        const hangul = (t.match(/[\uac00-\ud7af]/g) || []).length;
        return hira >= 4 || kata >= Math.max(8, t.length * 0.3) || hangul >= 5;
    }

    function parseLooseJsonObject(raw, parseLooseJson) {
        const s = String(raw || '');
        const a = s.indexOf('{');
        const b = s.lastIndexOf('}');
        if (a < 0 || b <= a) throw new Error('回复里没有 JSON');
        return parseLooseJson ? parseLooseJson(s.slice(a, b + 1)) : JSON.parse(s.slice(a, b + 1));
    }

    function parseScanResponse(raw, parseLooseJson, opts = {}) {
        opts = { protagonist: '', ...opts, protagonistAliases: (opts.protagonistAliases || [opts.protagonist]).filter(Boolean) };
        const j = parseLooseJsonObject(raw, parseLooseJson);
        const arr = (v) => (Array.isArray(v) ? v : v ? [v] : []);
        const str = (v) => String(v ?? '').trim();
        return {
            oneLine: str(j.一句话 ?? j.oneLine),
            summary: str(j.摘要 ?? j.summary),
            // 「中文名/原文写法」拆开：人物只留中文名，原文写法记在 nameForms，热力图按原文数
            characters: [...new Set(arr(j.人物 ?? j.characters).map((x) => str(x).split(/[/／]/)[0].trim()).filter(Boolean))],
            nameForms: Object.fromEntries(
                arr(j.人物 ?? j.characters)
                    .map((x) => str(x).split(/[/／]/).map((y) => y.trim()).filter(Boolean))
                    .filter((p) => p.length > 1)
                    .map((p) => [p[0], p.slice(1)]),
            ),
            relations: arr(j.关系 ?? j.relations)
                .map((r) => ({ a: str(r.甲 ?? r.a), b: str(r.乙 ?? r.b), change: str(r.变化 ?? r.change) }))
                .filter((r) => r.a && r.change),
            toxic: arr(j.毒点 ?? j.toxic)
                .map((t) => (typeof t === 'string' ? { rule: t, evidence: '', who: '' } : { rule: str(t.雷点 ?? t.rule), evidence: str(t.证据 ?? t.evidence), who: str(t.涉及 ?? t.who) }))
                // 「涉及」写的是主角自己的，是 AI 把主角的戏当成了雷点
                .filter((t) => t.rule && !(t.who && [...opts.protagonistAliases, str(j.主角 ?? j.hero)].some((a) => a && a.length >= 1 && (t.who === a || (a.length >= 2 && t.who.includes(a)))))),
            tags: arr(j.标签 ?? j.tags).map(str).filter(Boolean).slice(0, 3),
            hero: (() => {
                const h = str(j.主角 ?? j.hero).split(/[/／、,，]/)[0].trim();
                return h && h.length <= 12 && !/^(无|未知|不明|我|主角)$/.test(h) ? h : '';
            })(),
        };
    }

    /** F6：按字数估算预扫描的 token 和花费。price 是每百万 token 的价格 */
    function estimateScanCost(layers, { estimateTokens, inPrice = 0, outPrice = 0, outTokens = 350, overhead = 400 } = {}) {
        const est = estimateTokens || ((t) => Math.ceil(String(t).length * 1.1));
        let input = 0;
        for (const l of layers) input += est(layerText(l)) + overhead;
        const output = layers.length * outTokens;
        return { layers: layers.length, input, output, cost: (input * inPrice + output * outPrice) / 1e6 };
    }

    /** F2：最多 n 个同时跑 */
    async function runPool(items, n, worker, shouldStop = () => false) {
        let next = 0;
        const runOne = async () => {
            while (next < items.length && !shouldStop()) {
                const k = next++;
                await worker(items[k], k);
            }
        };
        await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, runOne));
    }

    // ============================================
    // AI 提议改写点（D4）、先改大纲（D5）、多方案（D8）
    // ============================================

    /** detail：带上摘要和雷点的涉及人、证据（AI 提议、出新大纲用） */
    function mapLines(layers, plan, { from = 0, to = Infinity, detail = false } = {}) {
        return layers
            .filter((l) => l.index >= from && l.index <= to)
            .map((l) => {
                const s = layerPlan(plan, l.index).scan;
                if (!s) return `第${l.index + 1}层：（没扫描）`;
                if (!detail) {
                    const tox = s.toxic.length ? ` 【雷点：${s.toxic.map((t) => t.rule).join('、')}】` : '';
                    return `第${l.index + 1}层：${s.oneLine || s.summary.slice(0, 60)}${tox}`;
                }
                const tox = s.toxic.length ? `\n  雷点：${s.toxic.map((t) => `${t.rule}${t.who ? `（${t.who}）` : ''}${t.evidence ? `：${t.evidence}` : ''}`).join('；')}` : '';
                const sum = s.summary && s.summary !== s.oneLine ? `\n  ${s.summary}` : '';
                return `第${l.index + 1}层：${s.oneLine || s.summary.slice(0, 60)}${sum}${tox}`;
            })
            .join('\n');
    }

    /** 「AI 提议改写点」「整体改写方案」里发出去的剧情地图默认最多多少字（设置里能改） */
    const MAP_PROMPT_CHARS = 80000;

    /**
     * 整本书的剧情地图，控制在 maxChars 字以内（长篇几百上千层，全发详细版会超出模型上下文、请求直接失败）。
     * 放不下就一级一级压：详细版 → 只有带雷点的层详细、其余一句话 → 每层一句话 → 每层一句话再截短。
     * 返回 { text, level, chars, full }：level 0 是没压，1/2/3 对应上面三级；full 是详细版本来有多少字。
     */
    function mapLinesFit(layers, plan, maxChars = MAP_PROMPT_CHARS) {
        const max = Math.max(2000, Math.floor(Number(maxChars)) || MAP_PROMPT_CHARS);
        const detail = mapLines(layers, plan, { detail: true });
        const full = detail.length;
        if (full <= max) return { text: detail, level: 0, chars: full, full };
        const one = (l, withDetail) => mapLines([l], plan, { detail: withDetail });
        const toxicOf = (l) => {
            const s = layerPlan(plan, l.index).scan;
            return !!(s && s.toxic && s.toxic.length);
        };
        const mixed = layers.map((l) => one(l, toxicOf(l))).join('\n');
        if (mixed.length <= max) return { text: mixed, level: 1, chars: mixed.length, full };
        const brief = layers.map((l) => one(l, false));
        const briefText = brief.join('\n');
        if (briefText.length <= max) return { text: briefText, level: 2, chars: briefText.length, full };
        // 还放不下：每层平均分到多少字就截到多少字（至少留 12 个字，保住层号和开头）
        const per = Math.max(12, Math.floor(max / Math.max(1, layers.length)) - 1);
        const cut = brief.map((t) => (t.length > per ? `${t.slice(0, per - 1)}…` : t)).join('\n');
        return { text: cut, level: 3, chars: cut.length, full };
    }

    /**
     * 整本书的原剧情（预扫描结果），给用户复制出去单独问 AI。
     * 每层：一句话、摘要、出场人物、关系变化；没扫描的层标出来。
     */
    function plotDigest(layers, plan, { title = '' } = {}) {
        let missing = 0;
        const lines = layers.map((l) => {
            const s = layerPlan(plan, l.index).scan;
            if (!s) {
                missing++;
                return `第${l.index + 1}层：（没扫描）`;
            }
            const out = [`第${l.index + 1}层：${s.oneLine || ''}`];
            if (s.summary && s.summary !== s.oneLine) out.push(s.summary);
            if (s.characters && s.characters.length) out.push(`出场人物：${s.characters.join('、')}`);
            if (s.relations && s.relations.length) out.push(`关系变化：${s.relations.map((r) => `${r.a}${r.b ? `与${r.b}` : ''}${r.change}`).join('；')}`);
            return out.join('\n');
        });
        const head = `${title ? `《${title.replace(/^《|》$/g, '')}》` : '这本书'}原剧情（按层整理，共 ${layers.length} 层${missing ? `，其中 ${missing} 层没扫描` : ''}）`;
        return { text: `${head}\n\n${lines.join('\n\n')}`, missing };
    }

    /** 只从第 fromLayer 层（从 0 数）开始出改写点时，加在要求里的那一条；不限就是空的 */
    function rangeRule(fromLayer, total, hasSettled = false) {
        const from = Math.floor(Number(fromLayer)) || 0;
        if (from <= 0 || from >= total) return '';
        return `\n- 这次只改第 ${from + 1} 层到第 ${total} 层：每条改写点的「层」必须在这个范围里。第 1 到第 ${from} 层已经定稿，只当前情看，不要给它们出改写点${hasSettled ? `\n- 前面的层不是原文的样子了：「前面已经定下来的改动」里的设定和改法都已经生效，剧情地图里前面那些层要按改过之后的来理解。新方案必须接着它们往下写，不能推翻、不能和它们矛盾；"新设定"只写这次新加的，已经有的不要重复` : ''}`;
    }

    /**
     * 只出后面层的方案时，把前面已经定下来的改动列给 AI 看，免得新方案和前面打架。
     * facts：事实账本里的行 [{text, from}]（from 从 0 数，从第几层起生效）；加上前面各层的改写指令和新大纲。
     * 不限范围、或者前面什么都没改，就是空的。
     */
    function settledText(layers, plan, { fromLayer = 0, facts = [], maxChars = 12000 } = {}) {
        const from = Math.floor(Number(fromLayer)) || 0;
        if (from <= 0 || from >= layers.length) return '';
        const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
        const seen = new Set();
        const fl = [];
        for (const f of facts || []) {
            const text = String((f && f.text) || '').replace(/\s+/g, ' ').trim();
            if (!text || seen.has(text)) continue;
            seen.add(text);
            const at = Math.floor(Number(f.from)) || 0;
            fl.push(`- ${at > 0 ? `（第 ${at + 1} 层起）` : ''}${cut(text, 200)}`);
        }
        const dl = [];
        for (const l of layers) {
            if (l.index >= from) break;
            const lp = layerPlan(plan, l.index);
            const parts = [];
            if (lp.instruction.trim()) parts.push(cut(lp.instruction.replace(/\s*\n\s*/g, '；').trim(), 300));
            if (lp.outline.trim()) parts.push(`新大纲：${cut(lp.outline.replace(/\s*\n\s*/g, '；').trim(), 300)}`);
            if (lp.insert.trim()) parts.push(`这层后面插了一段：${cut(lp.insert.replace(/\s*\n\s*/g, '；').trim(), 200)}`);
            if (lp.skip) parts.push('这层跳过不要了');
            if (parts.length) dl.push(`- 第${l.index + 1}层：${parts.join('；')}`);
        }
        if (!fl.length && !dl.length) return '';
        const max = Math.max(1000, Math.floor(Number(maxChars)) || 12000);
        // 放不下时保后面的（离这次要改的层近）
        const fit = (arr, room) => {
            const out = [];
            let n = 0;
            for (let k = arr.length - 1; k >= 0; k--) {
                n += arr[k].length + 1;
                if (n > room && out.length) break;
                out.unshift(arr[k]);
            }
            return out.length < arr.length ? [`- （更早的 ${arr.length - out.length} 条略）`, ...out] : out;
        };
        const half = Math.floor(max / 2);
        const f2 = fit(fl, dl.length ? half : max);
        const d2 = fit(dl, max - f2.join('\n').length);
        return `\n## 前面已经定下来的改动（第 1 到第 ${from} 层，已经生效）${f2.length ? `\n和原文不一样的设定、事实：\n${f2.join('\n')}` : ''}${d2.length ? `\n前面各层的改法：\n${d2.join('\n')}` : ''}\n`;
    }

    function buildSuggestPrompt(layers, plan, { preference = '', toxicRules = '', protagonist = '', judgeNotes = '', maxChars, fromLayer = 0, facts = [] } = {}) {
        const settled = settledText(layers, plan, { fromLayer, facts });
        return `你是网文编辑。下面是一部长篇小说按层整理的剧情地图（每层一句话概括、摘要，标了读者的雷点和涉及的人）。读者想改掉不喜欢的剧情，请找出最值得改的层，给出具体改法。
${protagonist ? `\n本书主角是「${protagonist}」。主角自己的感情戏、亲热戏不是雷点。\n` : ''}
## 读者的偏好和雷点
${preference || toxicRules || DEFAULT_TOXIC}${judgeNotes ? `\n${judgeNotes}` : ''}
${settled}
## 剧情地图
${mapLinesFit(layers, plan, maxChars).text}

## 要求
- 只挑真正需要改的层，按层号从小到大，最多 30 条
- 每条写清：从哪层开始改、怎么改（改成什么样）、到第几层可以接回原文
- 改法要能让后面的剧情顺下去，不要只说「删掉」${rangeRule(fromLayer, layers.length, !!settled)}

## 输出格式（只输出这个 JSON 数组）
[{"层": 12, "接回": 15, "原因": "原剧情是什么、为什么要改", "改法": "具体改成什么"}]`;
    }

    /** 整体改写：AI 通读全书剧情地图，按用户要求（比如改掉某个底层设定）出新设定和要跟着改的层 */
    function buildOverallPrompt(layers, plan, { request = '', protagonist = '', prev = null, feedback = [], maxChars, fromLayer = 0, facts = [] } = {}) {
        const settled = settledText(layers, plan, { fromLayer, facts });
        // prev：上一版方案；feedback：读者对方案提过的意见（按先后，最后一条是这次的）
        const revise = !!(prev && feedback.length);
        const prevText = revise
            ? `\n## 上一版方案\n思路：${prev.idea || '（无）'}\n新设定：\n${(prev.facts || []).map((f) => `- ${f}`).join('\n') || '- （无）'}\n改写点：\n${(prev.points || []).map((x) => `- 第${x.layer + 1}层${x.resume !== null && x.resume !== undefined ? `（第${x.resume + 1}层接回）` : ''}：${x.change}${x.reason ? `（原因：${x.reason}）` : ''}`).join('\n') || '- （无）'}\n\n## 读者对方案的意见（按先后，最后一条是这次要改的）\n${feedback.map((f, k) => `${k + 1}. ${f}`).join('\n')}\n`
            : '';
        return `你是网文编辑。下面是一部长篇小说按层整理的剧情地图（每层一句话概括和摘要）。读者想对整本书做一个整体改动，请通读全书，想清楚这个改动会牵连哪些剧情，出一份整体改写方案。${revise ? '\n这次是修改方案：上一版方案和读者的意见在下面，按意见改，意见没提到的部分保持上一版的样子，输出修改后的完整方案。' : ''}
${protagonist ? `\n本书主角是「${protagonist}」。\n` : ''}
## 读者想怎么改
${request}
${settled}${prevText}
## 剧情地图
${mapLinesFit(layers, plan, maxChars).text}

## 要求
- 先想清楚：原来的设定是什么、改成什么，哪些人物关系、情节动机、后续事件要跟着变，怎样改动最小又前后自洽
- "新设定"：改动后全书都要遵守、和原文不一样的事实，一条一句，写清楚，比如「奴隶契约改为雇佣契约，双方可以解约」；这些会在正式处理每一层时都带上，原文和它冲突的地方都会被改写
- "改写点"：原文和新设定冲突、需要具体改法的层，按层号从小到大，最多 40 条；每条写清从哪层开始改、怎么改、到第几层可以接回原文（一直要改就不写接回）
- 改法要具体到人物和事件，让后面的剧情顺得下去${rangeRule(fromLayer, layers.length, !!settled)}

## 输出格式（只输出这个 JSON）
{"思路": "100 到 300 字，整体怎么改、为什么这样改", "新设定": ["一条一句"], "改写点": [{"层": 12, "接回": 15, "原因": "原剧情是什么、和新设定哪里冲突", "改法": "具体改成什么"}]}`;
    }

    /** 改写点的意见框用的键：层号 + 改法的哈希，列表增删后也对得上 */
    function pointKey(x) {
        return `${x.layer}:${hashText(String(x.change || ''))}`;
    }

    /**
     * 按意见改方案后，新一版的改写点和上一版对比：
     * same：层号、接回、原因、改法都一样；changed：同一层还在但内容改了（old 是上一版那条）；new：上一版这层没有改写点。
     * 返回 { marks: {pointKey: {kind, old}}, removed: [上一版有、新一版没了的], counts }
     */
    function diffPoints(prev, next) {
        const sig = (x) => `${x.layer}|${x.resume === null || x.resume === undefined ? '' : x.resume}|${String(x.reason || '').trim()}|${String(x.change || '').trim()}`;
        const left = [...(prev || [])];
        const marks = {};
        const counts = { same: 0, changed: 0, new: 0, removed: 0 };
        const rest = [];
        for (const x of next || []) {
            const j = left.findIndex((o) => sig(o) === sig(x));
            if (j >= 0) {
                left.splice(j, 1);
                marks[pointKey(x)] = { kind: 'same' };
                counts.same++;
            } else rest.push(x);
        }
        for (const x of rest) {
            const j = left.findIndex((o) => o.layer === x.layer);
            if (j >= 0) {
                marks[pointKey(x)] = { kind: 'changed', old: left[j] };
                left.splice(j, 1);
                counts.changed++;
            } else {
                marks[pointKey(x)] = { kind: 'new' };
                counts.new++;
            }
        }
        counts.removed = left.length;
        return { marks, removed: left, counts };
    }

    /** 把总意见和各层改写点下面填的意见整理成一份，发给 AI 改方案 */
    function composeFeedback(general, points, pointFb = {}) {
        const lines = [];
        for (const x of points || []) {
            const fb = String(pointFb[pointKey(x)] || '').trim();
            if (fb) lines.push(`- 第${x.layer + 1}层（原改法：${String(x.change || '').slice(0, 80)}${String(x.change || '').length > 80 ? '…' : ''}）：${fb}`);
        }
        const g = String(general || '').trim();
        return [g, lines.length ? `对具体改写点的意见：\n${lines.join('\n')}` : ''].filter(Boolean).join('\n');
    }

    /** layerCount：这本书一共多少层（给了就把层号超出范围的改写点去掉） */
    function parseOverallResponse(raw, parseLooseJson, layerCount, minLayer) {
        const j = parseLooseJsonObject(raw, parseLooseJson);
        const str = (v) => String(v ?? '').trim();
        const arr = (v) => (Array.isArray(v) ? v : v ? [v] : []);
        return {
            idea: str(j.思路 ?? j.idea),
            facts: arr(j.新设定 ?? j.facts).map(str).filter(Boolean),
            points: parseSuggestResponse(JSON.stringify(arr(j.改写点 ?? j.points)), null, layerCount, minLayer),
        };
    }

    /**
     * layerCount：这本书一共多少层。给了的话，层号超出范围的改写点（AI 编出来的层）不要：
     * 采用以后它会写进一个不存在的层，界面上看不到也删不掉；「接回」超出范围或者不在开始层之后的，当成没写接回。
     * minLayer（从 0 数）：只要这一层及以后的改写点（用户限定了「从第几层开始」时），前面的不收。
     * 返回的数组上带 dropped：层号超出范围去掉了几条；early：在 minLayer 之前去掉了几条。
     */
    function parseSuggestResponse(raw, parseLooseJson, layerCount, minLayer) {
        const s = String(raw || '');
        const a = s.indexOf('[');
        const b = s.lastIndexOf(']');
        if (a < 0 || b <= a) throw new Error('回复里没有 JSON 数组');
        const arr = parseLooseJson ? parseLooseJson(s.slice(a, b + 1)) : JSON.parse(s.slice(a, b + 1));
        const total = Number.isFinite(Number(layerCount)) && Number(layerCount) > 0 ? Math.floor(Number(layerCount)) : Infinity;
        const all = (Array.isArray(arr) ? arr : [])
            .filter((x) => x && typeof x === 'object')
            .map((x) => ({
                layer: Math.max(0, (parseInt(x.层 ?? x.layer, 10) || 1) - 1),
                resume: parseInt(x.接回 ?? x.resume, 10) ? parseInt(x.接回 ?? x.resume, 10) - 1 : null,
                reason: String(x.原因 ?? x.reason ?? '').trim(),
                change: String(x.改法 ?? x.change ?? '').trim(),
            }))
            .filter((x) => x.change);
        const min = Math.max(0, Math.floor(Number(minLayer)) || 0);
        const inBook = all.filter((x) => x.layer < total);
        const list = inBook
            .filter((x) => x.layer >= min)
            .map((x) => (x.resume !== null && (x.resume >= total || x.resume < x.layer) ? { ...x, resume: null } : x));
        // 不可枚举：比较、展开、存进规划时它不跟着走
        Object.defineProperty(list, 'dropped', { value: all.length - inBook.length, enumerable: false });
        Object.defineProperty(list, 'early', { value: inBook.length - list.length, enumerable: false });
        return list;
    }

    /** D5/D8：按指令给一段层出新大纲，variants 个方案 */
    function buildOutlinePrompt(layers, plan, from, to, { instruction = '', facts = [], variants = 1 } = {}) {
        const before = mapLines(layers, plan, { from: Math.max(0, from - 3), to: from - 1 });
        const span = mapLines(layers, plan, { from, to, detail: true });
        const after = mapLines(layers, plan, { from: to + 1, to: to + 2 });
        return `你是网文编辑。读者要改一段剧情，请先只写改写后的新大纲（不写正文）。

## 改写要求
${instruction || '（见各层的改写指令）'}
${facts.length ? `\n## 之前已经改掉、要一直遵守的事实\n${facts.map((f) => `- ${f}`).join('\n')}\n` : ''}
## 前情（原剧情）
${before || '（从开头开始）'}

## 要改的层（原剧情）
${span}

## 后面的原剧情（新大纲最后要能接回这里）
${after || '（到结尾）'}

## 要求
- 第 ${from + 1} 层到第 ${to + 1} 层，每层写一段 80 到 150 字的新大纲，写清人物做了什么、和原剧情哪里不同
- 保持人物性格不变，最后一层要能自然接回后面的原剧情
- 给出 ${variants} 个不同的方案${variants > 1 ? '，方案之间的改法要明显不同' : ''}

## 输出格式（只输出这个 JSON）
{"方案": [{"名称": "方案的一句话概括", "各层": {"${from + 1}": "这一层的新大纲"}}]}`;
    }

    function parseOutlineResponse(raw, parseLooseJson) {
        const j = parseLooseJsonObject(raw, parseLooseJson);
        const list = Array.isArray(j.方案 ?? j.plans) ? (j.方案 ?? j.plans) : [j];
        return list
            .map((p) => {
                const per = p.各层 ?? p.layers ?? {};
                const layers = {};
                for (const [k, v] of Object.entries(per)) {
                    const i = parseInt(k, 10);
                    if (i > 0 && String(v || '').trim()) layers[i - 1] = String(v).trim();
                }
                return { name: String(p.名称 ?? p.name ?? '').trim(), layers };
            })
            .filter((p) => Object.keys(p.layers).length);
    }

    // ============================================
    // D7 指令模板、E2 冲突预警
    // ============================================

    const DEFAULT_TEMPLATES = [
        '把这里的送女情节改成没有发生：主角察觉后出手阻止，女主留在主角身边',
        '这个事件改成未遂：对方的企图被识破，没有得逞',
        '删去这个角色的戏份，相关剧情由主角或其他角色顶上',
        '主角不再降智：提前看穿陷阱，用更聪明的办法解决',
        '加一段主角和女主的日常互动，增进感情',
    ];

    /** E2：后面的层里又写到账本事实里的人名，标出来提醒（账本事实之后的层才算） */
    function conflictHints(rows, facts, names) {
        const out = {};
        if (!facts || !facts.length) return out;
        const byName = names || [];
        for (const f of facts) {
            const who = byName.filter((n) => n.aliases.some((a) => f.text.includes(a))).map((n) => n.name);
            if (!who.length) continue;
            for (const r of rows) {
                if (r.layer <= (f.layer ?? -1)) continue;
                const hit = who.filter((n) => (r.names[n] || 0) >= 2);
                if (hit.length) (out[r.layer] = out[r.layer] || []).push({ fact: f.text, names: hit });
            }
        }
        return out;
    }

    // ============================================
    // 搜原文、目录、空章定位
    // ============================================

    /** 关键词转成正则：英文不分大小写；用 /.../ 包起来就按正则搜 */
    function searchRegex(query) {
        const q = String(query || '').trim();
        if (!q) return null;
        const m = q.match(/^\/(.+)\/([a-z]*)$/);
        try {
            if (m) return new RegExp(m[1], m[2].includes('i') ? 'gi' : 'g');
        } catch (e) {
            return null;
        }
        return new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    }

    /** 全书搜：返回命中总数和前 limit 条（带层号、所在章节、前后文） */
    /** 搜大纲：每层的预扫描结果（一句话、摘要、人物、雷点）和用户写的安排（改写指令、新大纲、插入、备注） */
    function searchPlan(layers, plan, query, { limit = 300, context = 30 } = {}) {
        const re = searchRegex(query);
        const hits = [];
        let total = 0;
        if (!re) return { total, hits, bad: !!String(query || '').trim() };
        for (const l of layers) {
            const lp = layerPlan(plan, l.index);
            const s = lp.scan;
            const fields = [
                ['一句话', s && s.oneLine],
                ['摘要', s && s.summary],
                ['人物', s && s.characters.join('、')],
                ['关系', s && (s.relations || []).map((x) => `${x.a}${x.b ? ' 和 ' + x.b : ''} ${x.change}`).join('；')],
                ['雷点', s && s.toxic.map((t) => `${t.rule}${t.who ? `（${t.who}）` : ''}：${t.evidence}`).join('；')],
                ['改写指令', lp.instruction],
                ['新大纲', lp.outline],
                ['插入剧情', lp.insert],
                ['备注', lp.note],
            ];
            for (const [field, text] of fields) {
                const t = String(text || '');
                if (!t) continue;
                re.lastIndex = 0;
                let m;
                let first = null;
                let n = 0;
                while ((m = re.exec(t))) {
                    if (!m[0]) {
                        re.lastIndex++;
                        continue;
                    }
                    if (!first) first = { index: m.index, match: m[0] };
                    n++;
                }
                if (!n) continue;
                total += n;
                if (hits.length < limit)
                    hits.push({
                        layer: l.index,
                        field,
                        count: n,
                        before: (first.index > context ? '…' : '') + t.slice(Math.max(0, first.index - context), first.index),
                        match: first.match,
                        after: t.slice(first.index + first.match.length, first.index + first.match.length + context * 2) + (first.index + first.match.length + context * 2 < t.length ? '…' : ''),
                    });
            }
        }
        return { total, hits, bad: false };
    }

    function searchLayers(layers, query, { limit = 300, isChapterTitle = () => false, context = 28 } = {}) {
        const re = searchRegex(query);
        const hits = [];
        let total = 0;
        if (!re) return { total, hits, bad: !!String(query || '').trim() };
        for (const l of layers) {
            let chapter = '';
            let nth = 0;
            for (const p of l.paras || []) {
                const t = p.text || '';
                if (isChapterTitle(t)) chapter = t;
                re.lastIndex = 0;
                let m;
                while ((m = re.exec(t))) {
                    if (!m[0]) {
                        re.lastIndex++;
                        continue;
                    }
                    total++;
                    if (hits.length < limit) {
                        hits.push({
                            layer: l.index,
                            nth,
                            chapter,
                            before: (m.index > context ? '…' : '') + t.slice(Math.max(0, m.index - context), m.index),
                            match: m[0],
                            after: t.slice(m.index + m[0].length, m.index + m[0].length + context) + (m.index + m[0].length + context < t.length ? '…' : ''),
                        });
                    }
                    nth++;
                }
            }
        }
        return { total, hits };
    }

    /** 目录：每个章节标题在哪一层 */
    function chapterIndex(layers) {
        const out = [];
        for (const l of layers) for (const c of l.chapters || []) out.push({ title: c, layer: l.index });
        return out;
    }

    /**
     * 空章在原文里的位置：清洗时空章标题被删了，回原文找到它，
     * 带出它后面那点内容（看得出是被替换还是真没写），并按下一个正常章节推出在第几层附近。
     */
    function locateEmptyChapters(rawText, titles, layers, isChapterTitle = () => false) {
        const raw = String(rawText || '');
        const lines = raw.split(/\r?\n/).map((x) => x.trim());
        const chapLayer = new Map();
        for (const c of chapterIndex(layers)) if (!chapLayer.has(c.title)) chapLayer.set(c.title, c.layer);
        const used = new Set();
        return (titles || []).map((title) => {
            let at = -1;
            for (let i = 0; i < lines.length; i++) {
                if (lines[i] === title && !used.has(i)) {
                    at = i;
                    break;
                }
            }
            if (at < 0) return { title, layer: null, before: '', after: '', next: '' };
            used.add(at);
            const body = [];
            let next = '';
            for (let j = at + 1; j < lines.length; j++) {
                if (!lines[j]) continue;
                if (isChapterTitle(lines[j])) {
                    next = lines[j];
                    break;
                }
                body.push(lines[j]);
            }
            let layer = next && chapLayer.has(next) ? chapLayer.get(next) : null;
            if (layer === null) {
                // 后面紧跟的也是空章，就往前找最近的正常章节
                for (let j = at - 1; j >= 0 && layer === null; j--) if (lines[j] && chapLayer.has(lines[j])) layer = chapLayer.get(lines[j]);
            }
            const before = [];
            for (let j = at - 1; j >= 0 && before.length < 4; j--) if (lines[j]) before.unshift(lines[j].length > 120 ? lines[j].slice(0, 120) + '…' : lines[j]);
            return { title, layer, before: before.join('\n'), after: body.join('\n').slice(0, 200), next };
        });
    }

    const API = {
        DEFAULT_KEYWORDS,
        DEFAULT_TOXIC,
        DEFAULT_TEMPLATES,
        layerText,
        countOf,
        guessNames,
        parseNameList,
        mergeScanNames,
        parseWordList,
        nameCounts,
        analyze,
        normalizePlan,
        layerPlan,
        setLayerPlan,
        hasRewritePlan,
        hashText,
        buildScanPrompt,
        parseScanResponse,
        scanNotChinese,
        estimateScanCost,
        runPool,
        mapLines,
        plotDigest,
        buildSuggestPrompt,
        settledText,
        buildOverallPrompt,
        mapLinesFit,
        MAP_PROMPT_CHARS,
        parseOverallResponse,
        pointKey,
        bumpPlanGen,
        clearAllInstructions,
        stripOldAdopted,
        adoptPoint,
        composeFeedback,
        diffPoints,
        parseSuggestResponse,
        buildOutlinePrompt,
        parseOutlineResponse,
        conflictHints,
        voteHero,
        searchRegex,
        searchLayers,
        searchPlan,
        chapterIndex,
        locateEmptyChapters,
    };
    root.NovelImporterPlotMap = API;
})(typeof window !== 'undefined' ? window : globalThis);
