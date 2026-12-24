# Third-Party Notices

NexLink bundles or interacts with the following third-party open-source components and data:

1. **Mihomo (Clash Meta)**
   - Repository: https://github.com/MetaCubeX/mihomo
   - License: GNU General Public License v3.0 (GPL-3.0)
   - Usage: Proxy core binary (`resources/mihomo/mihomo.exe`). Note: `mihomo.exe` is excluded from Git source tracking (`.gitignore`) and is fetched from official GitHub Releases during build packaging or runtime core updates.

2. **Wintun**
   - Website: https://www.wintun.net/
   - License: Wintun Prebuilt Binaries License (https://www.wintun.net/ ; prebuilt signed driver binary `resources/mihomo/wintun.dll` permitted for redistribution with software using its API; Wintun driver source code is licensed under GPL-2.0)
   - Usage: Prebuilt signed Windows TUN driver (`resources/mihomo/wintun.dll`)

3. **MaxMind GeoLite2 / MetaCubeX meta-rules-dat**
   - Website / Repository: https://www.maxmind.com / https://github.com/MetaCubeX/meta-rules-dat
   - License: Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0) / GPL-3.0
   - Attribution: This product includes GeoLite2 data created by MaxMind, available from https://www.maxmind.com.
   - Usage: Bundled GeoIP / GeoSite routing databases (`resources/rules/geoip.metadb` and `resources/rules/geosite.dat`). The snapshot identifiers and SHA-256 digests are recorded in `resources/rules-manifest.json`. Runtime updates are stored separately.

4. **mmdb-lib**

The MIT License (MIT)

Copyright (c) 2026 Dmitry Shirokov

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
