/**
 * DuanOS Google Apps Script Bridge - Code.gs Version 9 (rev3, based on v8)
 * Built from v8 verbatim (GitHub main ba12d65f, 284 lines / 14084 bytes);
 * only FanEar insertions below differ from v8.
 *
 * CHANGES
 * 1. FANEAR_SHEET = '饭耳收件箱', 11 columns:
 *    ['dedupe_id','received_at','date','event_type','chunk_id','title','summary','todos_json','raw_json','status','error']
 * 2. ALLOWED_ACTIONS adds 'fanear.append'; validRequestPayload_ checks 13-field contract.
 * 3. canonicalPayload_ adds 'fanear.append', 13 keys in alphabetical order to match Cloudflare canonicalFanear HMAC.
 * 4. doPost adds 'fanear.append' (inside Lock): dedupe_id primary key, hash-first then version decision, in-place update preserving first received_at.
 * 5. Rev3 (Grok independent review P0, 2026-12-01; Gemini Neon-high rewrite):
 *    - Hash-derived versionMs ABANDONED. No stable timestamp -> Cloudflare sends versionMs = 0
 *      (incomparable). Never nowMs, never any hash-derived number in a size comparison.
 *      Hash only answers "did it change", never "which is newer".
 *    - doPost decision, in order: (a) hash equal (both non-empty) -> unchanged, regardless of
 *      versionMs; (b) either versionMs == 0 or old version missing (-1) -> skip comparison,
 *      accept incoming (last-arrival wins), write back new hash + versionMs;
 *      (c) both versionMs > 0 -> new <= old returns unchanged (no write), new > old updates.
 *    - Legacy rows without 'fanear:hash:<dedupeId>': backfill old payloadHash from raw_json
 *      (fanearRowPayloadHash_) inside the Lock; if it cannot be recovered, old hash stays
 *      unknown and the incoming hash is NEVER used as the old hash.
 *    - fanearOldVersionMs_ reads only PropertiesService 'fanear:ver:<dedupeId>'; rawJson never
 *      participates in version comparison.
 *    - done -> pending keeps downgradedFromDone; downstream Notion MUST upsert by dedupeId
 *      (never create a new page per Sheets update), otherwise downgrades and versionMs == 0
 *      updates will duplicate pages in Notion.
 * 6. todosJson missing counts as "[]" for HMAC and storage; header mismatch throws SHEET_NOT_WRITTEN;
 *    formula-injection guard prefixes ' for values starting = + - @; done -> pending flags downgradedFromDone.
 *
 * UNRESOLVED (needs real phone push): real eventType values; whether chunkId is globally unique;
 * whether chunkId stays stable after re-send / edit.
 */

const LEDGER_SHEET = '记账流水';
const REVIEW_SHEET = '复盘收件箱';
const REVIEW_HEADERS = ['id', 'date', 'content', 'recordedAt', 'state', 'retryCount', 'notionPageUrl', 'error', 'updatedAt'];
const FANEAR_SHEET = '饭耳收件箱';
const FANEAR_HEADERS = ['dedupe_id', 'received_at', 'date', 'event_type', 'chunk_id', 'title', 'summary', 'todos_json', 'raw_json', 'status', 'error'];
const ALLOWED_ACTIONS = ['ledger.append', 'ledger.receipt', 'ledger.void', 'ledger.list', 'review.append', 'review.status', 'fanear.append'];
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const SAFE_ERROR_CODES = ['NOT_CONFIGURED', 'STALE_REQUEST', 'INVALID_REQUEST', 'INVALID_SIGNATURE', 'LEDGER_SHEET_NOT_FOUND', 'SHEET_NOT_WRITTEN', 'NOT_FOUND'];

function safeErrorCode_(error) {
  return error && typeof error.message === 'string' && SAFE_ERROR_CODES.indexOf(error.message) >= 0 ? error.message : 'BRIDGE_REQUEST_FAILED';
}

function output_(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}

