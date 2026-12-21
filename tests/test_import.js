// Direct import and mixed drops: NODE_PATH=tests/node_modules node tests/test_import.js
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const Plug = require(process.env.OBSLINK_MAIN || require('path').join(__dirname, '..', 'main.js'));
const files = new Map(); let note = '<!--x-->';
const app = {
  workspace: { getLeavesOfType: () => [] },
  fileManager: {
    getAvailablePathForAttachment: async (name) => `assets/${name}`,
    generateMarkdownLink: (tf) => `[[${path.basename(tf.path)}]]`,
  },
  vault: {
    getAbstractFileByPath: (p) => (files.has(p) || p === 'assets' ? { path: p } : null),
    createFolder: async () => {},
    createBinary: async (p, ab) => { files.set(p, Buffer.from(ab)); return { path: p }; },
    process: async (f, fn) => { note = fn(note); },
  },
};
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsl-'));
  fs.writeFileSync(path.join(dir, 'gel.png'), 'PNGDATA'); fs.writeFileSync(path.join(dir, 'plan.xlsx'), 'XL');
  const pl = new Plug(app); pl.settings = { askOnDrop: true, handleLocal: false };
  pl.vaultRoot = () => '/Volumes/Vault';
  assert.strictEqual(pl.shouldHandle(path.join(dir, 'gel.png')), true, 'fichier local hors coffre : question posée');
  assert.strictEqual(pl.shouldHandle('/Volumes/Vault/a.png'), false, 'fichier du coffre : comportement normal');
  let inserted = '';
  const editor = { replaceRange: (t) => { inserted = t; note = t; } };
  await pl.importFiles([path.join(dir, 'gel.png'), path.join(dir, 'plan.xlsx')], editor, { path: 'n.md' }, { line: 0, ch: 0 });
  assert.strictEqual(files.get('assets/gel.png').toString(), 'PNGDATA', 'contenu copié');
  assert.strictEqual(note, '![[gel.png]]\n[[plan.xlsx]]\n', `note obtenue : ${JSON.stringify(note)}`);
  // Dépôt mixte : ordre conservé, fichier ignoré absent (linkOne simulé pour ne pas écrire dans links.db)
  pl.linkOne = async (n, p) => `LINK ${path.basename(p)}`;
  note = '';
  await pl.processDrop([{ p: path.join(dir, 'plan.xlsx'), mode: 'link' }, { p: path.join(dir, 'x.txt'), mode: 'skip' },
    { p: path.join(dir, 'gel.png'), mode: 'import' }], editor, { path: 'n.md' }, { line: 0, ch: 0 });
  assert.strictEqual(note, 'LINK plan.xlsx\n![[gel.png]]\n', `dépôt mixte : ${JSON.stringify(note)}`);
  console.log('PASS: import direct et dépôt mixte conformes');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
