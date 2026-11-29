import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Linking, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import App from '../App';
import { cancel, schedule } from '../src/notifications';
import { makeEntry, recognize } from '../src/domain';
import { bridgeErrorCodes, cloudErrorCodes, receiptPendingMessage } from '../src/sync-errors';

beforeEach(async () => { await AsyncStorage.clear(); jest.clearAllMocks(); global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ ok: true, authenticated: false }) })) as jest.Mock; });
async function openInput(text: string) {
  await waitFor(() => expect(screen.getByLabelText('统一输入入口')).not.toBeDisabled());
  fireEvent.press(screen.getByLabelText('统一输入入口'));
  fireEvent.changeText(screen.getByLabelText('输入内容'), text);
  fireEvent.press(screen.getByText('识别内容'));
  await screen.findByText('核对这条记录');
}
test('ledger saves only after confirmation, updates totals and survives remount', async () => {
  const app = render(<App />);
  await openInput('微信支付午饭25元');
  expect(screen.getByLabelText('金额（元）').props.value).toBe('25');
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  fireEvent.press(screen.getByText('确认保存'));
  await screen.findByText('记账已保存到本机');
  fireEvent.press(screen.getByRole('tab', { name: '数据' }));
  expect(screen.getByText('¥25.00')).toBeTruthy();
  app.unmount(); render(<App />);
  await waitFor(() => expect(screen.getByLabelText('统一输入入口')).not.toBeDisabled());
  fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
  expect(screen.getByText('微信支付午饭25元')).toBeTruthy();
});
test('transfer review shows both accounts and history uses a neutral amount', async () => {
  render(<App />);
  await openInput('工资卡转入微信钱包10元');
  expect(screen.getByText('转账')).toBeTruthy();
  expect(screen.getByLabelText('金额（元）').props.value).toBe('10');
  expect(screen.getByLabelText('转出账户').props.value).toBe('工资卡');
  expect(screen.getByLabelText('转入账户').props.value).toBe('微信零钱');
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  fireEvent.press(screen.getByText('确认保存'));
  await screen.findByText('记账已保存到本机');
  fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
  expect(screen.getByText(/记账 · .* · 工资卡 → 微信零钱/)).toBeTruthy();
  expect(screen.getByText('↔ ¥10.00')).toBeTruthy();
  fireEvent.press(screen.getByRole('tab', { name: '数据' }));
  expect(screen.getAllByText('¥0.00')).toHaveLength(2);
});
test('todo completion works without requesting notification permissions', async () => {
  render(<App />); await openInput('待办：背单词，不需要提醒');
  fireEvent.press(screen.getByText('确认保存'));
  await screen.findByText('待办已保存到本机');
  expect(schedule).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
  fireEvent.press(screen.getByText('标记完成'));
  await screen.findByText('恢复待办');
  const raw = await AsyncStorage.getItem('duanos:entries:v1');
  expect(JSON.parse(raw!)[0].done).toBe(true);
});
test('reminder denial is explicit and does not lose the record', async () => {
  render(<App />); await openInput('2099-09-13 20:00提醒我读书');
  fireEvent.press(screen.getByText('确认保存'));
  await screen.findByText(/通知未开启或当前平台不支持/);
  expect(schedule).toHaveBeenCalledTimes(1);
  fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
  expect(screen.getByText(/通知未安排/)).toBeTruthy();
  expect(screen.getByText('重试通知')).toBeTruthy();
});
test('review saves and AI page truthfully shows disconnected providers', async () => {
  render(<App />); await openInput('每日复盘：今天读完一章书');
  fireEvent.press(screen.getByText('确认保存'));
  await screen.findByText('每日复盘已保存到本机（未连接云端，登录后可同步）');
  fireEvent.press(screen.getByRole('tab', { name: 'AI' }));
  expect(screen.getByText(/当前使用本地模式/)).toBeTruthy();
  fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
  fireEvent.press(screen.getByText('每日复盘', { exact: true }));
  expect(screen.getByText('每日复盘：今天读完一章书')).toBeTruthy();
});
test('owner login changes cloud status without exposing a bridge secret', async () => {
  const originalOS = Platform.OS; Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
  let healthCalls = 0;
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/health') { healthCalls++; return { ok: true, json: async () => ({ ok: true, authenticated: healthCalls > 1 }) }; }
    return { ok: true, json: async () => ({ ok: true, authenticated: true }) };
  }) as jest.Mock;
  try {
    render(<App />); fireEvent.press(screen.getByRole('tab', { name: 'AI' }));
    await screen.findByLabelText('Owner 登录口令'); fireEvent.changeText(screen.getByLabelText('Owner 登录口令'), 'private-passphrase'); fireEvent.press(screen.getByText('登录并启用云同步'));
    await screen.findByText('Owner Session 已登录。记账可经私有桥接同步到 Google Sheets 并发送回执；每日复盘可发送到云端收件箱，由 AI 整理后写入 Notion。');
    expect(screen.queryByText(/APPS_SCRIPT_SHARED_SECRET/)).toBeNull();
  } finally { Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); }
});
test('invalid money blocks persistence and keeps the draft', async () => {
  render(<App />); await openInput('微信支付12.345元');
  fireEvent.press(screen.getByText('确认保存'));
  expect(screen.getByText(/请输入大于 0/)).toBeTruthy();
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  expect(screen.getByLabelText('金额（元）').props.value).toBe('12.345');
});
test('failed storage keeps input and offers retry', async () => {
  render(<App />); await openInput('待办：阅读');
  jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));
  fireEvent.press(screen.getByText('确认保存'));
  await screen.findByText('保存失败，内容仍保留在这里，请重试。');
  fireEvent.press(screen.getByText('确认保存'));
  await screen.findByText('待办已保存到本机');
});
test('scheduled reminder uses one identifier and completion cancels it', async () => {
  jest.mocked(schedule).mockResolvedValueOnce(true);
  render(<App />); await openInput('2099-09-13 20:00提醒我读书');
  fireEvent.press(screen.getByText('确认保存'));
  await screen.findByText('定时提醒已保存到本机，通知已安排');
  const entry = JSON.parse((await AsyncStorage.getItem('duanos:entries:v1'))!)[0];
  expect(entry.notificationId).toBe(entry.id);
  expect(entry.notificationState).toBe('scheduled');
  fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
  fireEvent.press(screen.getByText('标记完成'));
  await screen.findByText('恢复待办');
  expect(cancel).toHaveBeenCalledWith(entry.id);
});
test('corrupt stored data keeps the input entry disabled', async () => {
  await AsyncStorage.setItem('duanos:entries:v1', '{broken');
  jest.clearAllMocks(); render(<App />);
  await screen.findByText(/无法读取本地记录/);
  expect(screen.getByLabelText('统一输入入口')).toBeDisabled();
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();
});