function canonicalPayload_(p, action) {
  if (action === 'review.append') {
    return JSON.stringify({ id: p.id, date: p.date, content: p.content, recordedAt: p.recordedAt });
  }
  if (action === 'review.status') {
    return JSON.stringify({ ids: p.ids });
  }
  if (action === 'ledger.list') {
    return JSON.stringify({ since: p.since });
  }
  if (action === 'fanear.append') {
    var todosJson = p.todosJson === undefined ? '[]' : p.todosJson;
    return JSON.stringify({
      chunkId: p.chunkId,
      date: p.date,
      dedupeId: p.dedupeId,
      error: p.error,
      eventType: p.eventType,
      payloadHash: p.payloadHash,
      rawJson: p.rawJson,
      receivedAt: p.receivedAt,
      status: p.status,
      summary: p.summary,
      title: p.title,
      todosJson: todosJson,
      versionMs: p.versionMs
    });
  }
  return JSON.stringify({ id: p.id, date: p.date, type: p.type, category: p.category, amountCents: p.amountCents, account: p.account, content: p.content, note: p.note, counterpartyAccount: p.counterpartyAccount, recordedAt: p.recordedAt });
}

function canonicalMessage_(request) {
  return request.timestamp + '\n' + request.requestId + '\n' + request.action + '\n' + canonicalPayload_(request.payload, request.action);
}

function signature_(secret, message) {
  // computeHmacSha256Signature converts plain strings to bytes as ASCII, which
  // replaces every non-ASCII character with '?'. Sign explicit UTF-8 bytes so
  // Chinese ledger content verifies the same way Node computes it.
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(Utilities.newBlob(message).getBytes(), Utilities.newBlob(secret).getBytes())).replace(/=+$/, '');
}

function constantTimeEqual_(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length) return false;
  var difference = 0;
  for (var i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

function validPayload_(p, requestId) {
  if (!p || p.id !== requestId || !/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date) || ['支出', '收入', '转账'].indexOf(p.type) < 0) return false;
  var parts = p.date.split('-').map(Number); var date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  if (date.toISOString().slice(0, 10) !== p.date) return false;
  if (!Number.isInteger(p.amountCents) || p.amountCents <= 0 || p.amountCents > 10000000000) return false;
  var strings = ['category', 'account', 'content', 'note', 'counterpartyAccount', 'recordedAt'];
  for (var i = 0; i < strings.length; i++) if (typeof p[strings[i]] !== 'string' || p[strings[i]].length > 4000) return false;
  if (p.account.trim().length === 0 || p.content.trim().length === 0 || isNaN(Date.parse(p.recordedAt))) return false;
  if (p.type === '转账' && (p.counterpartyAccount.trim().length === 0 || p.account.trim() === p.counterpartyAccount.trim())) return false;
  return true;
}

function validReviewPayload_(p, requestId) {
  if (!p || p.id !== requestId || !/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) return false;
  if (typeof p.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.date)) return false;
  var parts = p.date.split('-').map(Number); var date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  if (date.toISOString().slice(0, 10) !== p.date) return false;
  if (typeof p.content !== 'string' || p.content.length > 4000 || p.content.trim().length === 0) return false;
  if (typeof p.recordedAt !== 'string' || p.recordedAt.length > 4000 || isNaN(Date.parse(p.recordedAt))) return false;
  return true;
}

function validReviewStatusPayload_(p, requestId) {
  if (!p || typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) return false;
  if (!Array.isArray(p.ids) || p.ids.length > 100) return false;
  for (var i = 0; i < p.ids.length; i++) {
    if (typeof p.ids[i] !== 'string' || p.ids[i] === '__proto__' || !/^[A-Za-z0-9_-]{1,128}$/.test(p.ids[i])) return false;
  }
  return true;
}

function validListPayload_(p, requestId) {
  if (!p || typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) return false;
  if (typeof p.since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.since)) return false;
  var parts = p.since.split('-').map(Number); var date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  if (date.toISOString().slice(0, 10) !== p.since) return false;
  return true;
}

