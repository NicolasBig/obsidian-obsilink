// Obsilink checks: NODE_PATH=tests/node_modules node tests/test.js
const assert = require('assert');
const Plug = require(process.env.OBSLINK_MAIN || require('path').join(__dirname, '..', 'main.js'));
const files = new Map();               // chemin -> Buffer
const app = {
  fileManager: { getAvailablePathForAttachment: async (name, src) => {
    const dir = 'assets/note'; const dot = name.lastIndexOf('.');
    let p = `${dir}/${name}`; for (let i = 1; files.has(p); i++) p = `${dir}/${name.slice(0, dot)} ${i}${name.slice(dot)}`;
    return p; } },
  vault: {
    getAbstractFileByPath: (p) => files.has(p) || p === 'assets/note' ? { path: p } : null,
    createFolder: async () => {},
    createBinary: async (p, ab) => { if (files.has(p)) throw new Error('exists'); files.set(p, Buffer.from(ab)); return { path: p }; },
    readBinary: async (f) => { const b = files.get(f.path); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
  },
};
(async () => {
  const pl = new Plug(app); pl.settings = { useAttachmentFolder: true, thumbSubfolder: '' };
  const note = { path: 'note.md', parent: { path: '/' } };
  const a = await pl.saveThumb(note, 'fig.thumb.webp', Buffer.from('AAA'));
  const b = await pl.saveThumb(note, 'fig.thumb.webp', Buffer.from('AAA'));
  assert.strictEqual(b.path, a.path, 'redépôt du même fichier : la vignette doit être réutilisée');
  const c = await pl.saveThumb(note, 'fig.thumb.webp', Buffer.from('BBB'));
  assert.notStrictEqual(c.path, a.path, 'contenu différent : nouvelle vignette');
  assert.strictEqual(files.size, 2);

  // Partage déjà jugé injoignable dans ce lot : pas de nouvelle tentative de montage
  const { resolveLink, shareKey } = Plug._internals;
  const url = 'obslink://open?id=x&srv=smb://store1/eq_Cadoret/Nicolas_Bigot&rel=a/b.png';
  const t = Date.now();
  const r = await resolveLink(url, false, new Set([shareKey('smb://store1/eq_Cadoret/Nicolas_Bigot')]));
  assert.strictEqual(r.error, 'server_unreachable'); assert.ok(Date.now() - t < 200, 'ne doit pas tenter de monter');

  // Pas d'agrandissement des petites images
  const { makeThumb } = Plug._internals;
  const big = await makeThumb(process.argv[2] || require('path').join(__dirname, 'fixtures', 'small300.png'), 750, 60);
  const sz = big.readUInt16BE(big.indexOf(Buffer.from([0xff, 0xc0])) + 7);
  assert.strictEqual(sz, 300, `vignette de ${sz} px pour une image de 300 px`);
  console.log('PASS: tous les tests passent');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