test.each([...bridgeErrorCodes, ...cloudErrorCodes, 'unsafe response', 'unsafe fetch exception', 'HTML HTTP failure', 'HTML success response'])('retry displays and preserves a safe diagnostic: %s', async (failure) => {
  const originalOS = Platform.OS; Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
  const entry = makeEntry(recognize('工资卡转入微信钱包10元'), 'existing-transfer-123');
  const raw = 'https://private.example secret=private-secret signature=private-signature Cookie=private-cookie password=private-password token=private-token';
  const code = failure === 'unsafe fetch exception' ? 'CLOUD_FETCH_ERROR' : failure === 'unsafe response' ? 'SYNC_FAILED' : failure === 'HTML HTTP failure' ? 'CLOUD_HTTP_ERROR' : failure === 'HTML success response' ? 'CLOUD_JSON_ERROR' : failure;
  await AsyncStorage.setItem('duanos:entries:v1', JSON.stringify([entry]));
  let ledgerCalls = 0;
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/health') return { ok: true, json: async () => ({ ok: true, authenticated: true }) };
    expect(String(input)).toBe('/api/ledger');
    expect(JSON.parse(String(init?.body))).toMatchObject({ id: entry.id, type: '转账', amountCents: 1000, account: '工资卡', counterpartyAccount: '微信零钱' });
    ledgerCalls++;
    if (ledgerCalls > 1) return { ok: true, json: async () => ({ ok: true, receiptSent: true }) };
    if (failure === 'unsafe fetch exception') throw new Error(raw);
    if (failure.startsWith('HTML')) return { ok: failure === 'HTML success response', json: async () => { throw new Error(raw); } };
    return { ok: false, json: async () => ({ ok: false, error: failure === 'unsafe response' ? raw : failure, context: raw, stack: raw }) };
  }) as jest.Mock;
  try {
    let app = render(<App />);
    fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
    fireEvent.press(await screen.findByText('重试同步'));
    await screen.findByText(`同步失败（${code}）`);
    expect(screen.getByText(`云同步失败（${code}），本地记录已保留，可在工作台重试`)).toBeTruthy();
    const stored = (await AsyncStorage.getItem('duanos:entries:v1'))!;
    expect(JSON.parse(stored)).toEqual([{ ...entry, syncState: 'error', syncError: code }]);
    expect(stored).not.toContain(raw);
    expect(screen.queryByText(/private-secret|private-signature|private-cookie|private-password|private-token|private\.example/)).toBeNull();
    app.unmount(); app = render(<App />);
    fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
    await screen.findByText(`同步失败（${code}）`);
    fireEvent.press(await screen.findByText('重试同步'));
    await screen.findByText('已同步到 Google Sheets');
    expect(ledgerCalls).toBe(2);
    expect(JSON.parse((await AsyncStorage.getItem('duanos:entries:v1'))!)).toEqual([{ ...entry, syncState: 'synced' }]);
    app.unmount();
  } finally { Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); }
});