function validFanearPayload_(p, requestId) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) return false;
  if (typeof p.dedupeId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(p.dedupeId)) return false;
  if (typeof p.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.date)) return false;
  var parts = p.date.split('-').map(Number);
  var date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  if (date.toISOString().slice(0, 10) !== p.date) return false;
  if (['pending', 'pending_updated', 'done', 'error'].indexOf(p.status) < 0) return false;
  if (!Number.isInteger(p.versionMs) || p.versionMs < 0) return false;
  var requiredStrings = ['chunkId', 'error', 'eventType', 'payloadHash', 'rawJson', 'receivedAt', 'summary', 'title'];
  for (var i = 0; i < requiredStrings.length; i++) {
    if (typeof p[requiredStrings[i]] !== 'string') return false;
  }
  if (p.todosJson !== undefined && typeof p.todosJson !== 'string') return false;
  return true;
}

function validRequestPayload_(action, p, requestId) {
  if (action === 'review.append') return validReviewPayload_(p, requestId);
  if (action === 'review.status') return validReviewStatusPayload_(p, requestId);
  if (action === 'ledger.list') return validListPayload_(p, requestId);
  if (action === 'fanear.append') return validFanearPayload_(p, requestId);
  return validPayload_(p, requestId);
}

function ledgerRow_(p) {
  return [p.date, p.type, p.category, (p.amountCents / 100).toFixed(2), p.account.trim(), p.content.trim(), p.note.trim(), p.counterpartyAccount.trim(), Utilities.formatDate(new Date(p.recordedAt), 'Asia/Shanghai', 'yyyy-MM-dd HH:mm:ss')];
}

function reviewRow_(p) {
  var now = Utilities.formatDate(new Date(), 'Asia/Shanghai', 'yyyy-MM-dd HH:mm:ss');
  var recordedAt = Utilities.formatDate(new Date(p.recordedAt), 'Asia/Shanghai', 'yyyy-MM-dd HH:mm:ss');
  return [p.id, p.date, p.content.trim(), recordedAt, 'pending', 0, '', '', now];
}

function fanearSafeText_(value) {
  var text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@]/.test(text)) return "'" + text;
  return text;
}

function fanearRow_(p, receivedAt) {
  var todosJson = p.todosJson === undefined ? '[]' : String(p.todosJson);
  var firstReceivedAt = receivedAt === null || receivedAt === undefined ? String(p.receivedAt) : String(receivedAt);
  return [
    String(p.dedupeId),
    firstReceivedAt,
    String(p.date),
    String(p.eventType),
    String(p.chunkId),
    fanearSafeText_(p.title),
    fanearSafeText_(p.summary),
    fanearSafeText_(todosJson),
    fanearSafeText_(p.rawJson),
    String(p.status),
    fanearSafeText_(p.error)
  ];
}

function ensureFanearSheet_(spreadsheet) {
  var sheet = spreadsheet.getSheetByName(FANEAR_SHEET);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(FANEAR_SHEET);
    sheet.getRange(1, 1, 1, FANEAR_HEADERS.length).setValues([FANEAR_HEADERS]);
    return sheet;
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, FANEAR_HEADERS.length).setValues([FANEAR_HEADERS]);
    return sheet;
  }
  var headers = sheet.getRange(1, 1, 1, FANEAR_HEADERS.length).getValues()[0];
  for (var i = 0; i < FANEAR_HEADERS.length; i++) {
    if (cellText_(headers[i]) !== FANEAR_HEADERS[i]) {
      throw new Error('SHEET_NOT_WRITTEN');
    }
  }
  return sheet;
}

function findFanearRow_(sheet, dedupeId, cachedRow) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  var parsedCache = parseInt(cachedRow, 10);
  if (Number.isInteger(parsedCache) && parsedCache >= 2 && parsedCache <= lastRow) {
    var cachedValues = sheet.getRange(parsedCache, 1, 1, FANEAR_HEADERS.length).getValues()[0];
    if (cellText_(cachedValues[0]) === dedupeId) {
      return { row: parsedCache, values: cachedValues };
    }
  }
  var values = sheet.getRange(2, 1, lastRow - 1, FANEAR_HEADERS.length).getValues();
  for (var r = values.length - 1; r >= 0; r--) {
    if (cellText_(values[r][0]) === dedupeId) {
      return { row: r + 2, values: values[r] };
    }
  }
  return null;
}

