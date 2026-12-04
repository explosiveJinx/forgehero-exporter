/**
 * HeroForge Character Exporter
 *
 * Exports the currently displayed HeroForge 3D character as STL files and, optionally, as an OBJ with
 * UV coordinates plus the textures (bump / normal / colour maps) the miniature is wrapped in.
 * Base/pedestal meshes can be split from the character. Multi-file exports are bundled as a ZIP.
 */

import { createZip } from './zip.ts'
import { discoverTextures, extractTexture, type FoundTexture } from './textures.ts'
import type { BufferAttribute, BufferGeometry, ExportFile, Matrix4, Mesh, MeshEntry, Skeleton, Vec3 } from './types.ts'

// ============================================================
// Globals provided by the HeroForge page
// ============================================================

declare const CK: {
  activeDisplay: {
    meshes: Record<string, Mesh>
  }
  scene: {
    updateMatrixWorld(force: boolean): void
  }
}

declare const RK: {
  Matrix4: new () => Matrix4
  Vec3: new (x: number, y: number, z: number) => Vec3
}

// ============================================================
// Public types
// ============================================================

export interface ExportOptions {
  /** Base name for the downloaded file(s). Illegal filename characters are replaced. */
  filename?: string
  /** Scale factor applied to HeroForge units (default 10, which matches the official STL size). */
  scale?: number
  /** Export base and character as separate STL files (default true). */
  separateBase?: boolean
  /** Also export an OBJ (with UVs), an MTL and every texture that can be read (default true). */
  includeTextures?: boolean
  /** Called with short status messages while the export runs. */
  onProgress?: (message: string) => void
}

export interface BuiltExport {
  filename: string
  files: ExportFile[]
  triangles: number
  textures: number
  warnings: string[]
}

export interface CollectedMeshes {
  characterMeshes: MeshEntry[]
  baseMeshes: MeshEntry[]
}

interface MeshData {
  entry: MeshEntry
  name: string
  /** xyz triplets, in world space (converted to print space by `transformAll`). */
  positions: Float32Array
  /** Triangle vertex indices, with invalid triangles already removed. */
  indices: Uint32Array
  /** uv pairs, one per vertex, or null when the mesh has none. */
  uvs: Float32Array | null
}

/** Height (mm at scale 10) the model is lifted above the build plane. */
const GROUND_OFFSET = 2.5
/** Vertices further than this from the origin (in HeroForge units) are treated as garbage. */
const MAX_COORD = 100

// ============================================================
// Skinning
// ============================================================

/**
 * Decode HeroForge skin weight encoding
 * From shader: abs(mod(weight + 1.0, 2.0) - 1.0)
 */
function decodeWeight(encodedWeight: number): number {
  const mod = (n: number, m: number): number => ((n % m) + m) % m
  return Math.abs(mod(encodedWeight + 1, 2) - 1)
}

/**
 * Get bone matrix - computes skinMatrix (bone.matrixWorld * boneInverse)
 */
function getBoneMatrix(skeleton: Skeleton, boneIndex: number): Matrix4 {
  const tempMatrix = new RK.Matrix4()

  const maxBoneIndex = skeleton.bones ? skeleton.bones.length - 1 : -1
  if (boneIndex < 0 || boneIndex > maxBoneIndex) {
    return tempMatrix
  }

  const bone = skeleton.bones[boneIndex]
  const boneInverse = skeleton.boneInverses ? skeleton.boneInverses[boneIndex] : null

  if (bone && boneInverse) {
    const boneWorld = bone.matrixWorld || (bone.getMatrixWorld ? bone.getMatrixWorld() : null)
    if (boneWorld) {
      tempMatrix.copy(boneWorld)
      tempMatrix.multiply(boneInverse)
      return tempMatrix
    }
  }

  return tempMatrix
}

/**
 * Check if a matrix is identity (or close to it)
 */
