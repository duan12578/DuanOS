const LEDGER_SHEET = '记账流水';
const ALLOWED_ACTIONS = ['ledger.append', 'ledger.receipt', 'ledger.void'];
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const SAFE_ERROR_CODES = ['NOT_CONFIGURED', 'STALE_REQUEST', 'INVALID_REQUEST', 'INVALID_SIGNATURE', 'LEDGER_SHEET_NOT_FOUND', 'SHEET_NOT_WRITTEN', 'NOT_FOUND'];

function safeErrorCode_(error) {
  return error && typeof error.message === 'string' && SAFE_ERROR_CODES.indexOf(error.message) >= 0 ? error.message : 'BRIDGE_REQUEST_FAILED';
}

function output_(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}

function canonicalPayload_(p) {
  return JSON.stringify({ id: p.id, date: p.date, type: p.type, category: p.category, amountCents: p.amountCents, account: p.account, content: p.content, note: p.note, counterpartyAccount: p.counterpartyAccount, recordedAt: p.recordedAt });
}

function canonicalMessage_(request) {
  return request.timestamp + '\n' + request.requestId + '\n' + request.action + '\n' + canonicalPayload_(request.payload);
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

function ledgerRow_(p) {
  return [p.date, p.type, p.category, (p.amountCents / 100).toFixed(2), p.account.trim(), p.content.trim(), p.note.trim(), p.counterpartyAccount.trim(), Utilities.formatDate(new Date(p.recordedAt), 'Asia/Shanghai', 'yyyy-MM-dd HH:mm:ss')];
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
    if (ALLOWED_ACTIONS.indexOf(request.action) < 0 || !validPayload_(request.payload, request.requestId)) throw new Error('INVALID_REQUEST');
    if (!constantTimeEqual_(signature_(secret, canonicalMessage_(request)), request.signature)) throw new Error('INVALID_SIGNATURE');
    var lock = LockService.getScriptLock(); lock.waitLock(10000);
    try {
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
