import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { test } from 'node:test'
import { buildExport } from '../src/lib/exporter.ts'
import { encodePNG } from '../src/lib/png.ts'
import { createZip } from '../src/lib/zip.ts'

// ---- minimal stand-ins for HeroForge's RenderKit classes (column-major, like three.js) ----
class Matrix4 {
  elements = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  copy(m: Matrix4) {
    this.elements = [...m.elements]
    return this
  }
  multiply(m: Matrix4) {
    const a = this.elements
    const b = m.elements
    const out = new Array(16).fill(0)
    for (let c = 0; c < 4; c++)
      for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]
    this.elements = out
    return this
  }
}
class Vec3 {
  x: number
  y: number
  z: number
  constructor(x: number, y: number, z: number) {
    this.x = x
    this.y = y
    this.z = z
  }
  clone() {
    return new Vec3(this.x, this.y, this.z)
  }
  copy(v: Vec3) {
    this.x = v.x
    this.y = v.y
    this.z = v.z
    return this
  }
  applyMatrix4(m: Matrix4) {
    const e = m.elements
    const { x, y, z } = this
    this.x = e[0] * x + e[4] * y + e[8] * z + e[12]
    this.y = e[1] * x + e[5] * y + e[9] * z + e[13]
    this.z = e[2] * x + e[6] * y + e[10] * z + e[14]
    return this
  }
  addScaledVector(v: Vec3, s: number) {
    this.x += v.x * s
    this.y += v.y * s
    this.z += v.z * s
    return this
  }
  divideScalar(s: number) {
    this.x /= s
    this.y /= s
    this.z /= s
    return this
  }
}

const attr = (data: number[], size: number) => ({
  count: data.length / size,
  itemSize: size,
  array: data,
  getX: (i: number) => data[i * size],
  getY: (i: number) => data[i * size + 1],
  getZ: (i: number) => data[i * size + 2],
  getW: (i: number) => data[i * size + 3],
})

function mesh(name: string, verts: number[], uvs: number[], index: number[], material: unknown = {}) {
  return {
    isMesh: true,
    isSkinnedMesh: false,
    visible: true,
    name,
    material,
    geometry: { type: 'BufferGeometry', attributes: { position: attr(verts, 3), uv: attr(uvs, 2) }, index: { array: index } },
    matrixWorld: new Matrix4(),
    updateMatrixWorld() {},
    children: [],
  }
}

function installScene() {
  const bump = { isTexture: true, image: { width: 2, height: 2, data: new Uint8Array([0, 64, 128, 255]) } }
  const g = globalThis as Record<string, unknown>
  g.RK = { Matrix4, Vec3 }
  g.CK = {
    scene: { updateMatrixWorld() {} },
    activeDisplay: {
      meshes: {
        body: mesh(
          'body',
          [0, 1, 0, 1, 1, 0, 0, 2, 0, 500, 500, 500], // last vertex is garbage
          [0, 0, 1, 0, 0, 1, 1, 1],
          [0, 1, 2, 1, 2, 3], // second triangle uses the garbage vertex
          { uniforms: { bumpMap: { value: bump } } },
        ),
        base: mesh('base_disc', [-1, -0.5, -1, 1, -0.5, -1, 0, 0, 1], [0, 0, 1, 0, 0.5, 1], [0, 1, 2]),
      },
    },
  }
}

test('exports STL per part and finds the bump map', async () => {
  installScene()
  const built = await buildExport({ filename: 'a/b:c', scale: 10, separateBase: true, includeTextures: true })
  const names = built.files.map((f) => f.name).sort()
  assert.deepEqual(names, [
    'a_b_c-base.stl',
    'a_b_c-character.stl',
    'a_b_c.mtl',
    'a_b_c.obj',
    'textures/bump-1.png',
    'textures/manifest.json',
  ])
  assert.equal(built.triangles, 2) // garbage triangle dropped
  assert.equal(built.textures, 1)
  assert.ok(built.warnings.some((w) => w.includes('invalid coordinates')))

  const mtl = new TextDecoder().decode(built.files.find((f) => f.name.endsWith('.mtl'))?.data)
  assert.match(mtl, /map_Bump textures\/bump-1\.png/)
  const obj = new TextDecoder().decode(built.files.find((f) => f.name.endsWith('.obj'))?.data)
  assert.match(obj, /^vt 0 0$/m)
})

test('character and base share one ground plane', async () => {
  installScene()
  const built = await buildExport({ includeTextures: false, separateBase: true })
  const minZ = (name: string) => {
    const data = built.files.find((f) => f.name.endsWith(name))?.data as Uint8Array
    const view = new DataView(data.buffer, data.byteOffset)
    let min = Number.POSITIVE_INFINITY
    const n = view.getUint32(80, true)
    for (let t = 0; t < n; t++)
      for (let v = 0; v < 3; v++) min = Math.min(min, view.getFloat32(84 + t * 50 + 12 + v * 12 + 8, true))
    return min
  }
  assert.ok(Math.abs(minZ('-base.stl') - 2.5) < 1e-4, 'lowest point sits at the ground offset')
  assert.ok(minZ('-character.stl') > minZ('-base.stl'), 'character stays above the base')
})

test('rejects a bad scale', async () => {
  installScene()
  await assert.rejects(buildExport({ scale: 0 }), /Scale/)
  await assert.rejects(buildExport({ scale: Number.NaN }), /Scale/)
})

test('PNG encoder output decodes back to the same pixels', async () => {
  const rgba = Uint8Array.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 9, 9, 128])
  const png = await encodePNG(2, 2, rgba)
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const view = new DataView(png.buffer, png.byteOffset)
  const idatLen = view.getUint32(33)
  const raw = inflateSync(png.subarray(41, 41 + idatLen))
  assert.equal(raw.length, 2 * (1 + 8))
  assert.deepEqual([...raw.subarray(1, 9)], [...rgba.subarray(0, 8)])
})

test('ZIP is valid and round-trips (stored and deflated)', async () => {
  const text = new TextEncoder().encode('hello zip '.repeat(500))
  const zip = await createZip([
    { name: 'plain.bin', data: Uint8Array.from([1, 2, 3, 4]) },
    { name: 'dir/ünï.txt', data: text, compress: true },
  ])
  const file = join(mkdtempSync(join(tmpdir(), 'hfe-')), 'out.zip')
  writeFileSync(file, new Uint8Array(await zip.arrayBuffer()))
  execFileSync('unzip', ['-tq', file])
  const out = execFileSync('unzip', ['-p', file, 'dir/ünï.txt'])
  assert.equal(out.toString(), 'hello zip '.repeat(500))
})
