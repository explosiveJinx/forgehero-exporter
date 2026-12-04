import { collectMeshes } from './exporter.ts'
import { describeTexture, discoverTextures } from './textures.ts'
import type { Mesh } from './types.ts'

declare const CK: unknown

export interface MeshReport {
  slot: string
  name: string
  geometry: string
  vertices: number
  attributes: Record<string, string>
  skinned: boolean
  material: string
  materialKeys: Record<string, string>
}

export interface InspectReport {
  meshes: MeshReport[]
  textures: { id: number; role: string; foundAt: string; description: string; usedBy: string[] }[]
}

const ctorName = (v: unknown): string => (v as { constructor?: { name?: string } } | null)?.constructor?.name ?? typeof v

function summarizeKeys(obj: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof obj !== 'object' || obj === null) return out
  for (const key of Object.keys(obj).slice(0, 60)) {
    let v: unknown
    try {
      v = (obj as Record<string, unknown>)[key]
    } catch {
      continue
    }
    out[key] = v === null ? 'null' : typeof v === 'object' ? ctorName(v) : `${typeof v}`
  }
  return out
}

/**
 * Describe what the HeroForge scene's meshes, materials and textures look like.
 * Run `hfe.inspect()` in the console on the HeroForge page; if textures are not exported correctly,
 * the printed JSON is what is needed to fix the texture finder.
 */
export function inspectScene(): InspectReport {
  if (typeof CK === 'undefined') throw new Error('CK not found. Make sure you are on the HeroForge character page.')

  const { characterMeshes, baseMeshes } = collectMeshes()
  const entries = [...characterMeshes, ...baseMeshes]

  const meshes = entries.map(({ mesh, slot }): MeshReport => {
    const m = mesh as Mesh
    const attributes: Record<string, string> = {}
    for (const [name, attr] of Object.entries(m.geometry.attributes)) {
      if (attr) attributes[name] = `${attr.count}${attr.itemSize ? ` x${attr.itemSize}` : ''}`
    }
    const material = Array.isArray(m.material) ? m.material[0] : m.material
    return {
      slot,
      name: m.name,
      geometry: m.geometry.type,
      vertices: m.geometry.attributes.position.count,
      attributes,
      skinned: !!m.isSkinnedMesh,
      material: ctorName(material),
      materialKeys: summarizeKeys(material),
    }
  })

  const textures = discoverTextures(entries).map((t) => ({
    id: t.id,
    role: t.role,
    foundAt: t.path,
    description: describeTexture(t.texture),
    usedBy: t.users.map((u) => `${u.slot}${u.mesh.name ? `/${u.mesh.name}` : ''}`),
  }))

  const report = { meshes, textures }
  console.log(`hfe.inspect: ${meshes.length} meshes, ${textures.length} textures`)
  console.table(textures)
  console.log(JSON.stringify(report, null, 1))
  return report
}