function fanearRowPayloadHash_(rowValues) {
  // Only for legacy rows without 'fanear:hash:<dedupeId>': try to recover the old
  // payloadHash from column 9 (raw_json, index 8). Returns '' when it cannot be
  // recovered (e.g. raw_json was truncated); the caller must then treat the old
  // hash as unknown and NEVER use the incoming hash as the old hash.
  // This never parses versionMs: version comparison reads only
  // PropertiesService 'fanear:ver:<dedupeId>'.
  if (!rowValues || rowValues.length < 9) return '';
  var rawText = cellText_(rowValues[8]);
  if (!rawText) return '';
  try {
    var parsed = JSON.parse(rawText);
    if (parsed && typeof parsed.payloadHash === 'string' && parsed.payloadHash !== '') {
      return parsed.payloadHash;
    }
  } catch (ignore) {}
  return '';
}

function fanearOldVersionMs_(properties, verKey) {
  // Version comparison reads only PropertiesService 'fanear:ver:<dedupeId>'; rawJson never participates.
  var stored = properties.getProperty(verKey);
  if (stored !== null && stored !== '') {
    var parsed = Number(stored);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return -1;
}

function ensureReviewSheet_(spreadsheet) {
  var sheet = spreadsheet.getSheetByName(REVIEW_SHEET);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(REVIEW_SHEET);
    sheet.getRange(1, 1, 1, REVIEW_HEADERS.length).setValues([REVIEW_HEADERS]);
  } else if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, REVIEW_HEADERS.length).setValues([REVIEW_HEADERS]);
  }
  return sheet;
}

function queryReviewStatuses_(spreadsheetId, ids) {
  var statuses = {};
  for (var i = 0; i < ids.length; i++) {
    statuses[ids[i]] = { state: 'not_found', notionPageUrl: '', error: '' };
  }
  if (ids.length === 0) return statuses;
  var sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(REVIEW_SHEET);
  if (!sheet) return statuses;
  var lastRow = sheet.getLastRow();
  if (lastRow < 1) return statuses;
  var values = sheet.getRange(1, 1, lastRow, REVIEW_HEADERS.length).getValues();
  for (var r = 0; r < values.length; r++) {
    var rowId = cellText_(values[r][0]);
    if (!rowId || (r === 0 && rowId === 'id')) continue;
    if (Object.prototype.hasOwnProperty.call(statuses, rowId)) {
      statuses[rowId] = {
        state: cellText_(values[r][4]),
        notionPageUrl: cellText_(values[r][6]),
        error: cellText_(values[r][7])
      };
    }
  }
  return statuses;
}

function cellText_(value) {
  if (value instanceof Date) return Utilities.formatDate(value, 'Asia/Shanghai', 'yyyy-MM-dd HH:mm:ss');
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function rowsMatch_(row, expected) {
  if (!row || row.length < 9) return false;
  for (var i = 0; i < 9; i++) {
    if (i === 0 && row[0] instanceof Date) {
      // Column A is a date-typed cell: getValues() returns a midnight Date,
      // while ledgerRow_ expects the plain 'yyyy-MM-dd' string.
      if (Utilities.formatDate(row[0], 'Asia/Shanghai', 'yyyy-MM-dd') !== cellText_(expected[0])) return false;
    } else if (i === 3) {
      var a = parseFloat(row[i]); var b = parseFloat(expected[i]);
      if (!isFinite(a) || !isFinite(b) || Math.abs(a - b) > 0.004) return false;
    } else if (cellText_(row[i]) !== cellText_(expected[i])) return false;
  }
  return true;
}

function findLedgerRow_(sheet, expected) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 1) return 0;
  var values = sheet.getRange(1, 1, lastRow, 9).getValues();
  for (var r = values.length - 1; r >= 0; r--) {
    if (rowsMatch_(values[r], expected)) return r + 1;
  }
  return 0;
}

// Keep the nine-column sheet format. Associate only DuanOS writes with
// their request ID. No reverse lookup for historical or ambiguous rows.
function ledgerIdentityKey_(row) {
  var fields = row.map(cellText_);
  fields[3] = Number(fields[3]).toFixed(2);
  var hash = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, JSON.stringify(fields), Utilities.Charset.UTF_8);
  return 'ledger-row:' + Utilities.base64EncodeWebSafe(hash);
}

