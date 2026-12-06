import { describe, it, expect } from "vitest";
import zlib from "node:zlib";
import { parse3mfTriangles } from "../src/lib/server/threeMfParse";
// @ts-expect-error JS client parser (no types)
import { read3mfFile } from "../public/threeMfLoader.js";

// 3MF minimal : un ZIP (deflate) avec un seul 3D/3dmodel.model.
function zip(name: string, data: Buffer): Buffer {
  const comp = zlib.deflateRawSync(data);
  const crc = zlib.crc32(data);
  const nm = Buffer.from(name);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
  lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(nm.length, 28);
  const body = Buffer.concat([lh, nm, comp]);
  const cdFull = Buffer.concat([cd, nm]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdFull.length, 12); eocd.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, cdFull, eocd]);
}

// Grille de n*n quads (2n² triangles), sommets NON dedupliques (3 par triangle, comme un export brut).
function gridModel(n: number, transform: string): { xml: string; tris: number } {
  const verts: string[] = [];
  const tris: string[] = [];
  const v = (x: number, y: number) => { verts.push(`<vertex x="${x}" y="${y}" z="${(x + y) * 0.01}"/>`); return verts.length - 1; };
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const a = v(i, j), b = v(i + 1, j), c = v(i + 1, j + 1);
    tris.push(`<triangle v1="${a}" v2="${b}" v3="${c}"/>`);
    const d = v(i, j), e = v(i + 1, j + 1), f = v(i, j + 1);
    tris.push(`<triangle v1="${d}" v2="${e}" v3="${f}"/>`);
  }
  const xml = `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">` +
    `<resources><object id="1" type="model"><mesh><vertices>${verts.join("")}</vertices><triangles>${tris.join("")}</triangles></mesh></object></resources>` +
    `<build><item objectid="1" transform="${transform}"/></build></model>`;
  return { xml, tris: tris.length };
}

describe("chargement 3MF", () => {
  const { xml, tris } = gridModel(150, "1 0 0 0 -1 0 0 0 -1 125 105 21"); // 45 000 triangles, item flip 180 deg
  const file = zip("3D/3dmodel.model", Buffer.from(xml));

  it("serveur : meme geometrie que l'attendu, en temps borne", () => {
    const t = performance.now();
    const pos = parse3mfTriangles(file);
    const ms = performance.now() - t;
    expect(pos.length).toBe(tris * 9);
    // premier sommet (0,0,0) -> transform item : (125, 105, 21)
    expect([pos[0], pos[1], pos[2]]).toEqual([125, 105, 21]);
    expect(ms).toBeLessThan(2000);
  });

  it("client : memes triangles que le serveur, en temps borne", async () => {
    const t = performance.now();
    const res = await read3mfFile(new Uint8Array(file).buffer.slice(file.byteOffset, file.byteOffset + file.length));
    const ms = performance.now() - t;
    const arr: Float32Array = res.meshes[0].attributes.position.array;
    const idx: ArrayLike<number> = res.meshes[0].index.array;
    expect(idx.length / 3).toBe(tris);
    const server = parse3mfTriangles(file);
    // memes positions (apres indexation) triangle par triangle
    for (const k of [0, 1, 777, tris - 1]) {
      for (let c = 0; c < 9; c++) {
        const vi = idx[k * 3 + Math.floor(c / 3)];
        expect(arr[vi * 3 + (c % 3)]).toBeCloseTo(server[k * 9 + c], 4);
      }
    }
    expect(ms).toBeLessThan(2000);
  });
});
