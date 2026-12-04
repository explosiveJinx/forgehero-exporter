import { createSignal } from 'solid-js'
import { exportCharacter } from './lib/exporter'
import s from './widget.module.css'

export const Widget = () => {
  const [open, setOpen] = createSignal(false)
  const [scale, setScale] = createSignal(1)
  const [separateBase, setSeparateBase] = createSignal(false)
  const [includeTextures, setIncludeTextures] = createSignal(true)
  const [filename, setFilename] = createSignal('hero')
  const [busy, setBusy] = createSignal(false)
  const [status, setStatus] = createSignal<{ text: string; error?: boolean } | null>(null)

  const handleExport = async (e: Event) => {
    e.preventDefault()
    if (busy()) return

    const factor = scale()
    if (!Number.isFinite(factor) || factor <= 0) {
      setStatus({ text: 'Scale must be greater than 0.', error: true })
      return
    }

    setBusy(true)
    setStatus({ text: 'Starting…' })
    try {
      const result = await exportCharacter({
        scale: 10 * factor,
        filename: filename(),
        separateBase: separateBase(),
        includeTextures: includeTextures(),
        onProgress: (text) => setStatus({ text }),
      })
      const parts = [`${result.triangles.toLocaleString()} triangles`]
      if (includeTextures()) parts.push(`${result.textures} texture${result.textures === 1 ? '' : 's'}`)
      const warned = result.warnings.length > 0 ? ' See console for warnings.' : ''
      setStatus({ text: `Done: ${parts.join(', ')}.${warned}` })
    } catch (err) {
      console.error(err)
      setStatus({ text: err instanceof Error ? err.message : String(err), error: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div id="heroforge-exporter" class={s.root} classList={{ [s.open]: open() }}>
      <div class={s.header}>
        <div class={s.title}>HeroForge Exporter</div>
        <button
          type="button"
          class={s.toggle}
          aria-expanded={open()}
          aria-label={open() ? 'Collapse exporter' : 'Expand exporter'}
          onClick={() => setOpen(!open())}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <title>Toggle</title>
            <path d="m18 15-6-6-6 6" />
          </svg>
        </button>
      </div>
      <div class={s.content}>
        <div class={s.field}>
          <label for="hfe-scale">Scale</label>
          <input
            class={s.input}
            type="number"
            min={0.1}
            max={5}
            step={0.1}
            id="hfe-scale"
            value={scale()}
            onInput={(e) => setScale(Number((e.target as HTMLInputElement).value))}
          />
        </div>
        <div class={s.field}>
          <label for="hfe-filename">Filename</label>
          <input
            class={s.input}
            type="text"
            id="hfe-filename"
            value={filename()}
            onInput={(e) => setFilename((e.target as HTMLInputElement).value)}
          />
        </div>
        <div classList={{ [s.field]: true, [s.row]: true }}>
          <label for="hfe-separate-base">Separate base</label>
          <div class={s.checkbox}>
            <input
              type="checkbox"
              id="hfe-separate-base"
              checked={separateBase()}
              onInput={(e) => setSeparateBase((e.target as HTMLInputElement).checked)}
            />
          </div>
        </div>
        <div classList={{ [s.field]: true, [s.row]: true }}>
          <label for="hfe-textures" title="Adds an OBJ with UVs, an MTL and the bump/normal/colour maps">
            Textures + OBJ
          </label>
          <div class={s.checkbox}>
            <input
              type="checkbox"
              id="hfe-textures"
              checked={includeTextures()}
              onInput={(e) => setIncludeTextures((e.target as HTMLInputElement).checked)}
            />
          </div>
        </div>
        <input
          class={s.button}
          type="submit"
          value={busy() ? 'Exporting…' : 'Export'}
          disabled={busy()}
          onClick={handleExport}
        />
        {status() && (
          <div class={s.status} classList={{ [s.error]: status()?.error }} role="status">
            {status()?.text}
          </div>
        )}
      </div>
    </div>
  )
}
