const LEDGER_SHEET = '记账流水';
const REVIEW_SHEET = '复盘收件箱';
const REVIEW_HEADERS = ['id', 'date', 'content', 'recordedAt', 'state', 'retryCount', 'notionPageUrl', 'error', 'updatedAt'];
const ALLOWED_ACTIONS = ['ledger.append', 'ledger.receipt', 'ledger.void', 'ledger.list', 'review.append', 'review.status'];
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

function validRequestPayload_(action, p, requestId) {
  if (action === 'review.append') return validReviewPayload_(p, requestId);
  if (action === 'review.status') return validReviewStatusPayload_(p, requestId);
  if (action === 'ledger.list') return validListPayload_(p, requestId);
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

function listLedgerRows_(spreadsheetId, since) {
  var sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(LEDGER_SHEET);
  if (!sheet) throw new Error('LEDGER_SHEET_NOT_FOUND');
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet.getRange(1, 1, lastRow, 9).getValues();
  var rows = [];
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
    if (rows.length >= 500) break;
  }
  return rows.reverse();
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
      return output_({ ok: true, rows: listLedgerRows_(spreadsheetId, request.payload.since) });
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
      var stateKey = 'ledger:' + request.requestId;
      var state = properties.getProperty(stateKey);
      if (request.action === 'ledger.append') {
        if (state === 'sheet_written' || state === 'complete') return output_({ ok: true, duplicate: true });
        var spreadsheetId = properties.getProperty('SPREADSHEET_ID');
        if (!spreadsheetId) throw new Error('NOT_CONFIGURED');
        var sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(LEDGER_SHEET);
        if (!sheet) throw new Error('LEDGER_SHEET_NOT_FOUND');
        sheet.appendRow(ledgerRow_(request.payload));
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
      MailApp.sendEmail(receiptEmail, 'DuanOS 记账成功回执', receiptBody_(request.payload));
      properties.setProperty(stateKey, 'complete');
      return output_({ ok: true, duplicate: false });
    } finally { lock.releaseLock(); }
  } catch (error) {
    var code = safeErrorCode_(error);
    console.error('Bridge request failed: %s', code);
    return output_({ ok: false, error: code });
  }
}