test('stored untrusted error text is not rendered', async () => {
  const entry = makeEntry(recognize('微信支付午饭25元'), 'existing-expense-123');
  await AsyncStorage.setItem('duanos:entries:v1', JSON.stringify([{ ...entry, syncState: 'error', syncError: 'https://private.example token=private-token' }]));
  render(<App />); fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
  await screen.findByText('同步失败（SYNC_FAILED）');
  expect(screen.queryByText(/private\.example|private-token/)).toBeNull();
});

test('deleting a synced ledger entry voids the sheet row before removing it locally', async () => {
  const originalOS = Platform.OS; Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
  const entry = { ...makeEntry(recognize('微信支付午饭25元'), 'existing-expense-123'), syncState: 'synced' as const };
  await AsyncStorage.setItem('duanos:entries:v1', JSON.stringify([entry]));
  const voidCalls: unknown[] = [];
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/health') return { ok: true, json: async () => ({ ok: true, authenticated: true }) };
    expect(String(input)).toBe('/api/ledger/void');
    voidCalls.push(JSON.parse(String(init?.body)));
    return { ok: true, json: async () => ({ ok: true, voided: true }) };
  }) as jest.Mock;
  const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    render(<App />);
    fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
    await screen.findByText('云端已连接');
    fireEvent.press(await screen.findByText('删除'));
    await screen.findByText('已撤销，表格中的记录已清除');
    expect(voidCalls).toHaveLength(1);
    expect(voidCalls[0]).toMatchObject({ id: entry.id, type: '支出', amountCents: 2500, account: '微信零钱' });
    expect(await AsyncStorage.getItem('duanos:entries:v1')).toBe('[]');
    expect(confirmSpy).toHaveBeenCalledWith('确定删除这条记录？表格中的记录也会清除。');
  } finally { Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); confirmSpy.mockRestore(); }
});