function isIdentityMatrix(matrix: Matrix4 | undefined): boolean {
  if (!matrix) return true
  const e = matrix.elements
  const epsilon = 0.0001
  for (let i = 0; i < 16; i++) {
    const expected = i % 5 === 0 ? 1 : 0
    if (Math.abs(e[i] - expected) >= epsilon) return false
  }
  return true
}

/**
 * Apply skinning to a vertex with a custom position (for morph targets)
 */
function skinVertexWithPosition(mesh: Mesh, vertexIndex: number, x: number, y: number, z: number): Vec3 {
  const geometry = mesh.geometry
  const skeleton = mesh.skeleton
  const position = new RK.Vec3(x, y, z)

  const skinAttrs: BufferAttribute[] = []
  for (let i = 0; i < 4; i++) {
    const attr = geometry.attributes[`skin${i}`]
    if (attr) {
      skinAttrs.push(attr)
    }
  }

  if (skinAttrs.length === 0 || !skeleton) {
    position.applyMatrix4(mesh.matrixWorld)
    return position
  }

  const bindIsIdentity = isIdentityMatrix(mesh.bindMatrix)

  const skinVert = position.clone()
  if (!bindIsIdentity && mesh.bindMatrix) {
    skinVert.applyMatrix4(mesh.bindMatrix)
  }

  const skinned = new RK.Vec3(0, 0, 0)
  let skinSum = 0

  for (const skinAttr of skinAttrs) {
    const boneIdx0 = Math.floor(skinAttr.getX(vertexIndex))
    const weight0 = decodeWeight(skinAttr.getY(vertexIndex))
    const boneIdx1 = Math.floor(skinAttr.getZ(vertexIndex))
    const weight1 = decodeWeight(skinAttr.getW(vertexIndex))

    if (weight0 > 0.0001) {
      const boneMatrix = getBoneMatrix(skeleton, boneIdx0)
      const transformed = skinVert.clone()
      transformed.applyMatrix4(boneMatrix)
      skinned.addScaledVector(transformed, weight0)
      skinSum += weight0
    }

    if (weight1 > 0.0001) {
      const boneMatrix = getBoneMatrix(skeleton, boneIdx1)
      const transformed = skinVert.clone()
      transformed.applyMatrix4(boneMatrix)
      skinned.addScaledVector(transformed, weight1)
      skinSum += weight1
    }
  }

  if (skinSum > 0.0001) {
    skinned.divideScalar(skinSum)
  } else {
    skinned.copy(skinVert)
  }

  if (!bindIsIdentity && mesh.bindMatrixInverse) {
    skinned.applyMatrix4(mesh.bindMatrixInverse)
  }

  return skinned
}

// ============================================================
// Mesh selection
// ============================================================

/**
 * Check if a slot/mesh name indicates it's part of the base/pedestal
 */
function isBaseMesh(slotName: string | undefined, meshName: string | undefined): boolean {
  const lowerSlot = (slotName || '').toLowerCase()
  const lowerName = (meshName || '').toLowerCase()

  return (
    lowerSlot.startsWith('base') ||
    lowerName.startsWith('base') ||
    lowerSlot.includes('pedestal') ||
    lowerName.includes('pedestal')
  )
}

const EXCLUDED_NAME_PARTS = ['ground', 'floor', 'plane', 'shadow', 'reflector']

/**
 * Check if a mesh should be included in export
 */
function shouldIncludeMesh(mesh: Mesh, slotName: string | undefined): boolean {
  if (!mesh || !mesh.geometry) return false
  if (!mesh.visible) return false
  if (slotName?.startsWith('_')) return false
  if (mesh.name === 'facePads' || mesh.name === '_debugPass') return false

  const posAttr = mesh.geometry.attributes.position
  if (!posAttr || posAttr.count < 3) return false

  if (mesh.geometry.type === 'PlaneBufferGeometry' || mesh.geometry.type === 'PlaneGeometry') {
    return false
  }

  const lowerName = (mesh.name || '').toLowerCase()
  const lowerSlot = (slotName || '').toLowerCase()
  return !EXCLUDED_NAME_PARTS.some((part) => lowerName.includes(part) || lowerSlot.includes(part))
}

