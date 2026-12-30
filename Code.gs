/**
 * Private Notes — Google Apps Script backend
 * ==========================================
 * Stores ONE client-side-encrypted vault blob plus an auth verifier in a
 * sheet named "PrivateNotesData" inside the spreadsheet this script is
 * bound to. The Sheet only ever holds ciphertext: notes are encrypted in
 * the browser (WebCrypto PBKDF2 + AES-GCM) before they are sent here.
 *
 * The browser derives two separate values from the password:
 *   1. an encryption key (never leaves the browser), and
 *   2. an auth token (sent here; only its SHA-256 hash is stored).
 * This script never receives the password or the encryption key.
 *
 * API (POST JSON, Content-Type text/plain to avoid CORS preflight):
 *   {action:"status"}                                  -> {ok, initialized, saltAuth, saltEnc, iterations}
 *   {action:"setup", saltAuth, saltEnc, iterations, authToken, vault}
 *   {action:"load", authToken}                         -> {ok, vault, version}
 *   {action:"save", authToken, vault, baseVersion}     -> {ok, version} | {ok:false, error:"conflict", version}
 *   {action:"changePassword", authToken, newSaltAuth, newSaltEnc, iterations, newAuthToken, vault}
 *
 * Photo actions (all require the same authToken + lockout as load/save):
 *   {action:"uploadPhoto", authToken, id, data}   data = base64 ciphertext
 *        -> stored as photo-<id>.bin in Drive folder "Private Notes Photos"
 *   {action:"getPhoto", authToken, fileId}        -> {ok, data}  (that folder only)
 *   {action:"deletePhoto", authToken, fileId}     -> trashes the file (that folder only)
 *   {action:"listDrivePhotos", authToken, query, pageToken}
 *        -> recent image files from the user's Drive (read-only listing;
 *           the encrypted .bin files are never included)
 *   {action:"getDrivePhoto", authToken, fileId, thumbnail}
 *        -> {ok, data, mime} base64 of an existing Drive image (read-only)
 *
 * Uploaded-in-app photos are encrypted in the browser before upload, so
 * Drive only holds ciphertext. Existing Drive photos browsed through
 * listDrivePhotos/getDrivePhoto are the user's normal Drive files and are
 * NOT encrypted by this app; they are only read, never modified.
 *
 * doGet returns a small health/status JSON (no vault data).
 */

var SHEET_NAME = 'PrivateNotesData';
var MAX_FAILURES = 5;          // failed unlock attempts before lockout
var LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
var MAX_VAULT_CHARS = 9000000; // stay well under Sheets cell limits (~10M chars/cell)
var PHOTOS_FOLDER_NAME = 'Private Notes Photos';
var MAX_PHOTO_B64_CHARS = 14000000;   // ~10.5MB of ciphertext per uploaded photo
var MAX_DRIVE_PHOTO_BYTES = 15 * 1024 * 1024; // full-view cap for Drive photos
var MAX_DRIVE_THUMB_BYTES = 4 * 1024 * 1024;  // only inline-scale small files
var DRIVE_PAGE_SIZE = 24;
var DRIVE_SCAN_LIMIT = 1000;          // newest matches considered per listing

function doGet() {
  var data = readAll_();
  return json_({
    ok: true,
    app: 'PrivateNotes',
    version: 4,
    features: ['notes', 'photos', 'drivePhotos'],
    initialized: data.initialized === '1'
  });
}

/**
 * Run this ONCE from the Apps Script editor (select authorizeDriveAccess
 * in the function dropdown and press Run) and approve the Google consent
 * screen. The photo features use DriveApp, which needs Drive permission
 * granted to this script; without it photo actions fail with an
 * authorization error even though notes keep working.
 */