function indexLedgerRow_(properties, row, id) {
  var key = ledgerIdentityKey_(row);
  var prior = properties.getProperty(key);
  properties.setProperty(key, prior && prior !== id ? 'ambiguous' : id);
}

function listLedgerRows_(spreadsheetId, since, ids) {
  var sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(LEDGER_SHEET);
  if (!sheet) throw new Error('LEDGER_SHEET_NOT_FOUND');
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet.getRange(1, 1, lastRow, 9).getValues();
  var rows = [];
  var props = PropertiesService.getScriptProperties();
  var counts = Object.create(null);
  var keys = [];
  // Skip the header row (r === 0) and fully empty rows (e.g. the known gap at row 256).
  for (var r = values.length - 1; r >= 1; r--) {
    var row = values[r];
    var isEmpty = true;
    for (var i = 0; i < 9; i++) {
      if (cellText_(row[i]) !== '') { isEmpty = false; break; }
    }
    if (isEmpty) continue;
    // Column A is a date-typed cell: getValues() returns a midnight Date.
    var date = row[0] instanceof Date
      ? Utilities.formatDate(row[0], 'Asia/Shanghai', 'yyyy-MM-dd')
      : cellText_(row[0]);
    if (date < since) continue;
    rows.push([
      date,
      cellText_(row[1]),
      cellText_(row[2]),
      cellText_(row[3]),
      cellText_(row[4]),
      cellText_(row[5]),
      cellText_(row[6]),
      cellText_(row[7]),
      row[8] instanceof Date
        ? Utilities.formatDate(row[8], 'Asia/Shanghai', 'yyyy-MM-dd HH:mm:ss')
        : cellText_(row[8])
    ]);
    var key = ledgerIdentityKey_(rows[rows.length - 1]);
    counts[key] = (counts[key] || 0) + 1;
    keys.push(key);
  }
  keys.slice(0, 500).reverse().forEach(function(key) {
    var id = counts[key] === 1 && props.getProperty(key);
    var state = id && id !== 'ambiguous' && props.getProperty('ledger:' + id);
    ids.push(state === 'sheet_written' || state === 'complete' ? id : null);
  });
  return rows.slice(0, 500).reverse();
}

function receiptBody_(p) {
  var prefix = '已写入记账流水：' + p.date + '｜' + p.type + '｜' + (p.amountCents / 100).toFixed(2) + ' 元｜';
  return p.type === '转账' ? prefix + p.account.trim() + ' → ' + p.counterpartyAccount.trim() + '｜' + p.content : prefix + p.content;
}