/**
 * Collect all visible meshes, separated into character and base meshes
 */
export function collectMeshes(): CollectedMeshes {
  const characterMeshes: MeshEntry[] = []
  const baseMeshes: MeshEntry[] = []
  const display = CK.activeDisplay

  if (!display || !display.meshes) {
    console.error('No active display found.')
    return { characterMeshes, baseMeshes }
  }

  function collectRecursive(object: Mesh, slot: string): void {
    if (!object) return
    if ((object.isMesh || object.isSkinnedMesh) && shouldIncludeMesh(object, slot)) {
      const entry = { mesh: object, slot }
      if (isBaseMesh(slot, object.name)) {
        baseMeshes.push(entry)
      } else {
        characterMeshes.push(entry)
      }
    }
    if (object.children) {
      for (const child of object.children) {
        if (child.name !== 'facePads' && child.name !== '_debugPass') {
          collectRecursive(child, slot)
        }
      }
    }
  }

  for (const [slot, mesh] of Object.entries(display.meshes)) {
    if (!mesh || slot.startsWith('_')) continue
    collectRecursive(mesh, slot)
  }

  console.log(`Collected ${characterMeshes.length} character meshes, ${baseMeshes.length} base meshes`)
  return { characterMeshes, baseMeshes }
}

// ============================================================
// Geometry extraction
// ============================================================

/**
 * Extract posed (morphed + skinned) vertex positions from a mesh, in world space.
 */
function extractPositions(mesh: Mesh): Float32Array {
  const geometry = mesh.geometry
  const positionAttr = geometry.attributes.position
  const count = positionAttr.count

  mesh.updateMatrixWorld(true)
  if (mesh.skeleton) {
    if (mesh.skeleton.bones) {
      for (const bone of mesh.skeleton.bones) {
        if (bone) bone.updateMatrixWorld(true)
      }
    }
    if (mesh.skeleton.update) {
      mesh.skeleton.update()
    }
  }

  const morphPositions = geometry.morphAttributes?.position
  const hasMorphTargets = !!morphPositions && morphPositions.length > 0
  const morphInfluences = mesh.morphTargetInfluences || []
  const isSkinnedMesh = mesh.isSkinnedMesh && mesh.skeleton && geometry.attributes.skin0

  const positions = new Float32Array(count * 3)

  for (let i = 0; i < count; i++) {
    let baseX = positionAttr.getX(i)
    let baseY = positionAttr.getY(i)
    let baseZ = positionAttr.getZ(i)

    if (hasMorphTargets && morphPositions) {
      for (let m = 0; m < morphPositions.length; m++) {
        const influence = morphInfluences[m] || 0
        if (influence > 0.0001) {
          const morphAttr = morphPositions[m]
          baseX += morphAttr.getX(i) * influence
          baseY += morphAttr.getY(i) * influence
          baseZ += morphAttr.getZ(i) * influence
        }
      }
    }

    let vertex: Vec3
    if (isSkinnedMesh) {
      vertex = skinVertexWithPosition(mesh, i, baseX, baseY, baseZ)
    } else {
      vertex = new RK.Vec3(baseX, baseY, baseZ)
      vertex.applyMatrix4(mesh.matrixWorld)
    }

    positions[i * 3] = vertex.x
    positions[i * 3 + 1] = vertex.y
    positions[i * 3 + 2] = vertex.z
  }

  return positions
}

/** Find the UV attribute, whatever this build of HeroForge calls it. */
function findUVAttribute(geometry: BufferGeometry): BufferAttribute | null {
  const attrs = geometry.attributes
  if (attrs.uv) return attrs.uv
  for (const [name, attr] of Object.entries(attrs)) {
    if (attr && /^(uv|texcoord)/i.test(name)) return attr
  }
  return null
}

