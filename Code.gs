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
 * doGet returns a small health/status JSON (no vault data).
 */

var SHEET_NAME = 'PrivateNotesData';
var MAX_FAILURES = 5;          // failed unlock attempts before lockout
var LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
var MAX_VAULT_CHARS = 9000000; // stay well under Sheets cell limits (~10M chars/cell)

function doGet() {
  var data = readAll_();
  return json_({
    ok: true,
    app: 'PrivateNotes',
    initialized: data.initialized === '1'
  });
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
