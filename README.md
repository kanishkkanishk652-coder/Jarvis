# J.A.R.V.I.S. Command Center

Multi-platform assistant workspace with Web, Windows Desktop (`src-tauri/`), and Android (`android/`) clients. Every user signs in with their own account and brings their own API keys — no private server secrets are bundled inside the public installers.

## Download Windows & Android Apps (Unsigned Test Builds)

Go to the **Releases** tab of this repository and download the latest pre-release:

- **Windows 10/11 (`.exe`)**: Download `*-unsigned-test.exe` and run it to install per-user (no Rust, Node.js, or developer tools needed).
  - *SmartScreen notice:* Because this test installer is unsigned, Windows may show **"Windows protected your PC"**. Click **More info → Run anyway** to proceed.
- **Android 8.0+ (`.apk`)**: Download `JARVIS-android-unsigned-test.apk` on your phone and open it to install.
  - *Sideload notice:* Android may ask you to allow **Install unknown apps** for your browser or file manager.
- **Integrity verification**: Compare downloaded files against `SHA256SUMS.txt` on the release page.

## First-Run Setup (For Every User)

1. Open J.A.R.V.I.S. and **sign in with your own account**.
2. Go to **Settings → AI Providers → Manage keys & routing** and expand the built-in **Setup guide** to add your own key (Google Gemini, OpenRouter free mode, Groq, OpenAI, Anthropic, Tavily/Serper, or local Ollama).
3. Optional integrations include step-by-step **Setup guides** right inside the app:
   - **Communication Hub → Accounts**: Gmail OAuth, Telegram Bot API, and WhatsApp Business Cloud API.
   - **Social Accounts**: OAuth 2.0 callback URI and server secret setup.
   - **Settings → Keys, Extensions & Admin**: Multi-Key Vault and sandboxed Extension Workshop.
   - **Settings → Connection & Setup**: Windows Desktop Hands, Android Hands consent pairing, and Chrome CDP loopback flags.

## Building & Publishing Releases on GitHub

This repository includes `.github/workflows/build-release-installers.yml` to build both apps automatically on GitHub's cloud runners:

1. Push this repo to GitHub (use the GitHub sync button or `git push`).
2. **Option A — Tag a release (recommended):**
   ```bash
   git tag v0.7.3-test
   git push origin v0.7.3-test
   ```
   GitHub Actions will build both the Windows `.exe` and Android `.apk` and attach them to a new **GitHub Release** automatically.
3. **Option B — Manual run:**
   Open **Actions → Build & Release Unsigned Installers → Run workflow**.
   - Leave `release_tag` empty to download the installers from the workflow run's **Artifacts** section.
   - Or enter a tag like `v0.7.3-test` to publish them directly to **Releases**.

### Optional GitHub Repository Variables (Public Config Only)

You can customize the Android build target under **Settings → Secrets and variables → Actions → Variables** (never put private server secrets here):

- `JARVIS_API_BASE_URL` — Public HTTPS URL of your hosted J.A.R.V.I.S. backend (defaults to the shared preview URL).
- `JARVIS_FIREBASE_API_KEY` — Public Firebase client Web/Android API key.
- `JARVIS_FIREBASE_APP_ID` — Public Firebase Android App ID.
- `JARVIS_FIREBASE_PROJECT_ID` — Firebase project ID.
- `JARVIS_FIRESTORE_DATABASE_ID` — Firestore database ID.
- `JARVIS_GOOGLE_WEB_CLIENT_ID` — Public Google OAuth Web Client ID for Android Google Sign-In.

For full Android sign-in/push notifications, see `android/README.md`. For Windows packaging details, see `src-tauri/README.md`.

## Local Web Development & Checks

```bash
npm install
npm run dev           # Run Express + Vite dev server on port 3000
npm run lint          # TypeScript check (tsc --noEmit)
npm run build         # Production web build
npm test              # Core AI, skill engine, and audit tests
npm run test:stage10  # Stage 10.2–10.7 verification suite
npm run test:python   # Python Desktop Hands bridge tests
```
