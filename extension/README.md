# Star Cineplex Auto-Booker (Chrome Extension)

Shareable MV3 Chrome extension for `starcineplex.com`.

## Install from `.zip` in Chrome
1. Open `chrome://extensions` in Google Chrome.
2. Enable **Developer mode** (toggle in the top-right corner).
3. Either:
   - **Drag and drop** `release/star-cineplex-autobooker-v1.0.0.zip` directly onto the `chrome://extensions` page, **or**
   - **Extract** the `.zip` into a folder and click **Load unpacked**, selecting the extracted folder (containing `manifest.json`).
4. Sign in on `https://starcineplex.com` in Chrome, then click the **Star Cineplex Auto-Booker** extension icon to open the Side Panel.

## Build & Package from Source
```bash
npm install
npm run package
```
This runs TypeScript typechecking, Vitest unit tests, Vite builds (`sidepanel`, `background`, and `content`), and outputs `release/star-cineplex-autobooker-v<version>.zip`.