test('a failed void keeps the synced entry and reports the safe code', async () => {
  const originalOS = Platform.OS; Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
  const entry = { ...makeEntry(recognize('微信支付午饭25元'), 'existing-expense-123'), syncState: 'synced' as const };
  await AsyncStorage.setItem('duanos:entries:v1', JSON.stringify([entry]));
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/health') return { ok: true, json: async () => ({ ok: true, authenticated: true }) };
    return { ok: false, json: async () => ({ ok: false, error: 'BRIDGE_REMOTE_ERROR' }) };
  }) as jest.Mock;
  const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    render(<App />);
    fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
    await screen.findByText('云端已连接');
    fireEvent.press(await screen.findByText('删除'));
    await screen.findByText('撤销失败（BRIDGE_REMOTE_ERROR），表格中的记录未清除，本地记录已保留');
    const stored = JSON.parse((await AsyncStorage.getItem('duanos:entries:v1'))!);
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe(entry.id);
  } finally { Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); confirmSpy.mockRestore(); }
});

test('receipt-pending ledger entry triggers void on delete and skips duplicate sync', async () => {
  const originalOS = Platform.OS; Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
  const entry = { ...makeEntry(recognize('微信支付午饭25元'), 'existing-receipt-pending-123'), syncState: 'error' as const, syncError: receiptPendingMessage };
  await AsyncStorage.setItem('duanos:entries:v1', JSON.stringify([entry]));
  const ledgerCalls: unknown[] = [];
  const voidCalls: unknown[] = [];
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/health') return { ok: true, json: async () => ({ ok: true, authenticated: true }) };
    if (String(input) === '/api/ledger') { ledgerCalls.push(JSON.parse(String(init?.body))); return { ok: true, json: async () => ({ ok: true, receiptSent: true }) }; }
    expect(String(input)).toBe('/api/ledger/void');
    voidCalls.push(JSON.parse(String(init?.body)));
    return { ok: true, json: async () => ({ ok: true, voided: true }) };
  }) as jest.Mock;
  const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    render(<App />);
    fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
    fireEvent.press(await screen.findByText('重试同步'));
    expect(ledgerCalls).toHaveLength(0);
    fireEvent.press(await screen.findByText('删除'));
    await screen.findByText('已撤销，表格中的记录已清除');
    expect(voidCalls).toHaveLength(1);
    expect(voidCalls[0]).toMatchObject({ id: entry.id });
    expect(confirmSpy).toHaveBeenCalledWith('确定删除这条记录？表格中的记录也会清除。');
    expect(await AsyncStorage.getItem('duanos:entries:v1')).toBe('[]');
  } finally { Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); confirmSpy.mockRestore(); }
});

test('deleting a synced ledger entry while logged out warns and lets the user choose', async () => {
  const originalOS = Platform.OS; Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
  const entry = { ...makeEntry(recognize('微信支付午饭25元'), 'existing-logged-out-123'), syncState: 'synced' as const };
  await AsyncStorage.setItem('duanos:entries:v1', JSON.stringify([entry]));
  const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  try {
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('统一输入入口')).not.toBeDisabled());
    fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
    fireEvent.press(await screen.findByText('删除'));
    expect(confirmSpy).toHaveBeenCalledWith('未连接云端，本次仅删除本地记录、不会清除表格。确定删除吗？');
    expect(JSON.parse((await AsyncStorage.getItem('duanos:entries:v1'))!)).toHaveLength(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    fireEvent.press(await screen.findByText('删除'));
    await screen.findByText('已仅删除本地记录，表格中的记录未清除');
    expect(await AsyncStorage.getItem('duanos:entries:v1')).toBe('[]');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  } finally { Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); confirmSpy.mockRestore(); }
});

