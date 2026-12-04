/**
 * Minimal structural types for the parts of HeroForge's RenderKit (RK) / CharacterKit (CK)
 * objects that the exporter touches. They are intentionally loose: HeroForge is a closed
 * app, so everything here is based on what the objects are observed to expose at runtime.
 */

export interface Vec3 {
  x: number
  y: number
  z: number
  clone(): Vec3
  copy(v: Vec3): Vec3
  applyMatrix4(m: Matrix4): Vec3
  addScaledVector(v: Vec3, s: number): Vec3
  divideScalar(s: number): Vec3
}

export interface Matrix4 {
  elements: number[]
  copy(m: Matrix4): Matrix4
  multiply(m: Matrix4): Matrix4
}

export interface BufferAttribute {
  count: number
  itemSize?: number
  array: ArrayLike<number>
  getX(index: number): number
  getY(index: number): number
  getZ(index: number): number
  getW(index: number): number
}

export interface BufferGeometry {
  type: string
  attributes: {
    position: BufferAttribute
    skin0?: BufferAttribute
    skin1?: BufferAttribute
    skin2?: BufferAttribute
    skin3?: BufferAttribute
    [key: string]: BufferAttribute | undefined
  }
  index: { array: ArrayLike<number> } | null
  morphAttributes?: {
    position?: BufferAttribute[]
  }
}

export interface Bone {
  matrixWorld: Matrix4
  getMatrixWorld?(): Matrix4
  updateMatrixWorld(force: boolean): void
}

export interface Skeleton {
  bones: Bone[]
  boneInverses: Matrix4[]
  update?(): void
}

export interface Mesh {
  isMesh: boolean
  isSkinnedMesh: boolean
  visible: boolean
  name: string
  geometry: BufferGeometry
  material?: unknown
  skeleton?: Skeleton
  matrixWorld: Matrix4
  bindMatrix?: Matrix4
  bindMatrixInverse?: Matrix4
  morphTargetInfluences?: number[]
  children?: Mesh[]
  updateMatrixWorld(force: boolean): void
}

/** A mesh together with the HeroForge slot (key of `CK.activeDisplay.meshes`) it came from. */
export interface MeshEntry {
  mesh: Mesh
  slot: string
}

/** A file produced by the exporter, ready to be zipped or downloaded. */
export interface ExportFile {
  name: string
  data: Uint8Array
  /** Deflate the entry inside a ZIP when it helps (text and STL compress well, PNG does not). */
  compress?: boolean
}