function authorizeDriveAccess() {
  var folder = getPhotosFolder_(true);
  Logger.log('Drive access OK. Photos folder: ' + folder.getName() + ' (' + folder.getId() + ')');
  return folder.getId();
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var req = {};
    try {
      req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    } catch (err) {
      return json_({ ok: false, error: 'bad_request', message: 'Invalid JSON.' });
    }

    switch (req.action) {
      case 'status': return handleStatus_();
      case 'setup': return handleSetup_(req);
      case 'load': return handleLoad_(req);
      case 'save': return handleSave_(req);
      case 'changePassword': return handleChangePassword_(req);
      case 'uploadPhoto': return handleUploadPhoto_(req);
      case 'getPhoto': return handleGetPhoto_(req);
      case 'deletePhoto': return handleDeletePhoto_(req);
      case 'listDrivePhotos': return handleListDrivePhotos_(req);
      case 'getDrivePhoto': return handleGetDrivePhoto_(req);
      default:
        return json_({ ok: false, error: 'bad_request', message: 'Unknown action.' });
    }
  } catch (err) {
    return json_({ ok: false, error: 'server_error', message: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

/* ---------------- handlers ---------------- */

function handleStatus_() {
  var d = readAll_();
  if (d.initialized !== '1') {
    return json_({ ok: true, initialized: false });
  }
  // Salts and iteration count are not secret; the browser needs them to
  // derive the auth token and encryption key from the typed password.
  return json_({
    ok: true,
    initialized: true,
    saltAuth: d.saltAuth || '',
    saltEnc: d.saltEnc || '',
    iterations: Number(d.iterations || 310000)
  });
}

function handleSetup_(req) {
  var d = readAll_();
  if (d.initialized === '1') {
    return json_({ ok: false, error: 'already_initialized', message: 'Password is already set. Unlock instead.' });
  }
  var bad = validateSetupFields_(req.saltAuth, req.saltEnc, req.iterations, req.authToken, req.vault);
  if (bad) return bad;

  writeAll_({
    initialized: '1',
    saltAuth: String(req.saltAuth),
    saltEnc: String(req.saltEnc),
    iterations: String(Number(req.iterations)),
    verifier: sha256Hex_(String(req.authToken)),
    vault: String(req.vault),
    version: '1',
    failures: '0',
    lockedUntil: '0',
    updatedAt: new Date().toISOString()
  });
  return json_({ ok: true, version: 1 });
}

function handleLoad_(req) {
  var d = readAll_();
  var auth = checkAuth_(d, req.authToken);
  if (!auth.ok) return auth.response;
  return json_({ ok: true, vault: d.vault || '', version: Number(d.version || 0) });
}

function handleSave_(req) {
  var d = readAll_();
  var auth = checkAuth_(d, req.authToken);
  if (!auth.ok) return auth.response;

  if (typeof req.vault !== 'string' || !req.vault) {
    return json_({ ok: false, error: 'bad_request', message: 'Missing vault data.' });
  }
  if (req.vault.length > MAX_VAULT_CHARS) {
    return json_({ ok: false, error: 'too_large', message: 'Notes data is too large for one Sheet cell. Export a backup and remove large notes.' });
  }

  var currentVersion = Number(d.version || 0);
  if (Number(req.baseVersion) !== currentVersion) {
    return json_({
      ok: false,
      error: 'conflict',
      message: 'Notes were changed on another device. Reload to get the latest version before saving.',
      version: currentVersion
    });
  }

  var nextVersion = currentVersion + 1;
  writeAll_({
    vault: req.vault,
    version: String(nextVersion),
    updatedAt: new Date().toISOString()
  });
  return json_({ ok: true, version: nextVersion });
}

function handleChangePassword_(req) {
  var d = readAll_();
  var auth = checkAuth_(d, req.authToken);
  if (!auth.ok) return auth.response;

  var bad = validateSetupFields_(req.newSaltAuth, req.newSaltEnc, req.iterations, req.newAuthToken, req.vault);
  if (bad) return bad;

  var nextVersion = Number(d.version || 0) + 1;
  writeAll_({
    saltAuth: String(req.newSaltAuth),
    saltEnc: String(req.newSaltEnc),
    iterations: String(Number(req.iterations)),
    verifier: sha256Hex_(String(req.newAuthToken)),
    vault: String(req.vault),
    version: String(nextVersion),
    failures: '0',
    lockedUntil: '0',
    updatedAt: new Date().toISOString()
  });
  return json_({ ok: true, version: nextVersion });
}


/* ---------------- photos ----------------
 * Uploaded-in-app photos: the browser compresses the image, encrypts the
 * bytes with a random photo master key that lives inside the encrypted
 * vault, and sends only ciphertext here. Files land in the Drive folder
 * "Private Notes Photos" as photo-<id>.bin with no name/caption metadata,
 * so Drive reveals nothing about the photo. Changing the password only
 * re-encrypts the vault (which carries the photo key), so photos keep
 * working across password changes.
 *
 * Browsed Drive photos are the user's existing, unencrypted Drive image
 * files. Those handlers are strictly read-only.
 */

function requireAuth_(req) {
  var auth = checkAuth_(readAll_(), req.authToken);
  return auth.ok ? null : auth.response;
}

function validId_(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id);
}

function getPhotosFolder_(createIfMissing) {
  var it = DriveApp.getFoldersByName(PHOTOS_FOLDER_NAME);
  while (it.hasNext()) {
    var folder = it.next();
    if (!folder.isTrashed()) return folder;
  }
  return createIfMissing ? DriveApp.createFolder(PHOTOS_FOLDER_NAME) : null;
}

function fileInFolderId_(file, folderId) {
  if (!folderId) return false;
  var parents = file.getParents();
  while (parents.hasNext()) {
    if (parents.next().getId() === folderId) return true;
  }
  return false;
}

function fileInPhotosFolder_(file) {
  var folder = getPhotosFolder_(false);
  return folder ? fileInFolderId_(file, folder.getId()) : false;
}

function handleUploadPhoto_(req) {
  var denied = requireAuth_(req);
  if (denied) return denied;
  if (!validId_(req.id)) {
    return json_({ ok: false, error: 'bad_request', message: 'Invalid photo id.' });
  }
  // Accept dataB64 as an alias for data (belt-and-braces for older/newer
  // frontends); the current frontend sends only data.
  var photoData = (typeof req.data === 'string' && req.data) ? req.data : req.dataB64;
  if (typeof photoData !== 'string' || !photoData) {
    return json_({ ok: false, error: 'bad_request', message: 'Missing photo data.' });
  }
  if (photoData.length > MAX_PHOTO_B64_CHARS) {
    return json_({ ok: false, error: 'too_large', message: 'Photo is too large after compression. Try a smaller image.' });
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(photoData)) {
    return json_({ ok: false, error: 'bad_request', message: 'Photo data is not valid base64.' });
  }
  var bytes;
  try { bytes = Utilities.base64Decode(photoData); }
  catch (err) { return json_({ ok: false, error: 'bad_request', message: 'Photo data could not be decoded.' }); }
  var folder = getPhotosFolder_(true);
  var blob = Utilities.newBlob(bytes, 'application/octet-stream', 'photo-' + req.id + '.bin');
  var file = folder.createFile(blob);
  return json_({ ok: true, fileId: file.getId(), size: file.getSize() });
}

function getOwnedPhotoFile_(req) {
  if (!validId_(req.fileId)) {
    return { response: json_({ ok: false, error: 'bad_request', message: 'Invalid file id.' }) };
  }
  var file;
  try { file = DriveApp.getFileById(req.fileId); }
  catch (err) { return { response: json_({ ok: false, error: 'not_found', message: 'Photo file not found in Drive.' }) }; }
  // Only ciphertext files this app put in its own folder may be read or
  // deleted through these actions — never arbitrary Drive files.
  if (file.isTrashed() || !/\.bin$/.test(file.getName()) || !fileInPhotosFolder_(file)) {
    return { response: json_({ ok: false, error: 'not_found', message: 'Photo file not found in the Private Notes Photos folder.' }) };
  }
  return { file: file };
}

function handleGetPhoto_(req) {
  var denied = requireAuth_(req);
  if (denied) return denied;
  var owned = getOwnedPhotoFile_(req);
  if (!owned.file) return owned.response;
  if (owned.file.getSize() > MAX_PHOTO_B64_CHARS) {
    return json_({ ok: false, error: 'too_large', message: 'Stored photo is too large to load.' });
  }
  return json_({ ok: true, data: Utilities.base64Encode(owned.file.getBlob().getBytes()) });
}

function handleDeletePhoto_(req) {
  var denied = requireAuth_(req);
  if (denied) return denied;
  var owned = getOwnedPhotoFile_(req);
  if (!owned.file) return owned.response;
  owned.file.setTrashed(true);
  return json_({ ok: true });
}

function handleListDrivePhotos_(req) {
  var denied = requireAuth_(req);
  if (denied) return denied;
  var query = String(req.query || '').replace(/['\\]/g, ' ').trim().slice(0, 100);
  var offset = Math.max(0, parseInt(req.pageToken, 10) || 0);
  var q = "mimeType contains 'image/' and trashed = false";
  if (query) q += " and title contains '" + query + "'";
  var photosFolder = getPhotosFolder_(false);
  var photosFolderId = photosFolder ? photosFolder.getId() : null;
  var it = DriveApp.searchFiles(q);
  var matches = [];
  while (it.hasNext() && matches.length < DRIVE_SCAN_LIMIT) {
    var file = it.next();
    var mime = file.getMimeType() || '';
    if (mime.indexOf('image/') !== 0) continue;
    if (/\.bin$/i.test(file.getName())) continue; // encrypted uploads, never listed here
    if (fileInFolderId_(file, photosFolderId)) continue;
    matches.push(file);
  }
  matches.sort(function (a, b) { return b.getLastUpdated().getTime() - a.getLastUpdated().getTime(); });
  var page = matches.slice(offset, offset + DRIVE_PAGE_SIZE);
  var nextOffset = offset + page.length;
  return json_({
    ok: true,
    files: page.map(function (f) {
      return {
        fileId: f.getId(),
        name: f.getName(),
        mime: f.getMimeType(),
        size: f.getSize(),
        createdAt: f.getDateCreated().toISOString(),
        updatedAt: f.getLastUpdated().toISOString()
      };
    }),
    nextPageToken: nextOffset < matches.length ? String(nextOffset) : '',
    total: matches.length
  });
}

function handleGetDrivePhoto_(req) {
  var denied = requireAuth_(req);
  if (denied) return denied;
  if (!validId_(req.fileId)) {
    return json_({ ok: false, error: 'bad_request', message: 'Invalid file id.' });
  }
  var file;
  try { file = DriveApp.getFileById(req.fileId); }
  catch (err) { return json_({ ok: false, error: 'not_found', message: 'File not found in Drive.' }); }
  var mime = file.getMimeType() || '';
  if (file.isTrashed() || mime.indexOf('image/') !== 0) {
    return json_({ ok: false, error: 'not_image', message: 'That Drive file is not an image.' });
  }
  if (req.thumbnail) {
    var thumb = null;
    try { thumb = file.getThumbnail(); } catch (err) { thumb = null; }
    if (thumb) {
      return json_({ ok: true, thumbnail: true, mime: thumb.getContentType() || 'image/jpeg', data: Utilities.base64Encode(thumb.getBytes()) });
    }
    if (file.getSize() > MAX_DRIVE_THUMB_BYTES) {
      return json_({ ok: false, error: 'no_thumbnail', message: 'No thumbnail available for this large photo. Tap to view it.' });
    }
    // Small file: fall through and return the image itself as its thumbnail.
  } else if (file.getSize() > MAX_DRIVE_PHOTO_BYTES) {
    return json_({ ok: false, error: 'too_large', message: 'This Drive photo is larger than 15 MB, so it cannot be opened here. Open it in Google Drive instead.' });
  }
  var blob = file.getBlob();
  return json_({ ok: true, thumbnail: !!req.thumbnail, mime: mime, data: Utilities.base64Encode(blob.getBytes()) });
}

/* ---------------- auth + lockout ---------------- */

function checkAuth_(d, authToken) {
  if (d.initialized !== '1') {
    return { ok: false, response: json_({ ok: false, error: 'not_initialized', message: 'No password has been set yet.' }) };
  }

  var now = Date.now();
  var lockedUntil = Number(d.lockedUntil || 0);
  if (lockedUntil > now) {
    return {
      ok: false,
      response: json_({
        ok: false,
        error: 'locked_out',
        message: 'Too many wrong attempts. Try again later.',
        retryAfterSeconds: Math.ceil((lockedUntil - now) / 1000)
      })
    };
  }

  var presented = sha256Hex_(String(authToken || ''));
  if (!timingSafeEqual_(presented, d.verifier || '')) {
    var failures = Number(d.failures || 0) + 1;
    var update = { failures: String(failures) };
    var response;
    if (failures >= MAX_FAILURES) {
      update.lockedUntil = String(now + LOCKOUT_MS);
      update.failures = '0';
      response = json_({
        ok: false,
        error: 'locked_out',
        message: 'Too many wrong attempts. Locked for 15 minutes.',
        attemptsLeft: 0,
        retryAfterSeconds: Math.ceil(LOCKOUT_MS / 1000)
      });
    } else {
      response = json_({
        ok: false,
        error: 'wrong_password',
        message: 'Wrong password.',
        attemptsLeft: MAX_FAILURES - failures
      });
    }
    writeAll_(update);
    return { ok: false, response: response };
  }

  if (Number(d.failures || 0) !== 0 || lockedUntil !== 0) {
    writeAll_({ failures: '0', lockedUntil: '0' });
  }
  return { ok: true };
}

function validateSetupFields_(saltAuth, saltEnc, iterations, authToken, vault) {
  if (!saltAuth || !saltEnc || !authToken || typeof vault !== 'string' || !vault) {
    return json_({ ok: false, error: 'bad_request', message: 'Missing setup fields.' });
  }
  var iter = Number(iterations);
  if (!iter || iter < 100000 || iter > 2000000) {
    return json_({ ok: false, error: 'bad_request', message: 'Invalid iteration count.' });
  }
  if (String(vault).length > MAX_VAULT_CHARS) {
    return json_({ ok: false, error: 'too_large', message: 'Notes data is too large.' });
  }
  return null;
}

/* ---------------- storage (key/value rows) ---------------- */

function getSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.getRange(1, 1, 1, 2).setValues([['key', 'value']]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function readAll_() {
  var sheet = getSheet_();
  var lastRow = sheet.getLastRow();
  var out = {};
  if (lastRow < 2) return out;
  var rows = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
  for (var i = 0; i < rows.length; i++) {
    var key = String(rows[i][0] || '').trim();
    if (key) out[key] = rows[i][1] === null || rows[i][1] === undefined ? '' : String(rows[i][1]);
  }
  return out;
}

function writeAll_(updates) {
  var sheet = getSheet_();
  var lastRow = sheet.getLastRow();
  var rowByKey = {};
  if (lastRow >= 2) {
    var keys = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < keys.length; i++) {
      var k = String(keys[i][0] || '').trim();
      if (k) rowByKey[k] = i + 2;
    }
  }
  var nextRow = Math.max(lastRow + 1, 2);
  for (var key in updates) {
    if (!Object.prototype.hasOwnProperty.call(updates, key)) continue;
    var row = rowByKey[key];
    if (!row) {
      row = nextRow++;
      rowByKey[key] = row;
      sheet.getRange(row, 1).setValue(key);
    }
    // Plain-text format so long base64/JSON strings are never reinterpreted.
    var cell = sheet.getRange(row, 2);
    cell.setNumberFormat('@');
    cell.setValue(String(updates[key]));
  }
}

/* ---------------- helpers ---------------- */

function sha256Hex_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  var hex = '';
  for (var i = 0; i < bytes.length; i++) {
    var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += ('0' + b.toString(16)).slice(-2);
  }
  return hex;
}

function timingSafeEqual_(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
