# আমার নোট · Private Notes (GitHub Pages + Google Sheet)

A password-protected notes website that **you own completely**:

- **Website:** hosted on your GitHub account (GitHub Pages) — open it from any phone or computer with the link.
- **Data:** stored in your own Google Sheet, **encrypted in your browser** before it is sent. The Sheet only ever contains scrambled ciphertext.
- **Password:** only you know it. It is never sent to Google or GitHub.
- **No Muse dependency:** if you delete Muse, this site and your notes keep working exactly the same.

Files:

| File | What it is |
|---|---|
| `index.html` | The whole notes app (one file, no external libraries). |
| `Code.gs` | Google Apps Script backend that saves/loads the encrypted data in your Sheet. |
| `README.md` | This guide. |

---

## ⚠️ Read these warnings first

1. **Forgotten password = notes gone forever.** Notes are encrypted with your password. There is no reset email and no backdoor. If you forget it, nobody — not Google, not GitHub, not Muse — can read the notes. Keep the password somewhere safe (for example, written down at home or in a password manager).
2. **Set your password immediately after deploying, before sharing the link with anyone.** The first person who opens the site creates the password. Do the whole setup in one sitting and set the password yourself straight away.
3. **Anyone with the link sees the password screen.** They cannot read notes without the password, and after 5 wrong tries the backend locks for 15 minutes — but still, don't post the link publicly.
4. **Exported backups are plain text.** The Export button downloads readable JSON. Keep backup files private.

---

## Part 1 — Create the Google Sheet + backend (about 5 minutes)

1. Go to [sheets.google.com](https://sheets.google.com) signed in with **your** Google account.
2. Create a **blank spreadsheet**. Name it something like `Private Notes Data`.
3. In the spreadsheet menu, click **Extensions → Apps Script**. A code editor opens in a new tab.
4. Delete everything in the editor (the default `function myFunction() {}` code).
5. Open `Code.gs` from this folder, copy **all** of it, and paste it into the Apps Script editor.
6. Click the **Save** icon (💾). Name the project `Private Notes` if it asks.
7. Click **Deploy → New deployment**.
8. Click the gear icon ⚙️ next to "Select type" and choose **Web app**.
9. Fill in:
   - **Description:** `Private Notes backend`
   - **Execute as:** **Me** (your email)
   - **Who has access:** **Anyone**
10. Click **Deploy**.
11. Google will ask you to **authorize** the script. Choose your account, and if you see "Google hasn't verified this app", click **Advanced → Go to Private Notes (unsafe)** — this is your own script, so it is expected — then click **Allow**.
12. Copy the **Web app URL**. It ends with `/exec`, like:
    `https://script.google.com/macros/s/AKfycbx.../exec`

> The script automatically creates a sheet tab named `PrivateNotesData` inside your spreadsheet the first time the website talks to it. Don't rename or edit that tab by hand.

## Part 2 — Put the URL into the website

1. Open `index.html` in a text editor.
2. Near the top of the script you will find:

   ```js
   const CONFIG = {
     APPS_SCRIPT_URL: 'PASTE_YOUR_APPS_SCRIPT_EXEC_URL_HERE'
   };
   ```

3. Replace `PASTE_YOUR_APPS_SCRIPT_EXEC_URL_HERE` with the `/exec` URL you copied, keeping the quotes:

   ```js
   const CONFIG = {
     APPS_SCRIPT_URL: 'https://script.google.com/macros/s/AKfycbx.../exec'
   };
   ```

4. Save the file.

## Part 3 — Publish the website on GitHub Pages

1. Go to [github.com](https://github.com) signed in with **your** GitHub account.
2. Click **+ → New repository**.
3. Repository name: `private-notes` (this becomes part of your link). Set it to **Public** (GitHub Pages on a free account needs a public repo — this is fine, because the repo contains only the app code, **not** your notes or password). Click **Create repository**.
4. On the repo page, click **uploading an existing file** (or **Add file → Upload files**).
5. Upload the updated `index.html` (with your `/exec` URL inside). Click **Commit changes**.
6. Go to **Settings → Pages** in the repo.
7. Under **Build and deployment → Source**, choose **Deploy from a branch**. Branch: **main**, folder: **/ (root)**. Click **Save**.
8. Wait about a minute, then refresh the Pages settings page. Your link appears at the top, like:
   `https://YOUR-USERNAME.github.io/private-notes/`

## Part 4 — First open: set your password NOW

1. Open your GitHub Pages link **immediately**.
2. You should see "First time here — create your password". Create a strong password (at least 8 characters; longer is better), type it again, and submit.
3. Your notes app opens. Write a test note, wait for **Saved ✓**, then lock (🔒) and unlock again to confirm everything works.
4. Bookmark the link on your phone and computer. That link + your password is all you need, from anywhere.

If instead you see "setup not finished yet", the `/exec` URL was not pasted correctly into `index.html` — redo Part 2 and re-upload. If you see a connection error, re-check Part 1 steps 9–11 (Execute as: Me, Access: Anyone, authorization allowed).

---

## How it works (security summary)

- When you type your password, the browser derives **two separate values** with PBKDF2 (310,000 iterations, different random salts):
  - an **encryption key** that never leaves your browser, and
  - an **auth token** sent to Apps Script, which stores only its SHA-256 hash as a verifier.
- All notes are encrypted with **AES-GCM** in the browser. The Google Sheet stores one encrypted blob plus the verifier and salts. Reading the Sheet reveals nothing about your notes.
- The password itself is never sent anywhere and never stored — not in the browser, not in the Sheet, not in GitHub.
- Wrong passwords: the backend counts failures and **locks for 15 minutes after 5 wrong attempts**. The unlock screen tells you how many attempts are left.
- If you edit on two devices at the same time, the second save is refused with a conflict message instead of silently overwriting — lock and unlock to load the latest version.
- Nothing is stored on the device: closing/locking the tab removes the decrypted notes and keys from memory. If the backend is unreachable, the app shows a clear error and never falls back to saving plain text anywhere.

## Everyday use

- **New note:** tap **+ New note**. Everything autosaves (watch for **Saved ✓**).
- **Pin / favourite / archive / trash:** open a note and use the buttons at the top. Trash → **Restore** or **Delete forever**.
- **Tags:** type comma-separated tags in a note; tap a tag chip above the list to filter.
- **Checklist:** add items inside a note and tick them off.
- **Search, sort, grid/list:** top bar and filter row.
- **Settings (⚙️):** theme, accent colour, text size, auto-lock timer, export/import backup, change password.
- **Lock (🔒):** locks instantly. Auto-lock also kicks in after inactivity (default 5 minutes).

## Changing the backend code later

If you ever edit `Code.gs`, you must redeploy: **Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy**. The `/exec` URL stays the same.

## If you forget the password

There is no recovery for the notes — that is the point of the encryption. The only way to start over is to erase everything: open your Google Sheet, delete all rows (except the header) in the `PrivateNotesData` tab, then open the site and create a new password. All old notes are permanently lost when you do this.

## Ownership checklist

- [ ] Sheet + Apps Script are in **your** Google account.
- [ ] Repo + GitHub Pages are in **your** GitHub account.
- [ ] Password set by you, known only to you, stored somewhere safe.
- [ ] A backup export kept somewhere private (optional but recommended).
- [ ] Deleting Muse changes nothing: the site runs on GitHub, the data sits in your Sheet.
