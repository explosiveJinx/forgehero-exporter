import { render } from 'solid-js/web'
import { buildExport, exportCharacter } from './lib/exporter'
import { inspectScene as inspect } from './lib/inspect'
import { Widget } from './widget'

// Exposed on `window.hfe` so the console can call `hfe.inspect()` or `hfe.exportCharacter({ ... })`.
export { buildExport, exportCharacter, inspect }

if (!document.getElementById('heroforge-exporter')) {
  render(() => <Widget />, document.body)
}
