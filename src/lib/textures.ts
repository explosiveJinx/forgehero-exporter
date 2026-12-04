/**
 * Texture discovery and extraction.
 *
 * HeroForge's render engine (RenderKit) is closed source, so rather than relying on one hard-coded
 * property name this walks each mesh's object graph looking for anything that looks like a texture,
 * works out its role (bump, normal, ...) from the property path it was found under, and reads the
 * pixels back from whichever source the engine kept: an <img>/<canvas>, a raw pixel array, or the
 * GPU texture itself.
 */

import { encodePNG } from './png.ts'
import type { MeshEntry } from './types.ts'

export type TextureRole = 'bump' | 'normal' | 'displacement' | 'color' | 'other'

export interface FoundTexture {
  id: number
  role: TextureRole
  /** Property path the texture was found under, e.g. `material.uniforms.bumpMap.value`. */
  path: string
  texture: object
  users: MeshEntry[]
}

export interface TextureFile {
  data: Uint8Array
  ext: 'png' | 'jpg' | 'webp'
  width: number
  height: number
}

type Obj = Record<string, unknown>
type Drawable = HTMLImageElement | HTMLCanvasElement | ImageBitmap | OffscreenCanvas | ImageData
type PixelArray = ArrayLike<number> & { length: number }

const MAX_DEPTH = 4
const MAX_ARRAY_LENGTH = 32
/** Keys that point back up or sideways into the scene graph; following them would wander the whole app. */
const SKIP_KEYS = /^(parent|children|scene|renderer|gl|context|program|programs|geometry|skeleton|bones|owner)$/

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null

function isTypedArray(v: unknown): v is PixelArray {
  return ArrayBuffer.isView(v) && !(v instanceof DataView)
}

function isDrawable(v: unknown): v is Drawable {
  return (
    (typeof HTMLImageElement !== 'undefined' && v instanceof HTMLImageElement) ||
    (typeof HTMLCanvasElement !== 'undefined' && v instanceof HTMLCanvasElement) ||
    (typeof ImageBitmap !== 'undefined' && v instanceof ImageBitmap) ||
    (typeof OffscreenCanvas !== 'undefined' && v instanceof OffscreenCanvas) ||
    (typeof ImageData !== 'undefined' && v instanceof ImageData)
  )
}

function isGLTexture(v: unknown): v is WebGLTexture {
  return typeof WebGLTexture !== 'undefined' && v instanceof WebGLTexture
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
}

function looksLikeTexture(o: object): boolean {
  if (isDrawable(o) || isGLTexture(o)) return true
  const t = o as Obj
  if (t.isTexture === true) return true
  if (isObj(t.image) && (isDrawable(t.image) || num(t.image.width))) return true
  if (num(t.width) && num(t.height) && (isTypedArray(t.data) || isTypedArray(t.pixels))) return true
  const ctor = (o as { constructor?: { name?: string } }).constructor?.name
  return typeof ctor === 'string' && /texture/i.test(ctor)
}

export function classifyRole(path: string): TextureRole {
  if (/bump/i.test(path)) return 'bump'
  if (/normal|nrm/i.test(path)) return 'normal'
  if (/displac|height/i.test(path)) return 'displacement'
  if (/(^|[._])(map|diffuse|albedo|color|colour|basecolor)/i.test(path)) return 'color'
  return 'other'
}

function walk(obj: unknown, path: string, depth: number, seen: Set<object>, visit: (tex: object, path: string) => void) {
  if (!isObj(obj) || seen.has(obj)) return
  seen.add(obj)

  if (looksLikeTexture(obj)) {
    visit(obj, path)
    return
  }
  if (depth >= MAX_DEPTH || isTypedArray(obj) || (typeof Node !== 'undefined' && obj instanceof Node)) return
  if (Array.isArray(obj) && obj.length > MAX_ARRAY_LENGTH) return

  let keys: string[]
  try {
    keys = Object.keys(obj)
  } catch {
    return
  }
  for (const key of keys) {
    if (SKIP_KEYS.test(key)) continue
    let value: unknown
    try {
      value = obj[key]
    } catch {
      continue
    }
    if (isObj(value)) walk(value, path ? `${path}.${key}` : key, depth + 1, seen, visit)
  }
}