function buildMeshData(entry: MeshEntry, index: number, warnings: string[]): MeshData | null {
  const { mesh } = entry
  const positions = extractPositions(mesh)
  const vertexCount = positions.length / 3

  const valid = new Uint8Array(vertexCount)
  for (let i = 0; i < vertexCount; i++) {
    const x = positions[i * 3]
    const y = positions[i * 3 + 1]
    const z = positions[i * 3 + 2]
    valid[i] = Math.abs(x) < MAX_COORD && Math.abs(y) < MAX_COORD && Math.abs(z) < MAX_COORD ? 1 : 0
  }

  const source = mesh.geometry.index ? mesh.geometry.index.array : null
  const triangleCount = Math.floor((source ? source.length : vertexCount) / 3)
  const kept = new Uint32Array(triangleCount * 3)
  let n = 0
  let skipped = 0

  for (let t = 0; t < triangleCount; t++) {
    const a = source ? source[t * 3] : t * 3
    const b = source ? source[t * 3 + 1] : t * 3 + 1
    const c = source ? source[t * 3 + 2] : t * 3 + 2
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount || !valid[a] || !valid[b] || !valid[c]) {
      skipped++
      continue
    }
    kept[n++] = a
    kept[n++] = b
    kept[n++] = c
  }

  const label = `${entry.slot}${mesh.name ? `/${mesh.name}` : ''}`
  if (skipped > 0) warnings.push(`${label}: skipped ${skipped} triangles with invalid coordinates`)
  if (n === 0) return null

  let uvs: Float32Array | null = null
  const uvAttr = findUVAttribute(mesh.geometry)
  if (uvAttr && uvAttr.count === vertexCount) {
    uvs = new Float32Array(vertexCount * 2)
    for (let i = 0; i < vertexCount; i++) {
      uvs[i * 2] = uvAttr.getX(i)
      uvs[i * 2 + 1] = uvAttr.getY(i)
    }
  }

  return { entry, name: `${entry.slot}_${index}`, positions, indices: kept.slice(0, n), uvs }
}

function buildAll(entries: MeshEntry[], startIndex: number, warnings: string[]): MeshData[] {
  const out: MeshData[] = []
  entries.forEach((entry, i) => {
    const data = buildMeshData(entry, startIndex + i, warnings)
    if (data) out.push(data)
  })
  return out
}

/**
 * Convert every mesh to print space in place: Z up, scaled, resting on the build plane.
 *
 * One shared transform is used for all meshes so the character and the base keep their relative
 * position when exported as separate files.
 */
function transformAll(meshes: MeshData[], scale: number): void {
  for (const m of meshes) {
    const p = m.positions
    for (let i = 0; i < p.length; i += 3) {
      const y = p[i + 1]
      const z = p[i + 2]
      p[i] = p[i] * scale
      p[i + 1] = -z * scale
      p[i + 2] = y * scale
    }
  }

  // Lowest point of geometry that is actually exported (ignores vertices dropped as invalid).
  let minZ = Number.POSITIVE_INFINITY
  for (const m of meshes) {
    for (let i = 0; i < m.indices.length; i++) {
      minZ = Math.min(minZ, m.positions[m.indices[i] * 3 + 2])
    }
  }

  const offset = -minZ + GROUND_OFFSET
  for (const m of meshes) {
    for (let i = 2; i < m.positions.length; i += 3) m.positions[i] += offset
  }
}

// ============================================================
// File writers
// ============================================================

/**
 * Generate binary STL
 */
