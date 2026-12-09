# Third-party notices

Lens is distributed under the MIT license (see `LICENSE`). It also ships or
depends on the third-party components below. Full license texts are kept next
to each vendored asset or inside the installed package under
`node_modules/<package>/LICENSE`.

## Vendored in the desktop renderer

| Component | Version | License | Location |
|---|---|---|---|
| Apache ECharts (with zrender) | 6.1.0 | Apache-2.0 | `desktop/renderer/vendor/echarts.min.js` |
| JetBrains Mono | variable | SIL OFL 1.1 | `desktop/renderer/vendor/fonts/JetBrainsMono-var.woff2`, text in `OFL-JetBrainsMono.txt` |
| Space Grotesk | variable | SIL OFL 1.1 | `desktop/renderer/vendor/fonts/SpaceGrotesk-var.woff2`, text in `OFL-SpaceGrotesk.txt` |

ECharts and zrender are licensed to the Apache Software Foundation under the
Apache License, Version 2.0. The bundled file keeps its original license
header; the full text is at <https://www.apache.org/licenses/LICENSE-2.0>.

## Runtime dependency tree

The published application depends on `@modelcontextprotocol/sdk` (MIT). Its
transitive tree is reproduced in `package-lock.json`; the license inventory of
the locked tree is:

| License | Packages |
|---|---|
| MIT | 281 |
| ISC | 36 |
| BSD-3-Clause | 10 |
| BSD-2-Clause | 6 |
| Apache-2.0 | 6 |
| BlueOak-1.0.0 | 6 |
| Python-2.0 | 1 |
| 0BSD | 1 |
| WTFPL (or ISC/MIT) | 3 |

All of these are permissive and compatible with MIT distribution. Notable
non-MIT runtime packages:

| Package | License |
|---|---|
| `fast-uri`, `qs`, `source-map`, `sprintf-js`, `argparse` (Python-2.0) | BSD-3-Clause / Python-2.0 |
| `tar`, `sax`, `minimatch`, `graceful-fs`, `isexe` | BlueOak-1.0.0 |

Electron and electron-builder are development dependencies used to build the
installer; they are not part of the npm runtime tree.

## Regenerating this inventory

```bash
node -e "const l=require('./package-lock.json');const a={};for(const [k,v] of Object.entries(l.packages)){if(!k)continue;a[v.license||'UNKNOWN']=(a[v.license||'UNKNOWN']||0)+1;}console.log(a)"
```

Update the table above whenever `package-lock.json` changes materially.