test('BRIDGE_REMOTE_NOT_FOUND prompts and requires secondary confirmation to delete locally', async () => {
  const originalOS = Platform.OS; Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
  const entry = { ...makeEntry(recognize('微信支付午饭25元'), 'existing-missing-123'), syncState: 'synced' as const };
  await AsyncStorage.setItem('duanos:entries:v1', JSON.stringify([entry]));
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/health') return { ok: true, json: async () => ({ ok: true, authenticated: true }) };
    return { ok: false, json: async () => ({ ok: false, error: 'BRIDGE_REMOTE_NOT_FOUND' }) };
  }) as jest.Mock;
  const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    render(<App />);
    fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
    await screen.findByText('云端已连接');
    fireEvent.press(await screen.findByText('删除'));
    await screen.findByText('表格中未找到对应记录（可能已被手动修改或删除）');
    expect(screen.getByText('仅删除本地记录')).toBeTruthy();
    expect(JSON.parse((await AsyncStorage.getItem('duanos:entries:v1'))!)).toHaveLength(1);
    fireEvent.press(screen.getByText('取消'));
    expect(screen.queryByText('仅删除本地记录')).toBeNull();
    expect(JSON.parse((await AsyncStorage.getItem('duanos:entries:v1'))!)).toHaveLength(1);
    fireEvent.press(await screen.findByText('删除'));
    await screen.findByText('表格中未找到对应记录（可能已被手动修改或删除）');
    fireEvent.press(screen.getByText('仅删除本地记录'));
    await screen.findByText('已仅删除本地记录');
    expect(await AsyncStorage.getItem('duanos:entries:v1')).toBe('[]');
  } finally { Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); confirmSpy.mockRestore(); }
});

test('persist failure during mutation reports generic retry without notification guidance', async () => {
  const entry = makeEntry(recognize('待办：买牛奶，不需要提醒'), 'existing-todo-123');
  await AsyncStorage.setItem('duanos:entries:v1', JSON.stringify([entry]));
  render(<App />);
  await waitFor(() => expect(screen.getByLabelText('统一输入入口')).not.toBeDisabled());
  fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
  jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));
  fireEvent.press(await screen.findByText('标记完成'));
  await screen.findByText('操作未完成，请重试。');
  expect(screen.queryByText(/通知/)).toBeNull();
});