/** Find every distinct texture referenced by the given meshes. */
export function discoverTextures(entries: MeshEntry[]): FoundTexture[] {
  const found = new Map<object, FoundTexture>()

  for (const entry of entries) {
    // Walk the whole mesh (not only `.material`) so textures held in uniforms or custom fields are caught too.
    walk(entry.mesh, '', 0, new Set(), (texture, path) => {
      const existing = found.get(texture)
      if (existing) {
        if (!existing.users.includes(entry)) existing.users.push(entry)
        return
      }
      found.set(texture, { id: found.size + 1, role: classifyRole(path), path, texture, users: [entry] })
    })
  }

  return [...found.values()]
}

// ------------------------------------------------------------
// Pixel readback
// ------------------------------------------------------------

function rawToRGBA(data: PixelArray, width: number, height: number): Uint8Array {
  const pixels = width * height
  const channels = Math.round(data.length / pixels)
  if (![1, 2, 3, 4].includes(channels) || data.length < pixels * channels) {
    throw new Error(`unsupported pixel layout (${data.length} values for ${width}x${height})`)
  }

  let max = 255
  if (data instanceof Uint16Array) {
    max = 65535
  } else if (data instanceof Float32Array || data instanceof Float64Array) {
    let peak = 0
    for (let i = 0; i < data.length; i++) peak = Math.max(peak, data[i])
    max = peak > 1 ? peak : 1
  }
  const k = 255 / max
  const to8 = (v: number) => Math.max(0, Math.min(255, Math.round(v * k)))

  const out = new Uint8Array(pixels * 4)
  for (let i = 0; i < pixels; i++) {
    const s = i * channels
    const o = i * 4
    if (channels === 1 || channels === 2) {
      const g = to8(data[s])
      out[o] = out[o + 1] = out[o + 2] = g
      out[o + 3] = channels === 2 ? to8(data[s + 1]) : 255
    } else {
      out[o] = to8(data[s])
      out[o + 1] = to8(data[s + 1])
      out[o + 2] = to8(data[s + 2])
      out[o + 3] = channels === 4 ? to8(data[s + 3]) : 255
    }
  }
  return out
}

async function rawToFile(data: PixelArray, width: number, height: number): Promise<TextureFile> {
  return { data: await encodePNG(width, height, rawToRGBA(data, width, height)), ext: 'png', width, height }
}

function extFromMime(mime: string): TextureFile['ext'] | null {
  if (mime === 'image/png') return 'png'
  if (mime === 'image/jpeg') return 'jpg'
  if (mime === 'image/webp') return 'webp'
  return null
}

async function drawableToFile(d: Drawable): Promise<TextureFile> {
  if (typeof ImageData !== 'undefined' && d instanceof ImageData) {
    return rawToFile(d.data, d.width, d.height)
  }

  const width = (d as HTMLImageElement).naturalWidth || (d as HTMLCanvasElement).width
  const height = (d as HTMLImageElement).naturalHeight || (d as HTMLCanvasElement).height
  if (!width || !height) throw new Error('image has no size yet (still loading?)')

  // Prefer the original file bytes: no 8-bit quantisation, no colour-space surprises.
  if (typeof HTMLImageElement !== 'undefined' && d instanceof HTMLImageElement && (d.currentSrc || d.src)) {
    try {
      const res = await fetch(d.currentSrc || d.src)
      if (res.ok) {
        const blob = await res.blob()
        const ext = extFromMime(blob.type)
        if (ext) return { data: new Uint8Array(await blob.arrayBuffer()), ext, width, height }
      }
    } catch {
      // cross-origin without CORS, revoked blob URL, ...: fall through to canvas
    }
  }

  try {
    let blob: Blob | null
    if (typeof OffscreenCanvas !== 'undefined' && d instanceof OffscreenCanvas) {
      blob = await d.convertToBlob({ type: 'image/png' })
    } else {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('no 2D canvas context')
      ctx.drawImage(d as CanvasImageSource, 0, 0)
      blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    }
    if (!blob) throw new Error('canvas produced no data')
    return { data: new Uint8Array(await blob.arrayBuffer()), ext: 'png', width, height }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'SecurityError') {
      throw new Error('image is cross-origin and the browser will not let scripts read it')
    }
    throw err
  }
}

