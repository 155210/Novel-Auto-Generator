/**
 * 酒馆服务端插件：小说导入改写的「导出文件夹」
 *
 * 浏览器（尤其是柏宝阁这类内嵌网页、手机浏览器）不能直接往指定文件夹写文件，
 * 酒馆在本机（比如 Termux）跑的时候，由酒馆后台代写：主文件夹/小说名/文件名。
 *
 * 安装：把这个文件放到 SillyTavern/plugins/novel-export/index.mjs，
 *       config.yaml 里 enableServerPlugins: true，重启酒馆。
 * 只写 .json / .jsonl / .txt，文件夹名和文件名里的路径符号会被换掉，不会写到小说文件夹外面。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VERSION = 1;
const ALLOWED_EXT = new Set(['.json', '.jsonl', '.txt']);

function defaultRoot() {
    const sd = '/storage/emulated/0';
    try {
        fs.accessSync(sd, fs.constants.W_OK);
        return path.join(sd, 'Download', '小说导出');
    } catch (e) {
        return path.join(os.homedir(), '小说导出');
    }
}

/** 主文件夹：支持 ~ 开头；只认绝对路径 */
function resolveRoot(root) {
    let r = String(root || '').trim();
    if (!r) throw new Error('主文件夹没填');
    if (r === '~' || r.startsWith('~/')) r = path.join(os.homedir(), r.slice(1));
    if (!path.isAbsolute(r)) throw new Error(`主文件夹要写完整路径（以 / 或 ~/ 开头）：${r}`);
    return path.resolve(r);
}

/** 一段名字：去掉路径符号和系统不让用的字符，不能是 . 或 .. */
function safePart(s, fallback) {
    const v = String(s || '')
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
        .replace(/^[. ]+|[. ]+$/g, '')
        .trim()
        .slice(0, 150);
    return v || fallback;
}

function checkWritable(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.nim-probe-${process.pid}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
}

export async function init(router) {
    router.get('/ping', (req, res) => {
        res.json({ ok: true, version: VERSION, defaultRoot: defaultRoot() });
    });

    router.post('/check', (req, res) => {
        try {
            const root = resolveRoot(req.body && req.body.root);
            checkWritable(root);
            res.json({ ok: true, root });
        } catch (e) {
            res.status(400).json({ ok: false, error: hint(e) });
        }
    });

    router.post('/save', (req, res) => {
        try {
            const b = req.body || {};
            const root = resolveRoot(b.root);
            const name = safePart(b.name, 'export.txt');
            if (!ALLOWED_EXT.has(path.extname(name).toLowerCase())) throw new Error(`只能存 .json / .jsonl / .txt：${name}`);
            if (typeof b.content !== 'string') throw new Error('没有内容');
            const dir = path.join(root, safePart(b.folder, '小说'));
            const file = path.join(dir, name);
            if (path.dirname(file) !== dir || !dir.startsWith(root + path.sep)) throw new Error('路径不对');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(file, b.content, 'utf8');
            res.json({ ok: true, path: file });
        } catch (e) {
            res.status(400).json({ ok: false, error: hint(e) });
        }
    });
}

/** Termux 没授权存储时给个能照着做的提示 */
function hint(e) {
    const msg = e && e.message ? e.message : String(e);
    if (e && (e.code === 'EACCES' || e.code === 'EPERM') && /storage|sdcard/.test(msg)) return `${msg}（Termux 里先运行 termux-setup-storage 并允许存储权限，再重启酒馆）`;
    return msg;
}

export async function exit() {}

export const info = { id: 'novel-export', name: '小说导入改写-导出文件夹', description: '把小说导入改写的导出文件写进 主文件夹/小说名/' };