function meshesToSTL(meshes: MeshData[], headerText: string): Uint8Array {
  let triangleCount = 0
  for (const m of meshes) triangleCount += m.indices.length / 3

  const buffer = new ArrayBuffer(80 + 4 + triangleCount * 50)
  const view = new DataView(buffer)

  for (let i = 0; i < 80 && i < headerText.length; i++) view.setUint8(i, headerText.charCodeAt(i) & 0x7f)
  view.setUint32(80, triangleCount, true)

  let offset = 84
  for (const m of meshes) {
    const p = m.positions
    const idx = m.indices
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3
      const b = idx[t + 1] * 3
      const c = idx[t + 2] * 3

      const ax = p[b] - p[a]
      const ay = p[b + 1] - p[a + 1]
      const az = p[b + 2] - p[a + 2]
      const bx = p[c] - p[a]
      const by = p[c + 1] - p[a + 1]
      const bz = p[c + 2] - p[a + 2]

      let nx = ay * bz - az * by
      let ny = az * bx - ax * bz
      let nz = ax * by - ay * bx
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz)
      if (len > 0) {
        nx /= len
        ny /= len
        nz /= len
      }

      view.setFloat32(offset, nx, true)
      view.setFloat32(offset + 4, ny, true)
      view.setFloat32(offset + 8, nz, true)
      for (const v of [a, b, c]) {
        view.setFloat32(offset + 12, p[v], true)
        view.setFloat32(offset + 16, p[v + 1], true)
        view.setFloat32(offset + 20, p[v + 2], true)
        offset += 12
      }
      view.setUint16(offset + 12, 0, true)
      offset += 14
    }
  }

  return new Uint8Array(buffer)
}

const fmt = (n: number): string => String(Math.round(n * 1e5) / 1e5)

interface TextureOutput {
  texture: FoundTexture
  path: string
}

const MTL_KEYS: Record<string, string> = {
  bump: 'map_Bump',
  normal: 'norm',
  displacement: 'disp',
  color: 'map_Kd',
}

/**
 * Wavefront OBJ with UVs; one object + material per mesh. The MTL points at the exported textures.
 */
function meshesToOBJ(meshes: MeshData[], mtlName: string, texturesByEntry: Map<MeshEntry, TextureOutput[]>) {
  const obj: string[] = [`# HeroForge export`, `mtllib ${mtlName}`]
  const mtl: string[] = ['# HeroForge export']
  let vertexBase = 1

  for (const m of meshes) {
    const material = `mat_${m.name}`
    obj.push(`o ${m.name}`, `usemtl ${material}`)

    mtl.push(`newmtl ${material}`, 'Kd 0.8 0.8 0.8')
    for (const t of texturesByEntry.get(m.entry) ?? []) {
      const key = MTL_KEYS[t.texture.role]
      if (key) mtl.push(`${key} ${t.path}`)
    }

    const p = m.positions
    for (let i = 0; i < p.length; i += 3) obj.push(`v ${fmt(p[i])} ${fmt(p[i + 1])} ${fmt(p[i + 2])}`)
    if (m.uvs) {
      for (let i = 0; i < m.uvs.length; i += 2) obj.push(`vt ${fmt(m.uvs[i])} ${fmt(m.uvs[i + 1])}`)
    }

    const idx = m.indices
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] + vertexBase
      const b = idx[t + 1] + vertexBase
      const c = idx[t + 2] + vertexBase
      obj.push(m.uvs ? `f ${a}/${a} ${b}/${b} ${c}/${c}` : `f ${a} ${b} ${c}`)
    }
    vertexBase += p.length / 3
  }

  return { obj: `${obj.join('\n')}\n`, mtl: `${mtl.join('\n')}\n` }
}

// ============================================================
// Main export
// ============================================================

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const encoder = new TextEncoder()

function sanitizeFilename(name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is being removed
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  return cleaned.replace(/^\.+/, '') || 'heroforge-character'
}

/**
 * Build the export files in memory without downloading anything.
 */
