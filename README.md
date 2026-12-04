# HeroForge Exporter

A simple tool to export models as STL files from [HeroForge](https://www.heroforge.com/), together with the **bump / normal / colour maps** the miniature is wrapped in.

The STL geometry exported by this tool isn't as detailed as the official HeroForge downloads, but it is good enough for basic 3D printing. The fine surface detail lives in the textures, which is why they are exported too.

## How to use

1. Open [HeroForge](https://www.heroforge.com/) in your web browser.
2. Open the browser's developer console (usually F12 or right-click and select "Inspect").
3. Copy the following code and paste it into the console:

```javascript
(() => {
  const script = document.createElement('script');
  script.src = 'https://cdn.jsdelivr.net/gh/marianocordoba/heroforge-exporter@main/dist/hfe.js';
  document.head.appendChild(script);
})();
```

4. Press Enter to execute the code.
5. A widget will appear in the bottom-left corner of the screen. Use it to export your model.

### What you get

| Options | Download |
| --- | --- |
| Textures + OBJ off | a single `.stl` (or `-character.stl` + `-base.stl` in a `.zip` with *Separate base*) |
| Textures + OBJ on (default) | a `.zip` with the STL file(s), `<name>.obj` (with UV coordinates), `<name>.mtl`, `textures/*.png` and `textures/manifest.json` |

The manifest lists every texture, its role (`bump`, `normal`, `displacement`, `color`, `other`), where it was found and which meshes use it. The MTL links each mesh to its textures, so importing the OBJ into Blender or similar picks them up. To get the detail back on the model, use the bump map as a displacement/bump source on a subdivided mesh.

All files share one coordinate frame (Z up, scaled, resting on the build plane), so the character and base line up when imported together.

### If no textures are exported

HeroForge's engine is closed source and can change. If the export reports *0 textures*, run this in the console on the HeroForge page and open an issue with the printed JSON:

```javascript
hfe.inspect()
```

It lists every exported mesh, its material and any texture it can find. The console also prints a warning for each texture that was found but could not be read (for example because the browser blocks reading a cross-origin image).

![HeroForge Exporter Widget](./ss.png)

## Development

```bash
bun install
bun run dev      # vite dev server
bun run check    # biome lint + format
bun run test     # unit tests (Node 22.18+ runs the TypeScript directly)
bun run build    # type-check and rebuild dist/hfe.js
```

`dist/hfe.js` is what the console snippet loads from the CDN, so commit it after rebuilding.

## Disclaimer

- This tool is not affiliated with or endorsed by HeroForge. Please respect HeroForge's terms of service and intellectual property rights.

- The exporter code was written with AI assistance, so review it before running it.

- Pasting the code into the console is done at your own risk. Review the code before executing it.