function findGLContexts(): WebGLRenderingContext[] {
  const contexts: WebGLRenderingContext[] = []
  for (const canvas of Array.from(document.querySelectorAll('canvas'))) {
    if (!canvas.width || !canvas.height) continue
    for (const type of ['webgl2', 'webgl']) {
      try {
        // Returns the canvas' existing context when the type matches, null when it does not.
        const gl = canvas.getContext(type) as WebGLRenderingContext | null
        if (gl) {
          contexts.push(gl)
          break
        }
      } catch {
        // ignore
      }
    }
  }
  return contexts
}

async function glToFile(texture: WebGLTexture, width: number, height: number): Promise<TextureFile> {
  const gl = findGLContexts().find((ctx) => ctx.isTexture(texture))
  if (!gl) throw new Error('could not find the WebGL context that owns this texture')

  const previous = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null
  const fb = gl.createFramebuffer()
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('GPU texture format cannot be read back (compressed or float texture)')
    }
    const raw = new Uint8Array(width * height * 4)
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw)

    // readPixels returns the bottom row first; PNG wants the top row first.
    const stride = width * 4
    const flipped = new Uint8Array(raw.length)
    for (let y = 0; y < height; y++) {
      flipped.set(raw.subarray(y * stride, (y + 1) * stride), (height - 1 - y) * stride)
    }
    return { data: await encodePNG(width, height, flipped), ext: 'png', width, height }
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, previous)
    gl.deleteFramebuffer(fb)
  }
}

function findGLTexture(t: Obj): WebGLTexture | null {
  if (isGLTexture(t)) return t
  for (const key of Object.keys(t)) {
    let v: unknown
    try {
      v = t[key]
    } catch {
      continue
    }
    if (isGLTexture(v)) return v
    if (isObj(v) && !Array.isArray(v) && !isTypedArray(v)) {
      for (const inner of ['texture', 'glTexture', '_texture', 'handle']) {
        if (isGLTexture(v[inner])) return v[inner] as WebGLTexture
      }
    }
  }
  return null
}

/** Read a texture back as an image file. Throws an Error whose message says why it could not. */
export async function extractTexture(texture: object): Promise<TextureFile> {
  const t = texture as Obj
  const source = isObj(t.source) ? t.source : undefined
  const candidates: unknown[] = [t, t.image, t.source, source?.data, t.data, t.pixels]

  for (const c of candidates) {
    if (isDrawable(c)) return drawableToFile(c)
    if (isTypedArray(c)) {
      const width = num(t.width) ?? num((t.image as Obj | undefined)?.width)
      const height = num(t.height) ?? num((t.image as Obj | undefined)?.height)
      if (width && height) return rawToFile(c, width, height)
    }
    if (isObj(c)) {
      const data = isTypedArray(c.data) ? c.data : isTypedArray(c.pixels) ? c.pixels : null
      const width = num(c.width) ?? num(t.width)
      const height = num(c.height) ?? num(t.height)
      if (data && width && height) return rawToFile(data, width, height)
    }
  }

  const gl = findGLTexture(t)
  if (gl) {
    const image = isObj(t.image) ? t.image : undefined
    const width = num(t.width) ?? num(image?.width)
    const height = num(t.height) ?? num(image?.height)
    if (!width || !height) throw new Error('found a GPU texture but its size is unknown')
    return glToFile(gl, width, height)
  }

  throw new Error('no readable pixel source found on this texture')
}

/** One-line description of a texture for diagnostics. */
export function describeTexture(texture: object): string {
  const t = texture as Obj
  const ctor = (texture as { constructor?: { name?: string } }).constructor?.name ?? 'object'
  const parts = [ctor]
  const size = (o: unknown): string | null => {
    if (!isObj(o)) return null
    const w = num(o.naturalWidth) ?? num(o.width)
    const h = num(o.naturalHeight) ?? num(o.height)
    return w && h ? `${w}x${h}` : null
  }
  const own = size(t)
  if (own) parts.push(own)
  const img = t.image ?? (isObj(t.source) ? t.source.data : undefined)
  if (isObj(img)) {
    const imgName = (img as { constructor?: { name?: string } }).constructor?.name ?? 'image'
    parts.push(`image=${imgName}${size(img) ? ` ${size(img)}` : ''}`)
  }
  if (isTypedArray(t.data)) parts.push(`data=${(t.data as { constructor: { name: string } }).constructor.name}`)
  if (findGLTexture(t)) parts.push('gpu-texture')
  return parts.join(' ')
}
