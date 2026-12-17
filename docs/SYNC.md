# Antigravity Sync (Laptop ↔ Android)

Bidirectional, 3-way sync of **Antigravity chats, artifacts, knowledge, and project files** between your laptop (Windows / macOS / Linux) and **Antigravity for Android** across three interchangeable backends:

1. **GitHub Repository** (private or public repo, atomic single-commit sync via Git Data API)
2. **Google Drive** (least-privilege `drive.file` scope, built-in loopback PKCE OAuth 2.0)
3. **Local File (`.agysync.zip`) & Shared Folder** (100% offline portable archive export/import, or Syncthing/USB/Drive-Desktop folder sync)

---

## What Gets Synced

| Category | Laptop Location | Android Location | Notes |
| :--- | :--- | :--- | :--- |
| **Chats & Artifacts** | `~/.gemini/antigravity/` | `$HOME/.gemini/antigravity-app/` | Syncs `conversations/` (`.pb` & WAL-checkpointed `.db`), `annotations/`, `brain/` (artifacts & plans), `chapter_titles/`, `implicit/`, `knowledge/`, and merges `conversation_summaries.db` rows automatically. |
| **Project Files** | Mapped folders + `~/.gemini/config/projects/` | Mapped folders + `$HOME/.gemini/config/projects/` | Ignores `.git`, `node_modules`, `build`, `dist`, `.gradle`, `__pycache__`, `.venv`, `*.apk`, `*.tmp`. |
| **Never Synced** | OAuth tokens, `installation_id`, `cache/`, `crashes/`, `daemon/`, `builtin/` | `jetski-standalone-oauth-token`, `cache/`, `crashes/` | Machine credentials and runtime caches are always excluded. |

### Safe Conflict & Delete Protection
- **True 3-way merge** using each device's last-synced snapshot (`state.json`).
- **Conflict backups**: On concurrent edits, the losing version is always preserved in `~/.gemini/antigravity-sync/conflicts/<timestamp>/` (or side-by-side when `Keep both` is selected).
- **Recoverable deletes**: Deleted project files are moved into `.sync-trash/` before removal. Chats are **never** auto-deleted unless you explicitly opt in (`propagateChatDeletes`).

---

## Quick Start

### 1. On Android
- Open **Antigravity** and tap the floating **Sync** button (or go to **Settings → Cloud & File Sync → Open Sync**).
- You can also run `agy-sync status | sync | push | pull | export | import` from the built-in Android terminal or schedule it in `agy-daemon`.

### 2. On Your Laptop (Windows / macOS / Linux)
Requires **Node.js 18+** (zero `npm install` dependencies!).

- **Windows**: Double-click `sync-desktop\start-sync-ui.bat` (opens `http://127.0.0.1:45170`).
- **macOS / Linux**: Run `bash sync-desktop/start-sync-ui.sh`.
- **CLI**:
  ```bash
  node sync-desktop/bin/agy-sync.js ui
  node sync-desktop/bin/agy-sync.js sync
  node sync-desktop/bin/agy-sync.js preview
  node sync-desktop/bin/agy-sync.js export backup.agysync.zip
  node sync-desktop/bin/agy-sync.js import backup.agysync.zip
  node sync-desktop/bin/agy-sync.js watch --interval 15
  ```

---

## Backend Setup Guides

### Option A: GitHub Repository (Fastest Setup)
1. Create a **private** GitHub repository (e.g., `yourname/antigravity-sync`). It can be completely empty—the sync engine initializes it automatically.
2. Create a Fine-Grained Personal Access Token at GitHub **Settings → Developer settings → Personal access tokens → Fine-grained tokens**:
   - **Repository access**: Only select repositories → `yourname/antigravity-sync`
   - **Permissions → Contents**: **Read and write**
3. Enter `yourname/antigravity-sync`, branch (`main`), and the PAT in **both** the Android Sync panel and the Laptop Sync UI, then tap **Test GitHub Connection → Sync Now**.