// 需合并进现有 tests/app.ui.test.tsx；依赖该文件既有的 AsyncStorage / expo-crypto / Platform / Testing Library 设置。
describe('每日复盘同步', () => {
  const originalFetch = globalThis.fetch;
  const originalConfirm = globalThis.confirm;
  const originalOpenURL = Linking.openURL;
  const originalOS = Platform.OS;
  beforeEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
  });

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const saveReviewThroughModal = async (content: string) => {
    fireEvent.press(screen.getByLabelText('统一输入入口'));
    fireEvent.changeText(screen.getByLabelText('输入内容'), content);
    fireEvent.press(screen.getByText('识别内容'));
    fireEvent.press(screen.getByText('确认保存'));
  };

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.confirm = originalConfirm;
    Linking.openURL = originalOpenURL;
    Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS });
  });

  it('保存每日复盘后触发 POST /api/review，成功后置为 synced 与 pending_ai', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      if (url === '/api/health') return jsonResponse({ ok: true, authenticated: true });
      if (url === '/api/review') return jsonResponse({ ok: true });
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    render(<App />);
    await waitFor(() => expect(screen.getByText('云端已连接')).toBeTruthy());

    await saveReviewThroughModal('每日复盘：今天完成了核心接口联调');

    await waitFor(() => {
      expect(screen.getByText('每日复盘已发送到云端收件箱，等待 AI 整理写入 Notion')).toBeTruthy();
    });

    const reviewReq = requests.find(r => r.url === '/api/review');
    expect(reviewReq).toBeTruthy();
    expect(reviewReq?.init?.method).toBe('POST');
    const body = JSON.parse(String(reviewReq?.init?.body));
    expect(body).toEqual({
      id: expect.any(String),
      date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      content: '每日复盘：今天完成了核心接口联调',
      recordedAt: expect.any(String),
    });

    fireEvent.press(screen.getByText('工作台'));
    expect(screen.getByText('已送达收件箱 · 待 AI 整理')).toBeTruthy();

    const stored = JSON.parse((await AsyncStorage.getItem('duanos:entries:v1')) || '[]');
    expect(stored[0]).toMatchObject({
      kind: 'review',
      syncState: 'synced',
      reviewState: 'pending_ai',
    });
  });

  it('复盘同步失败时保留本地记录、显示错误码并在工作台支持重试同步', async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') return jsonResponse({ ok: true, authenticated: true });
      if (url === '/api/review') {
        attempts += 1;
        if (attempts === 1) return jsonResponse({ ok: false, error: 'BRIDGE_FETCH_ERROR' }, 502);
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    render(<App />);
    await waitFor(() => expect(screen.getByText('云端已连接')).toBeTruthy());

    await saveReviewThroughModal('每日复盘：网络波动测试');

    await waitFor(() => {
      expect(screen.getByText('复盘同步失败（BRIDGE_FETCH_ERROR），本地记录已保留，可在工作台重试')).toBeTruthy();
    });
    expect(screen.getByText('1 条待同步')).toBeTruthy();

    fireEvent.press(screen.getByText('工作台'));
    expect(screen.getByText('同步失败（BRIDGE_FETCH_ERROR）')).toBeTruthy();

    fireEvent.press(screen.getByText('重试同步'));
    await waitFor(() => {
      expect(screen.getByText('已送达收件箱 · 待 AI 整理')).toBeTruthy();
    });
    expect(attempts).toBe(2);
    expect(screen.getByText('云端已连接')).toBeTruthy();
  });

  it('启动时将卡在 syncing 的条目复位为 error，并支持状态刷新与查看 Notion', async () => {
    await AsyncStorage.setItem('duanos:entries:v1', JSON.stringify([
      {
        id: 'review-stuck-1',
        kind: 'review',
        text: '每日复盘：中途被杀掉的提交',
        createdAt: '2026-11-29T10:00:00.000Z',
        date: '2026-11-29',
        done: false,
        syncState: 'syncing',
      },
      {
        id: 'review-ai-err-1',
        kind: 'review',
        text: '每日复盘：待刷新整理结果',
        createdAt: '2026-11-29T09:00:00.000Z',
        date: '2026-11-29',
        done: false,
        syncState: 'synced',
        reviewState: 'ai_error',
        reviewError: 'MODEL_TIMEOUT',
      },
    ]));

    let openedUrl = '';
    Linking.openURL = (async (url: string) => {
      openedUrl = url;
    }) as typeof Linking.openURL;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/health') return jsonResponse({ ok: true, authenticated: true });
      if (url === '/api/review/status?ids=review-ai-err-1') {
        return jsonResponse({
          ok: true,
          statuses: {
            'review-ai-err-1': {
              state: 'processed',
              notionPageUrl: 'https://www.notion.so/2026-11-29-daily-review',
              error: '',
            },
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    render(<App />);
    await waitFor(() => expect(screen.getByText('1 条待同步')).toBeTruthy());

    fireEvent.press(screen.getByText('工作台'));
    expect(screen.getByText('同步失败（CLOUD_FETCH_ERROR）')).toBeTruthy();
    expect(screen.getByText('整理失败（MODEL_TIMEOUT）')).toBeTruthy();

    fireEvent.press(screen.getByText('重试'));
    await waitFor(() => expect(screen.getAllByText('已整理进 Notion').length).toBeGreaterThan(0));

    fireEvent.press(screen.getByText('在 Notion 查看'));
    await waitFor(() => expect(openedUrl).toBe('https://www.notion.so/2026-11-29-daily-review'));
  });

  it('删除已同步复盘仅删本地记录，不调用远程撤销并给出明确提示', async () => {
    await AsyncStorage.setItem('duanos:entries:v1', JSON.stringify([
      {
        id: 'review-synced-1',
        kind: 'review',
        text: '每日复盘：已写入 Notion 的记录',
        createdAt: '2026-11-29T11:00:00.000Z',
        date: '2026-11-29',
        done: false,
        syncState: 'synced',
        reviewState: 'organized',
        notionPageUrl: 'https://www.notion.so/2026-11-29-daily-review',
      },
    ]));

    const calledUrls: string[] = [];
    let confirmPrompt = '';
    globalThis.confirm = (message?: string) => {
      confirmPrompt = message || '';
      return true;
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calledUrls.push(url);
      if (url === '/api/health') return jsonResponse({ ok: true, authenticated: true });
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    render(<App />);
    await waitFor(() => expect(screen.getByText('云端已连接')).toBeTruthy());

    fireEvent.press(screen.getByText('工作台'));
    fireEvent.press(screen.getByLabelText('删除记录：每日复盘：已写入 Notion 的记录'));

    expect(confirmPrompt).toContain('仅删除本地记录，Notion 中的已整理内容不受影响');
    await waitFor(() => {
      expect(screen.getByText('已仅删除本地记录，Notion 中的已整理内容不受影响')).toBeTruthy();
    });
    expect(calledUrls).not.toContain('/api/ledger/void');

    const stored = JSON.parse((await AsyncStorage.getItem('duanos:entries:v1')) || '[]');
    expect(stored).toEqual([]);
  });
});

describe('云端记账拉取', () => {
  const rows = [
    ['2026-11-29', '支出', '', '11', '工资卡', '拉面夜宵', '', '', '2026-11-29 22:29:18'],
    ['2026-11-28', '支出', '餐饮', '55', '工资卡', '源麦甜千层蛋糕', '', '', '2026-11-28 16:28:24'],
  ];
  function mockListFetch(listBehavior: (call: number) => unknown) {
    let listCalls = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/health') return { ok: true, json: async () => ({ ok: true, authenticated: true }) };
      if (String(input).startsWith('/api/ledger/list')) {
        listCalls++;
        const result = listBehavior(listCalls);
        if (result instanceof Error) throw result;
        return { ok: true, json: async () => result };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    }) as jest.Mock;
    return () => listCalls;
  }
  async function loginWeb() {
    const originalOS = Platform.OS; Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
    return originalOS;
  }

  test('登录后自动拉取云端记账，再手动拉取显示已是最新', async () => {
    const originalOS = await loginWeb();
    try {
      mockListFetch(() => ({ ok: true, rows }));
      render(<App />);
      fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
      await screen.findByText('拉面夜宵');
      expect(screen.getByText('源麦甜千层蛋糕')).toBeTruthy();
      fireEvent.press(screen.getByRole('tab', { name: '数据' }));
      expect(screen.getByText('¥66.00')).toBeTruthy();
      fireEvent.press(screen.getByRole('button', { name: '同步云端记账' }));
      await screen.findByText('已是最新');
    } finally { Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); }
  });

  test('手动拉取导入云端记账并更新累计金额', async () => {
    const originalOS = await loginWeb();
    try {
      const listCalls = mockListFetch(call => (call === 1 ? { ok: true, rows: [] } : { ok: true, rows }));
      render(<App />);
      fireEvent.press(screen.getByRole('tab', { name: '数据' }));
      // Wait for the silent auto-pull (empty) to finish before pressing the button.
      await waitFor(() => expect(listCalls()).toBeGreaterThanOrEqual(1));
      await waitFor(() => expect(screen.getByRole('button', { name: '同步云端记账' })).not.toBeDisabled());
      fireEvent.press(screen.getByRole('button', { name: '同步云端记账' }));
      await screen.findByText('已同步 2 条云端记账');
      expect(screen.getByText('¥66.00')).toBeTruthy();
      fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
      expect(screen.getByText('拉面夜宵')).toBeTruthy();
      expect(screen.getByText('源麦甜千层蛋糕')).toBeTruthy();
    } finally { Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); }
  });

  test('拉取失败保留本地记录并可重试', async () => {
    const originalOS = await loginWeb();
    try {
      const listCalls = mockListFetch(call => (call === 1 ? { ok: true, rows: [] } : new Error('down')));
      render(<App />);
      fireEvent.press(screen.getByRole('tab', { name: '数据' }));
      await waitFor(() => expect(listCalls()).toBeGreaterThanOrEqual(1));
      await waitFor(() => expect(screen.getByRole('button', { name: '同步云端记账' })).not.toBeDisabled());
      fireEvent.press(screen.getByRole('button', { name: '同步云端记账' }));
      await screen.findByText(/云端记账同步失败（CLOUD_FETCH_ERROR）/);
      fireEvent.press(screen.getByRole('tab', { name: '工作台' }));
      expect(screen.queryByText('拉面夜宵')).toBeNull();
    } finally { Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS }); }
  });
});
