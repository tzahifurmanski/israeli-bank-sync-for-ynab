# Third-party notices

This project is licensed under AGPL-3.0-only (see `LICENSE`). The following third-party material is
included in, or modified within, this repository under its own licence.

## israeli-bank-scrapers (MIT)

`patches/israeli-bank-scrapers+*.patch` is a modification of the MIT-licensed
[israeli-bank-scrapers](https://github.com/eshaham/israeli-bank-scrapers) package. The patch remains
under the MIT licence of the code it modifies, not under AGPL-3.0-only.

```text
MIT License

Copyright (c) 2017 Elad Shaham

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## shadcn/ui (MIT)

The components under `web/src/components/ui/` are derived from
[shadcn/ui](https://github.com/shadcn-ui/ui).

```text
MIT License

Copyright (c) 2023 shadcn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Fonts (SIL Open Font License 1.1)

The fonts under `web/src/app/fonts/` are self-hosted. Each family keeps its own licence file:

- Heebo: `web/src/app/fonts/heebo/OFL.txt`
- JetBrains Mono: `web/src/app/fonts/jetbrains-mono/OFL.txt`
- Plus Jakarta Sans: `web/src/app/fonts/plus-jakarta-sans/OFL.txt`

## Other dependencies

Every other dependency is installed from npm and keeps its own licence; `package-lock.json` records
each one, and none is copied into this repository. Most are under permissive licences: MIT, ISC,
Apache-2.0, BSD-2-Clause, BSD-3-Clause, BlueOak-1.0.0, 0BSD, Python-2.0 (`argparse`), CC0-1.0 or
public domain. Three licence families are not permissive, or are not software licences:

| Packages | Licence | How they arrive |
|---|---|---|
| `@img/sharp-libvips-*`, and the libvips inside `@img/sharp-win32-*` and `@img/sharp-wasm32` | LGPL-3.0-or-later | An optional, platform-specific runtime dependency of Next.js, through its image library `sharp`; npm installs only the one for your platform |
| `caniuse-lite` | CC-BY-4.0 (browser-support data, not code) | A runtime dependency of Next.js, also used by the build tools |
| `lightningcss` and its platform packages | MPL-2.0 | Development only, through Tailwind CSS's build |

Each of these licences is compatible with distributing this project under AGPL-3.0-only.
`src/ci/license-metadata.test.ts` fails when `package-lock.json` brings in a licence not named on
this page.