### Option B: Google Drive
1. In [Google Cloud Console](https://console.cloud.google.com/), create (or select) a project and enable the **Google Drive API**.
2. Configure the **OAuth consent screen** (External → add your Gmail as a Test User).
3. Go to **Credentials → Create Credentials → OAuth client ID → Desktop app**. Copy the **Client ID** (and **Client Secret** if shown).
4. Paste the Client ID (and optional Secret) into **Google Drive** settings on your Laptop and Android, then click **Sign in with Google** (uses local `127.0.0.1` loopback PKCE OAuth—no redirect URI configuration needed).
   - *Tip:* Alternatively, sign in on your laptop and copy the `gdriveRefreshToken` from `~/.gemini/antigravity-sync/config.json` into Android's "Refresh Token" field.

### Option C: Local File (`.agysync.zip`) or Shared Sync Folder
- **Portable Archive**: Tap **Export `.agysync.zip`** on Android (or **Download `.agysync.zip`** on Laptop), transfer via USB / Quick Share / Telegram, and click **Import `.agysync.zip`** on the other device. Chats and files merge cleanly without overwriting unrelated chats.
- **Shared Folder**: Point both devices to a folder already synced by Syncthing, FolderSync, USB storage, or Google Drive Desktop, and tap **Sync Now**.

---

## Multi-Repository Sync (All Projects at Once — Each with Its Own Repo)

You can sync **all Antigravity projects in one click**, even when every project has its **own separate GitHub repository**:

1. **Add Multiple Project Folders on PC**:
   - In the Laptop Sync UI (`http://127.0.0.1:45170`), click **+ Browse Parent Folder** to add folders like `C:\Users\You\Desktop`, `D:\Projects`, or `C:\Work`, **or** click **+ Add Project → Browse…** for individual folders.
   - Click **🔍 Discover All Projects**: automatically scans your Antigravity workspace history (`conversation_summaries.db`), all added parent folders, and `~/.gemini/config/projects/`, and reads each folder's `.git/config` + `.git/HEAD` to auto-fill its GitHub `owner/repo` and branch.
   - Via CLI:
     ```bash
     node sync-desktop/bin/agy-sync.js add-parent "D:\Projects"
     node sync-desktop/bin/agy-sync.js add-project shop-api "C:\Work\shop-api" --repo yourname/shop-api --branch main
     node sync-desktop/bin/agy-sync.js discover
     ```
2. **One PAT Across All Repos (or Optional Per-Repo PAT)**:
   - Paste one GitHub Personal Access Token (with `Contents: Read & Write` on your selected repos, or classic `repo` scope) in the **GitHub (PAT & Chats Repo)** tab. Every project automatically uses it unless you set a custom per-project PAT.
3. **Zero Repo Clutter**:
   - Dedicated project repos sync directly at the **repository root** using native **Git Blob SHA-1** digests (no `sync-manifest.json` committed into your code repos!) and automatically respect each project's `.gitignore`.
4. **Automatic Sync to Android**:
   - When **Share Project Repo List Across Devices** is enabled, your project names and GitHub repo links (never tokens or PC paths) sync via `chats/project-registry.json`.
   - Tap **⇄ Sync All** on Android to sync your Chats + pull the project list + sync every enabled project repository in one tap (auto-landing unmapped repos in `$HOME/.gemini/config/projects/<project>`).
   - Sync a single project anytime with the row's **Sync** button or `agy-sync sync --project <name>`.

---

## Mapping Project Folders Between Laptop & Android
Give a project the **same Project Name** on both devices:
- Laptop: `my-app` → `C:\Users\You\Desktop\my-app`
- Android: `my-app` → `/storage/emulated/0/Projects/my-app` (or leave unmapped on Android to auto-land inside `$HOME/.gemini/config/projects/my-app`).

After pulling new chats on Android, tap **↻ Reload Chats** in the Sync Center to restart the local core so newly synced conversations appear immediately.
