// Only these fixed codes may cross the bridge/API/UI error boundaries.
export const bridgeErrorCodes = [
  'BRIDGE_CONFIG_ERROR', 'BRIDGE_SIGN_ERROR', 'BRIDGE_FETCH_ERROR',
  'BRIDGE_HTTP_ERROR', 'BRIDGE_JSON_ERROR', 'BRIDGE_REMOTE_ERROR',
  'BRIDGE_REMOTE_NOT_CONFIGURED', 'BRIDGE_REMOTE_STALE_REQUEST',
  'BRIDGE_REMOTE_INVALID_REQUEST', 'BRIDGE_REMOTE_INVALID_SIGNATURE',
  'BRIDGE_REMOTE_LEDGER_SHEET_NOT_FOUND', 'BRIDGE_REMOTE_SHEET_NOT_WRITTEN',
  'BRIDGE_REMOTE_NOT_FOUND',
] as const;
export type BridgeErrorCode = typeof bridgeErrorCodes[number];

export const cloudErrorCodes = [
  'CLOUD_FETCH_ERROR', 'CLOUD_HTTP_ERROR', 'CLOUD_JSON_ERROR', 'CLOUD_RESPONSE_ERROR',
  'LEDGER_SESSION_ERROR', 'LEDGER_STATE_READ_ERROR',
] as const;

const syncErrorCodes: readonly string[] = [
  ...bridgeErrorCodes, ...cloudErrorCodes, 'SYNC_FAILED', 'ORIGIN_REJECTED', 'UNAUTHENTICATED',
  'INVALID_PAYLOAD', 'INVALID_LEDGER_ENTRY', 'IN_PROGRESS',
];
export function safeSyncErrorCode(value: unknown): string {
  return typeof value === 'string' && syncErrorCodes.includes(value) ? value : 'SYNC_FAILED';
}

export const receiptPendingMessage = '表格已同步，回执邮件待重试';
export function syncErrorLabel(value: unknown): string {
  return value === receiptPendingMessage ? `同步失败 · ${receiptPendingMessage}` : `同步失败（${safeSyncErrorCode(value)}）`;
}

export function reviewErrorLabel(value: unknown): string {
  const detail = typeof value === 'string' ? value.trim() : '';
  return detail ? `整理失败（${detail}）` : '整理失败';
}
