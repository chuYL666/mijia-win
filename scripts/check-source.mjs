// Static source/package boundary checks. Does not run application code or tests.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const root = process.cwd(), errors = [];
// 本地工作区不保留 .git（源码通过 REST 推送），此时改用等价的文件系统快照；
// 排除项与 .gitignore 中已忽略的构建产物保持一致。
const IGNORE_DIRS = new Set(['node_modules','.git','dist','target','.workbuddy','output','out','.next','artifacts','release-assets','research','deliverables','.tools','.cache','__pycache__','test-results','playwright-report']);
const IGNORE_PATHS = ['website/demo/desktop','website/public/demo','src-tauri/gen','src-tauri/media-decoder','src-tauri/examples'];
const IGNORE_FILE = /(?:^|\/)(?:\.env(?:\.|$)|next-env\.d\.ts$)|(?:\.(?:zip|exe|dll|pdb|log|tsbuildinfo|pfx|p12|key|pem|dpapi|apk|mp4|mobileprovision)$)/i;
function walkFiles(dir, prefix, out){
  for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { if (!IGNORE_DIRS.has(entry.name)) walkFiles(path.join(dir,entry.name), rel, out); continue; }
    if (!entry.isFile() || IGNORE_PATHS.some(p=>rel===p||rel.startsWith(p+'/')) || IGNORE_FILE.test(rel)) continue;
    out.push(rel);
  }
}
const hasGit = (()=>{try{execFileSync('git',['rev-parse','--git-dir'],{encoding:'utf8',stdio:['ignore','pipe','ignore']});return true;}catch{return false;}})();
const listed = args => hasGit
  ? execFileSync('git', ['ls-files', '-z', ...args], {encoding: 'utf8', maxBuffer: 20_000_000}).split('\0').filter(Boolean)
  : (args.includes('--deleted') ? [] : (()=>{const out=[];walkFiles(root,'',out);return out;})());
// The distributable worktree excludes intentional deletions before Git staging.
// References to a deleted module or fixture are still checked below.
const deleted = new Set(listed(['--deleted']));
const names = [...new Set([...listed(['--cached']), ...listed(['--others', '--exclude-standard'])])].filter(name=>!deleted.has(name));
const fail = (name, reason) => errors.push(`${name}: ${reason}`);
const websiteSnapshot = path.join(root, 'website', 'demo', 'desktop');
const resolveReference = (name, reference) => {
  const clean = reference.split(/[?#]/)[0];
  if (!clean.startsWith('.')) return;
  let base = path.resolve(path.dirname(name), clean);
  // The website builds this snapshot from project sources. Validate imports
  // against their originals even in a checkout that has yet to build the site.
  if (base.startsWith(websiteSnapshot + path.sep)) base = path.join(root, path.relative(websiteSnapshot, base));
  if (!['', '.ts', '.tsx', '.js', '.mjs', '.json', '.css', '/index.ts'].some(ext => fs.existsSync(base + ext))) fail(name, `missing reference ${clean}`);
};
for (const name of names) {
  if (!fs.existsSync(name)) { fail(name, 'tracked file is missing'); continue; }
  if (fs.lstatSync(name).isSymbolicLink()) { fail(name, 'source symlinks are not distributed'); continue; }
  if (/^(?:research|deliverables|\.tools|dist|node_modules|artifacts|release-assets)\//.test(name) || /^src-tauri\/(?:target|examples)\//.test(name)) fail(name, 'private/generated material in source set');
  if (/\.(?:apk|mp4|pfx|p12|key|pem|dpapi|mobileprovision|log)$/i.test(name) || /(?:^|\/)\.env(?:\.|$)/.test(name)) fail(name, 'private/exported file type in source set');
  if (fs.statSync(name).size > 50 * 1024 * 1024) fail(name, 'file exceeds the source size budget');
  if (!/\.(?:ts|rs|mjs|cjs|json|md|toml|yml|yaml|css|html|txt)$/.test(name) && !['README.md','LICENSE'].includes(name)) continue;
  const text = fs.readFileSync(name, 'utf8');
  if (/(?:gh[pousr]_[A-Za-z0-9]{25,}|github_pat_[A-Za-z0-9_]{30,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/.test(text)) fail(name, 'credential/private-key pattern; value omitted');
  if (/[A-Za-z]:[\\/](?:Users|agent)[\\/](?!Public[\\/])/.test(text)) fail(name, 'personal absolute path; value omitted');
  if (/\.(?:ts|mjs|cjs)$/.test(name)) {
    for (const match of text.matchAll(/\b(?:from\s*|import\s*\(?\s*)['"](\.[^'"\n]+)['"]/g)) resolveReference(name, match[1]);
  }
  if (/\.rs$/.test(name)) for (const match of text.matchAll(/include_(?:str|bytes)!\(\s*"([^"]+)"/g)) {
    if (!fs.existsSync(path.resolve(path.dirname(name), match[1]))) fail(name, `missing Rust fixture ${match[1]}`);
  }
  if (/\.css$/.test(name)) for (const match of text.matchAll(/url\(\s*['"]?(\.[^'"\)]+)['"]?\s*\)/g)) resolveReference(name, match[1]);
  if (/\.md$/.test(name)) for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const link = match[1].split('#')[0];
    if (!link || /^[a-z]+:|^\//i.test(link)) continue;
    if (!fs.existsSync(path.resolve(path.dirname(name), decodeURIComponent(link)))) fail(name, `missing documentation link ${link}`);
  }
}
const assetRoot = 'src/assets/mijia';
const manifest = JSON.parse(fs.readFileSync(`${assetRoot}/library-manifest.json`, 'utf8'));
const rows = new Map(manifest.images.map(row => [row.file, row]));
const bindings = JSON.parse(fs.readFileSync(`${assetRoot}/bindings.json`, 'utf8')).bindings;
for (const row of [...rows.values(), ...Object.values(bindings)]) {
  const name = `${assetRoot}/${row.file}`;
  if (!fs.existsSync(name)) fail(name, 'missing bound image');
  else if (createHash('sha256').update(fs.readFileSync(name)).digest('hex') !== row.sha256) fail(name, 'image differs from provenance hash');
}
if (!names.length) throw Error('No Git source files found.');
if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
else console.log(JSON.stringify({files: names.length, boundAssets: Object.keys(bindings).length, provenanceFiles: rows.size, scope: 'static files only; no tests/UI/devices executed'}));