function doPost(e) {
  try {
    var request = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var properties = PropertiesService.getScriptProperties();
    var secret = properties.getProperty('DUANOS_BRIDGE_SECRET');
    if (!secret || secret.length < 32) throw new Error('NOT_CONFIGURED');
    if (!Number.isFinite(request.timestamp) || Math.abs(Date.now() - request.timestamp) > MAX_CLOCK_SKEW_MS) throw new Error('STALE_REQUEST');
    if (ALLOWED_ACTIONS.indexOf(request.action) < 0 || !validRequestPayload_(request.action, request.payload, request.requestId)) throw new Error('INVALID_REQUEST');
    if (!constantTimeEqual_(signature_(secret, canonicalMessage_(request)), request.signature)) throw new Error('INVALID_SIGNATURE');
    if (request.action === 'review.status') {
      var spreadsheetId = properties.getProperty('SPREADSHEET_ID');
      if (!spreadsheetId) throw new Error('NOT_CONFIGURED');
      return output_({ ok: true, statuses: queryReviewStatuses_(spreadsheetId, request.payload.ids) });
    }
    if (request.action === 'ledger.list') {
      var spreadsheetId = properties.getProperty('SPREADSHEET_ID');
      if (!spreadsheetId) throw new Error('NOT_CONFIGURED');
      var ids = [];
      var listed = listLedgerRows_(spreadsheetId, request.payload.since, ids);
      return output_({ ok: true, rows: listed, ids: ids });
    }
    var lock = LockService.getScriptLock(); lock.waitLock(10000);
    try {
      if (request.action === 'review.append') {
        var reviewKey = 'review:' + request.payload.id;
        if (properties.getProperty(reviewKey)) return output_({ ok: true, duplicate: true });
        var spreadsheetId = properties.getProperty('SPREADSHEET_ID');
        if (!spreadsheetId) throw new Error('NOT_CONFIGURED');
        var sheet = ensureReviewSheet_(SpreadsheetApp.openById(spreadsheetId));
        var targetRow = Math.max(sheet.getLastRow(), 1) + 1;
        sheet.getRange(targetRow, 1, 1, REVIEW_HEADERS.length).setValues([reviewRow_(request.payload)]);
        properties.setProperty(reviewKey, 'pending');
        return output_({ ok: true, duplicate: false });
      }
      if (request.action === 'fanear.append') {
        var spreadsheetId = properties.getProperty('SPREADSHEET_ID');
        if (!spreadsheetId) throw new Error('NOT_CONFIGURED');
        var sheet = ensureFanearSheet_(SpreadsheetApp.openById(spreadsheetId));
        var p = request.payload;
        var rowKey = 'fanear:' + p.dedupeId;
        var verKey = 'fanear:ver:' + p.dedupeId;
        var hashKey = 'fanear:hash:' + p.dedupeId;
        var incomingHash = typeof p.payloadHash === 'string' && p.payloadHash !== '' ? p.payloadHash : '';
        var existing = findFanearRow_(sheet, p.dedupeId, properties.getProperty(rowKey));
        if (!existing) {
          var targetRow = Math.max(sheet.getLastRow(), 1) + 1;
          try {
            sheet.getRange(targetRow, 1, 1, FANEAR_HEADERS.length).setValues([fanearRow_(p, p.receivedAt)]);
          } catch (writeErr) {
            throw new Error('SHEET_NOT_WRITTEN');
          }
          properties.setProperty(rowKey, String(targetRow));
          properties.setProperty(verKey, String(p.versionMs));
          if (incomingHash !== '') {
            properties.setProperty(hashKey, incomingHash);
          }
          return output_({
            ok: true,
            action: 'created',
            created: true,
            updated: false,
            duplicate: false,
            row: targetRow,
            dedupeId: p.dedupeId,
            status: p.status
          });
        }
        var oldStatus = cellText_(existing.values[9]);
        var oldHash = properties.getProperty(hashKey);
        if (oldHash === null || oldHash === '') {
          var backfilledHash = fanearRowPayloadHash_(existing.values);
          if (backfilledHash !== '') {
            properties.setProperty(hashKey, backfilledHash);
            oldHash = backfilledHash;
          }
        }
        // (a) Hash equal (both non-empty) -> unchanged, regardless of versionMs.
        if (incomingHash !== '' && oldHash !== null && oldHash !== '' && incomingHash === oldHash) {
          properties.setProperty(rowKey, String(existing.row));
          return output_({
            ok: true,
            action: 'unchanged',
            created: false,
            updated: false,
            duplicate: true,
            row: existing.row,
            dedupeId: p.dedupeId,
            status: oldStatus
          });
        }
        // (b)/(c) Compare versions only when both are > 0. Either side 0 or old
        // version missing (-1) means incomparable: accept incoming (last-arrival wins).
        var oldVersionMs = fanearOldVersionMs_(properties, verKey);
        if (p.versionMs > 0 && oldVersionMs > 0 && p.versionMs <= oldVersionMs) {
          properties.setProperty(rowKey, String(existing.row));
          return output_({
            ok: true,
            action: 'unchanged',
            created: false,
            updated: false,
            duplicate: true,
            row: existing.row,
            dedupeId: p.dedupeId,
            status: oldStatus
          });
        }
        var preservedReceivedAt = cellText_(existing.values[1]) || String(p.receivedAt);
        try {
          sheet.getRange(existing.row, 1, 1, FANEAR_HEADERS.length).setValues([fanearRow_(p, preservedReceivedAt)]);
        } catch (updateErr) {
          throw new Error('SHEET_NOT_WRITTEN');
        }
        properties.setProperty(rowKey, String(existing.row));
        properties.setProperty(verKey, String(p.versionMs));
        if (incomingHash !== '') {
          properties.setProperty(hashKey, incomingHash);
        } else {
          properties.deleteProperty(hashKey);
        }
        var downgradedFromDone = oldStatus === 'done' && p.status === 'pending';
        var responseBody = {
          ok: true,
          action: 'updated',
          created: false,
          updated: true,
          duplicate: false,
          row: existing.row,
          dedupeId: p.dedupeId,
          status: p.status
        };
        if (downgradedFromDone) {
          responseBody.downgradedFromDone = true;
          responseBody.note = 'done 行被重发打回 pending，下游 Notion 可能重复建页';
        }
        return output_(responseBody);
      }
      var stateKey = 'ledger:' + request.requestId;
      var state = properties.getProperty(stateKey);
      if (request.action === 'ledger.append') {
        if (state === 'sheet_written' || state === 'sending' || state === 'complete') return output_({ ok: true, duplicate: true });
        var spreadsheetId = properties.getProperty('SPREADSHEET_ID');
        if (!spreadsheetId) throw new Error('NOT_CONFIGURED');
        var sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(LEDGER_SHEET);
        if (!sheet) throw new Error('LEDGER_SHEET_NOT_FOUND');
        // Reserve the slot before writing. Never replay an ambiguous append.
        var expectedRow = ledgerRow_(request.payload);
        if (state && state.indexOf('appending:') === 0) {
          var reserved = Number(state.slice(10));
          if (!Number.isInteger(reserved) || reserved < 1 || reserved > sheet.getLastRow() ||
              !rowsMatch_(sheet.getRange(reserved, 1, 1, 9).getValues()[0], expectedRow)) {
            throw new Error('BRIDGE_REQUEST_FAILED');
          }
          indexLedgerRow_(properties, expectedRow, request.requestId);
          properties.setProperty(stateKey, 'sheet_written');
          return output_({ ok: true, duplicate: true });
        }
        if (state) throw new Error('BRIDGE_REQUEST_FAILED');
        properties.setProperty(stateKey, 'appending:' + (sheet.getLastRow() + 1));
        sheet.appendRow(expectedRow);
        indexLedgerRow_(properties, expectedRow, request.requestId);
        properties.setProperty(stateKey, 'sheet_written');
        return output_({ ok: true, duplicate: false });
      }
      if (request.action === 'ledger.void') {
        if (state === 'voided') return output_({ ok: true, duplicate: true });
        if (state !== 'sheet_written' && state !== 'complete') throw new Error('NOT_FOUND');
        var spreadsheetId = properties.getProperty('SPREADSHEET_ID');
        if (!spreadsheetId) throw new Error('NOT_CONFIGURED');
        var sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(LEDGER_SHEET);
        if (!sheet) throw new Error('LEDGER_SHEET_NOT_FOUND');
        var row = findLedgerRow_(sheet, ledgerRow_(request.payload));
        if (!row) throw new Error('NOT_FOUND');
        sheet.getRange(row, 1, 1, 9).clearContent();
        properties.setProperty(stateKey, 'voided');
        return output_({ ok: true, duplicate: false, voided: true, row: row });
      }
      if (state === 'complete') return output_({ ok: true, duplicate: true });
      if (state !== 'sheet_written') throw new Error('SHEET_NOT_WRITTEN');
      var receiptEmail = properties.getProperty('RECEIPT_EMAIL');
      if (!receiptEmail) throw new Error('NOT_CONFIGURED');
      // A lost completion marker cannot establish delivery. Keep 'sending'
      // until reconciled instead of issuing a second receipt.
      var body = receiptBody_(request.payload);
      properties.setProperty(stateKey, 'sending');
      try {
        MailApp.sendEmail(receiptEmail, 'DuanOS 记账成功回执', body);
      } catch (mailFailure) {
        properties.setProperty(stateKey, 'sheet_written');
        throw mailFailure;
      }
      properties.setProperty(stateKey, 'complete');
      return output_({ ok: true, duplicate: false });
    } finally { lock.releaseLock(); }
  } catch (error) {
    var code = safeErrorCode_(error);
    console.error('Bridge request failed: %s', code);
    return output_({ ok: false, error: code });
  }
}
