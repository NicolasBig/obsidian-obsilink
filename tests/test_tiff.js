// TIFF decoder vs numpy reference values: NODE_PATH=tests/node_modules node tests/test_tiff.js
const assert = require('assert');
const fs = require('fs');
const { tiffOpen } = require(process.env.OBSLINK_MAIN || require('path').join(__dirname, '..', 'main.js'))._internals;
process.chdir(require('path').join(__dirname, 'fixtures'));
const npy = (f) => { const b = fs.readFileSync(f); const hl = b.readUInt16LE(8); const h = b.toString('latin1', 10, 10 + hl);
  const shape = h.match(/\(([^)]*)\)/)[1].split(',').filter((x) => x.trim()).map(Number); const d = h.match(/'descr': '([^']+)'/)[1];
  const off = 10 + hl, body = b.subarray(off); const T = d.includes('u2') ? Uint16Array : Uint8Array;
  return { shape, v: new T(body.buffer.slice(body.byteOffset, body.byteOffset + body.length)) }; };
const eq = (a, b, msg) => { assert.strictEqual(a.length, b.length, msg + ' longueur'); for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 1e-3) assert.fail(`${msg}: pixel ${i} ${a[i]} ≠ ${b[i]}`); };
(async () => {
  const a16 = npy('a16.npy'), a8 = npy('a8.npy'), rgb = npy('rgb.npy'), st = npy('st.npy');
  for (const f of ['t16_raw.tif', 't16_lzw.tif', 't16_zip.tif']) { const t = await tiffOpen(f); eq((await t.readPage(0)).v, a16.v, f); await t.close(); }
  { const t = await tiffOpen('t8_pack.tif'); eq((await t.readPage(0)).v, a8.v, 'packbits'); await t.close(); }
  { const t = await tiffOpen('trgb_lzw.tif'); const p = await t.readPage(0); assert.strictEqual(p.spp, 3); eq(p.v, rgb.v, 'rgb lzw'); await t.close(); }
  { const t = await tiffOpen('tmulti.tif'); assert.strictEqual(t.pages.length, 4); eq((await t.readPage(3)).v, a16.v.map((x) => x + 30), 'multipage p4'); await t.close(); }
  const plane = (T, Z, C) => { const [, nz, nc, h, w] = st.shape; const o = (((T * nz + Z) * nc) + C) * h * w; return st.v.subarray(o, o + h * w); };
  { const t = await tiffOpen('ij_hyper.tif'); assert.deepStrictEqual(t.dims, { C: 2, Z: 3, T: 2 });
    for (let i = 0; i < 12; i++) eq((await t.readPage(i)).v, plane(Math.floor(i / 6), Math.floor(i / 2) % 3, i % 2), 'hyperstack ' + i); await t.close(); }
  { const t = await tiffOpen('pred_lzw.tif'); eq((await t.readPage(0)).v, plane(0, 0, 0), 'lzw+predictor'); await t.close(); }
  { const t = await tiffOpen('pred_zip_be.tif'); eq((await t.readPage(0)).v, plane(0, 0, 1), 'zlib+predictor big-endian'); await t.close(); }
  { const t = await tiffOpen('f32.tif'); const p = await t.readPage(0); const ref = plane(0, 1, 0); eq(p.v, Float32Array.from(ref, (x) => Math.fround(x / 7)), 'float32'); await t.close(); }
  console.log('PASS: décodage TIFF conforme sur tous les cas');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