export async function buildExport(options: ExportOptions = {}): Promise<BuiltExport> {
  const { scale = 10, separateBase = true, includeTextures = true } = options
  const progress = options.onProgress ?? (() => {})
  const filename = sanitizeFilename(options.filename ?? 'heroforge-character')
  const warnings: string[] = []

  if (!Number.isFinite(scale) || scale <= 0) {
    throw new Error('Scale must be a number greater than 0.')
  }
  if (typeof CK === 'undefined' || typeof RK === 'undefined') {
    throw new Error('CK or RK not found. Make sure you are on the HeroForge character page.')
  }

  console.log('Starting HeroForge character export...')
  console.log(`  Scale: ${scale}x, separate base: ${separateBase}, textures: ${includeTextures}`)

  if (CK.scene) {
    CK.scene.updateMatrixWorld(true)
  }

  progress('Collecting meshes…')
  await tick()
  const { characterMeshes, baseMeshes } = collectMeshes()
  if (characterMeshes.length === 0 && baseMeshes.length === 0) {
    throw new Error('No meshes found.')
  }

  progress('Applying poses…')
  await tick()
  const charData = buildAll(characterMeshes, 0, warnings)
  const baseData = buildAll(baseMeshes, charData.length, warnings)
  const all = [...charData, ...baseData]
  if (all.length === 0) {
    throw new Error('The model has no exportable triangles.')
  }
  transformAll(all, scale)

  progress('Writing STL…')
  await tick()
  const files: ExportFile[] = []
  const stl = (name: string, meshes: MeshData[], header: string) =>
    files.push({ name, data: meshesToSTL(meshes, header), compress: true })

  if (separateBase && baseData.length > 0) {
    if (charData.length > 0) stl(`${filename}-character.stl`, charData, 'HeroForge Character')
    stl(`${filename}-base.stl`, baseData, 'HeroForge Base')
  } else {
    stl(`${filename}.stl`, all, 'HeroForge Export')
  }

  let textureCount = 0
  if (includeTextures) {
    progress('Reading textures…')
    await tick()

    const found = discoverTextures([...characterMeshes, ...baseMeshes])
    const written: TextureOutput[] = []
    const manifest: unknown[] = []

    for (const texture of found) {
      try {
        const file = await extractTexture(texture.texture)
        const path = `textures/${texture.role}-${texture.id}.${file.ext}`
        files.push({ name: path, data: file.data })
        written.push({ texture, path })
        manifest.push({
          file: path,
          role: texture.role,
          foundAt: texture.path,
          width: file.width,
          height: file.height,
          usedBy: texture.users.map((u) => `${u.slot}${u.mesh.name ? `/${u.mesh.name}` : ''}`),
        })
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        warnings.push(`Texture ${texture.role}-${texture.id} (${texture.path}): ${reason}`)
      }
    }
    textureCount = written.length

    if (found.length === 0) {
      warnings.push('No textures were found on the meshes. Run hfe.inspect() in the console to see what they hold.')
    }

    const byEntry = new Map<MeshEntry, TextureOutput[]>()
    for (const w of written) {
      for (const user of w.texture.users) byEntry.set(user, [...(byEntry.get(user) ?? []), w])
    }

    progress('Writing OBJ…')
    await tick()
    const { obj, mtl } = meshesToOBJ(all, `${filename}.mtl`, byEntry)
    files.push({ name: `${filename}.obj`, data: encoder.encode(obj), compress: true })
    files.push({ name: `${filename}.mtl`, data: encoder.encode(mtl), compress: true })
    if (manifest.length > 0) {
      files.push({
        name: 'textures/manifest.json',
        data: encoder.encode(JSON.stringify(manifest, null, 2)),
        compress: true,
      })
    }
  }

  let triangles = 0
  for (const m of all) triangles += m.indices.length / 3
  for (const w of warnings) console.warn(w)
  console.log(`Built ${files.length} file(s): ${triangles} triangles, ${textureCount} texture(s)`)

  return { filename, files, triangles, textures: textureCount, warnings }
}

function downloadBlob(blob: Blob, filename: string): void {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  // Revoking straight away can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000)
}

/**
 * Export the current character and download the result: a single .stl when that is all there is,
 * otherwise a .zip containing every file.
 */
export async function exportCharacter(options: ExportOptions = {}): Promise<BuiltExport> {
  const built = await buildExport(options)
  const only = built.files.length === 1 ? built.files[0] : null

  if (only) {
    downloadBlob(new Blob([only.data as BlobPart], { type: 'application/octet-stream' }), only.name)
  } else {
    options.onProgress?.('Zipping…')
    downloadBlob(await createZip(built.files), `${built.filename}.zip`)
  }

  console.log('Export complete!')
  return built
}
