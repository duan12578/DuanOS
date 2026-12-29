import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, KeyboardAvoidingView, Linking, Modal, Platform, Pressable, ScrollView, StatusBar, StyleSheet, Text, TextInput, useColorScheme, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import { beijingDate, decodeEntries, kinds, labels, makeEntry, recognize, reviewDate, totals, validate } from './src/domain';
import type { Draft, Entry, Kind } from './src/domain';
import { cancel, schedule } from './src/notifications';
import { fetchCloudStatus, fetchImportStatus, fetchLedgerRows, fetchReviewStatuses, importRecording, loginOwner, logoutOwner, submitImportFallback, syncLedgerEntry, syncReviewEntry, voidLedgerEntry, type CloudStatus } from './src/cloud';
import { applyReviewStatuses, mergeLedgerRows, pendingSyncCount, recoverStuckSync, updateSync } from './src/sync';
import { receiptPendingMessage, reviewErrorLabel, safeSyncErrorCode, syncErrorLabel } from './src/sync-errors';

const KEY = 'duanos:entries:v1';
// Semantic palette following Apple HIG (dark-mode.md / color.md): colors are named by
// role and adapt to the system appearance; no app-specific appearance switch.
// Contrast: caption/link/button text meets 4.5:1 in both appearances
// (accessibility.md; accent fill/text values per apple-design-skill tokens.md).
type Palette = typeof lightPalette;
const lightPalette = {
  bg: '#F2F2F7', card: '#FFFFFF', ink: '#000000', onInk: '#FFFFFF',
  secondary: '#48484A', muted: '#636366',
  accent: '#007AFF', accentFill: '#0071EC', accentText: '#0062CE', pale: '#E8F1FE',
  gray: '#E5E5EA', line: '#D1D1D6',
  green: '#34C759', greenText: '#1F7A33', red: '#FF3B30', redText: '#D70015',
  orange: '#FF9500', orangeText: '#B25000', orangePale: '#FFF4E5',
};
const darkPalette: Palette = {
  bg: '#000000', card: '#1C1C1E', ink: '#FFFFFF', onInk: '#000000',
  secondary: '#AEAEB2', muted: '#98989F',
  accent: '#0A84FF', accentFill: '#0974DF', accentText: '#3F9EFF', pale: '#0A2A4A',
  gray: '#2C2C2E', line: '#38383A',
  green: '#30D158', greenText: '#30D158', red: '#FF453A', redText: '#FF6961',
  orange: '#FF9F0A', orangeText: '#FF9F0A', orangePale: '#3A2A12',
};
const ThemeContext = createContext<{ C: Palette; s: ReturnType<typeof makeStyles> }>({ C: lightPalette, s: makeStyles(lightPalette) });
const useTheme = () => useContext(ThemeContext);
type Icon = React.ComponentProps<typeof Ionicons>['name'];
const icons: Record<Kind, Icon> = { ledger: 'wallet-outline', todo: 'checkbox-outline', reminder: 'notifications-outline', review: 'book-outline' };
const examples: Record<Kind, string> = { ledger: '微信支付午饭 25 元', todo: '待办：明天拿快递，不需要提醒', reminder: '明天晚上8点提醒我背英语单词', review: '每日复盘：今天完成了什么，有哪些收获？' };
const cash = (cents: number) => (cents / 100).toFixed(2);
const timeLabel = (value: string) => new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const isSheetSynced = (entry: Entry) => entry.kind === 'ledger' && (entry.syncState === 'synced' || (entry.syncState === 'error' && entry.syncError === receiptPendingMessage));
const isSafeHttpUrl = (url?: string): url is string => Boolean(url && /^https?:\/\//i.test(url.trim()));
const reviewStatusLabel = (entry: Entry) => {
  if (entry.syncState === 'syncing') return '正在同步到云端收件箱';
  if (entry.syncState === 'error') return syncErrorLabel(entry.syncError);
  if (entry.syncState === 'synced') {
    if (entry.reviewState === 'organized') return '已整理进 Notion';
    if (entry.reviewState === 'ai_error') return reviewErrorLabel(entry.reviewError);
    return '已送达收件箱 · 待 AI 整理';
  }
  return '待同步到云端收件箱';
};
function Button({ title, onPress, secondary = false, disabled = false }: { title: string; onPress: () => void; secondary?: boolean; disabled?: boolean }) {
  const { C, s } = useTheme();
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => [s.button, secondary && s.secondary, disabled && { opacity: .45 }, pressed && !disabled && { opacity: .7 }]}><Text style={[s.buttonText, secondary && { color: C.accentText }]}>{title}</Text></Pressable>;
}
function Field({ label, value, onChange, placeholder, numeric = false, multiline = false }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; numeric?: boolean; multiline?: boolean }) {
  const { C, s } = useTheme();
  return <View style={{ gap: 8 }}><Text style={s.label}>{label}</Text><TextInput accessibilityLabel={label} value={value} onChangeText={onChange} placeholder={placeholder} placeholderTextColor={C.muted} keyboardType={numeric ? 'decimal-pad' : 'default'} multiline={multiline} style={[s.input, multiline && { minHeight: 112, textAlignVertical: 'top' }]} /></View>;
}
function FanearImportCard({ authenticated }: { authenticated: boolean }) {
  const { C, s } = useTheme();
  const fileRef = useRef<any>(null);
  const pendingKey = 'fanear.pendingImport.v1';
  const epoch = useRef(0);
  const pollTimerRef = useRef<any>(null);
  const [fileName, setFileName] = useState('');
  const [recordedAt, setRecordedAt] = useState('');
  const [statusText, setStatusText] = useState('');
  const [busy, setBusy] = useState(false);
  const [importId, setImportId] = useState('');
  const [failed, setFailed] = useState(false);
  const [fallbackText, setFallbackText] = useState('');
  const clearPollTimer = () => {
    epoch.current++;
    if (pollTimerRef.current != null) { clearTimeout(pollTimerRef.current); pollTimerRef.current = null; }
  };
  useEffect(() => {
    setBusy(false);
    setImportId('');
    setFailed(false);
    setStatusText('');
    if (Platform.OS !== 'web' || !authenticated) return;
    const current = epoch.current;
    void AsyncStorage.getItem(pendingKey).then(id => {
      if (id && current === epoch.current) {
        setImportId(id);
        setStatusText('上次导入结果待核对，请继续查询。');
      }
    }).catch(() => {});
    return clearPollTimer;
  }, [authenticated]);
  if (Platform.OS !== 'web' || !authenticated) {
    return <View style={[s.card, { padding: 20, gap: 12 }]}><Text style={s.sectionTitle}>饭耳录音导入</Text><Text style={s.subtitle}>登录云端后，在网页版选择饭耳导出的录音文件，Gemini 转写后自动进每日复盘整理。</Text></View>;
  }
  const handlePickFile = () => {
    const doc = (globalThis as any).document;
    if (!doc?.createElement) return;
    const input: any = doc.createElement('input');
    input.type = 'file'; input.accept = 'audio/*,.m4a';
    input.onchange = () => {
      const picked: any = input.files?.[0];
      if (!picked) return;
      fileRef.current = picked;
      setFileName(typeof picked.name === 'string' ? picked.name : 'recording.m4a');
      if (Number.isFinite(picked.lastModified)) setRecordedAt(new Date(picked.lastModified).toISOString());
      clearPollTimer(); setImportId(''); setFailed(false); setStatusText('');
    };
    input.click();
  };
  const startPolling = (targetId: string) => {
    clearPollTimer();
    const current = epoch.current;
    let attempts = 0;
    let errors = 0;
    setBusy(true);
    setStatusText('转写中，查询暂停后可继续查询原任务。');
    const poll = async () => {
      if (current !== epoch.current) return;
      attempts++;
      try {
        const res = await fetchImportStatus(targetId);
        if (current !== epoch.current) return;
        errors = 0;
        if (res.status === 'done') {
          setBusy(false); setFailed(false); setImportId('');
          void AsyncStorage.setItem(pendingKey, '').catch(() => {});
          setStatusText(`完成：${res.chars ?? 0} 字，已入库第 ${res.row ?? '?'} 行，等待整理进复盘`);
          return;
        }
        if (res.status === 'failed') {
          setBusy(false); setFailed(true);
          setStatusText('Gemini 转写失败，可用饭耳苹果转写兜底');
          return;
        }
      } catch (err: any) {
        if (current !== epoch.current) return;
        if (err?.code === 'BACKGROUND_TIMEOUT') {
          setBusy(false);
          setStatusText('后台已超时，入库情况未确认。请先核对记录，避免重复上传。');
          return;
        }
        errors++;
      }
      if (attempts >= 60 || errors >= 5) {
        setBusy(false);
        setStatusText('自动查询已暂停，结果未确认。请继续查询，无需重新上传。');
        return;
      }
      pollTimerRef.current = setTimeout(poll, Math.min(30000, 5000 * 2 ** errors));
    };
    pollTimerRef.current = setTimeout(poll, 5000);
  };
  const handleUpload = async () => {
    const file: any = fileRef.current;
    if (!file || busy) return;
    clearPollTimer();
    const current = epoch.current;
    setBusy(true); setFailed(false); setStatusText('上传中…');
    try {
      const effectiveRecordedAt = recordedAt.trim() || (Number.isFinite(file.lastModified) ? new Date(file.lastModified).toISOString() : new Date().toISOString());
      const created = await importRecording(file, effectiveRecordedAt, fileName || file.name || 'audio.m4a');
      if (!created.import_id) throw new Error('缺少任务编号');
      await AsyncStorage.setItem(pendingKey, created.import_id).catch(() => {});
      if (current !== epoch.current) return;
      setImportId(created.import_id);
      startPolling(created.import_id);
    } catch (err: any) {
      if (current !== epoch.current) return;
      setBusy(false);
      setStatusText(`上传失败：${err?.message ?? String(err)}`);
    }
  };
  const handleFallback = async () => {
    if (!importId || busy) return;
    setBusy(true);
    try {
      const res = await submitImportFallback(importId, fallbackText);
      setFailed(false); setBusy(false); setImportId('');
      void AsyncStorage.setItem(pendingKey, '').catch(() => {});
      setStatusText(`完成：${res.chars ?? fallbackText.length} 字，已入库第 ${res.row ?? '?'} 行，等待整理进复盘`);
    } catch (err: any) {
      setBusy(false);
      setStatusText(`兜底入库失败：${err?.message ?? String(err)}`);
    }
  };
  return (
    <View style={[s.card, { padding: 20, gap: 12 }]}>
      <Text style={s.sectionTitle}>饭耳录音导入</Text>
      <Text style={s.subtitle}>选择饭耳导出的录音文件，Gemini 转写后自动进每日复盘整理。</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <Button title="选择录音文件" onPress={handlePickFile} secondary disabled={busy} />
        <Text style={s.body}>{fileName || '未选择文件'}</Text>
      </View>
      <View style={{ gap: 6 }}>
        <Text style={s.body}>录音开始时间</Text>
        <TextInput style={s.input} value={recordedAt} onChangeText={setRecordedAt} placeholder="2026-12-14T08:00:00+08:00" placeholderTextColor={C.muted} editable={!busy} />
        <Text style={s.caption}>默认取文件修改时间，可改；格式 ISO，如 2026-12-14T08:00:00+08:00</Text>
      </View>
      <Button title="上传并转写" onPress={() => void handleUpload()} disabled={!fileName || busy || !!importId} />
      {importId && !busy && !failed ? <Button title="继续查询" onPress={() => startPolling(importId)} secondary /> : null}
      {statusText ? <Text style={s.body}>{statusText}</Text> : null}
      {failed ? (
        <View style={{ gap: 10 }}>
          <TextInput style={[s.input, { minHeight: 120, textAlignVertical: 'top' }]} value={fallbackText} onChangeText={setFallbackText} placeholder="粘贴饭耳 App 里的苹果本地转写" placeholderTextColor={C.muted} multiline />
          <Button title="用苹果转写兜底入库" onPress={() => void handleFallback()} secondary disabled={busy || !importId} />
        </View>
      ) : null}
    </View>
  );
}

export default function App() { return <SafeAreaProvider><DuanOS /></SafeAreaProvider>; }
function DuanOS() {
  const scheme = useColorScheme();
  const C = scheme === 'dark' ? darkPalette : lightPalette;
  const s = useMemo(() => makeStyles(C), [C]);
  const [tab, setTab] = useState('首页');
  const [entries, setEntries] = useState<Entry[]>([]);
  const entriesRef = useRef<Entry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [pendingLocalDelete, setPendingLocalDelete] = useState<Entry | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const syncLocks = useRef(new Set<string>());
  const refreshLock = useRef(false);
  const pullLock = useRef(false);
  const pulledOnce = useRef(false);
  const [pullBusy, setPullBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<Kind | null>(null);
  const [cloud, setCloud] = useState<CloudStatus>({ ok: false, authenticated: false });
  const [ownerPassword, setOwnerPassword] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  useEffect(() => {
    AsyncStorage.getItem(KEY)
      .then(decodeEntries)
      .then(async items => {
        const recovered = recoverStuckSync(items);
        if (recovered !== items) await AsyncStorage.setItem(KEY, JSON.stringify(recovered)).catch(() => {});
        entriesRef.current = recovered;
        setEntries(recovered);
      })
      .then(() => setLoaded(true))
      .catch(() => setLoadError('无法读取本地记录。为保护数据，已暂停写入，请重启应用重试。'));
  }, []);
  useEffect(() => { if (Platform.OS === 'web') fetchCloudStatus().then(setCloud).catch(() => setCloud({ ok: false, authenticated: false })); }, []);
  const persist = async (next: Entry[]) => {
    await AsyncStorage.setItem(KEY, JSON.stringify(next));
    entriesRef.current = next;
    setEntries(next);
  };
  const ownerLogin = async () => {
    if (!ownerPassword || authBusy) return;
    setAuthBusy(true);
    try { await loginOwner(ownerPassword); setOwnerPassword(''); setPendingLocalDelete(null); setCloud(await fetchCloudStatus()); setMessage('云端已连接'); }
    catch (failure) { setMessage(failure instanceof Error && failure.message === 'LOGIN_TEMPORARILY_LOCKED' ? '登录尝试过多，请稍后再试' : '登录失败，请检查口令'); }
    finally { setAuthBusy(false); }
  };
  const ownerLogout = async () => {
    if (authBusy) return; setAuthBusy(true);
    try { await logoutOwner(); setPendingLocalDelete(null); pulledOnce.current = false; setCloud({ ok: true, authenticated: false }); setMessage('已退出云端，本地记录不受影响'); }
    catch { setMessage('退出失败，请稍后重试'); }
    finally { setAuthBusy(false); }
  };
  const syncOne = async (entry: Entry, current = entriesRef.current) => {
    if (entry.kind === 'ledger' && isSheetSynced(entry)) return;
    if (entry.kind === 'review' && entry.syncState === 'synced') return;
    if (entry.kind !== 'ledger' && entry.kind !== 'review') return;
    if (syncLocks.current.has(entry.id)) return;
    syncLocks.current.add(entry.id);
    try {
      const syncing = updateSync(current, entry.id, 'syncing');
      try { await persist(syncing); }
      catch { setMessage('无法保存同步状态，本地记录保持待同步，请稍后重试'); return; }
      if (entry.kind === 'ledger') {
        try {
          const result = await syncLedgerEntry({ ...entry, syncState: 'syncing' });
          const state = result.receiptSent ? 'synced' as const : 'error' as const;
          await persist(updateSync(entriesRef.current, entry.id, state, result.receiptSent ? undefined : receiptPendingMessage));
          setMessage(result.receiptSent ? '记账已同步，Gmail 回执已发送' : '表格已同步，Gmail 回执发送失败，可安全重试');
        } catch (failure) {
          const code = safeSyncErrorCode(failure instanceof Error ? failure.message : undefined);
          await persist(updateSync(entriesRef.current, entry.id, 'error', code));
          setMessage(`云同步失败（${code}），本地记录已保留，可在工作台重试`);
        }
        return;
      }
      try {
        await syncReviewEntry({ ...entry, syncState: 'syncing' });
        await persist(updateSync(entriesRef.current, entry.id, 'synced', undefined, { reviewState: entry.reviewState ?? 'pending_ai', reviewError: undefined }));
        setMessage('每日复盘已发送到云端收件箱，等待 AI 整理写入 Notion');
      } catch (failure) {
        const code = safeSyncErrorCode(failure instanceof Error ? failure.message : undefined);
        await persist(updateSync(entriesRef.current, entry.id, 'error', code));
        setMessage(`复盘同步失败（${code}），本地记录已保留，可在工作台重试`);
      }
    } finally {
      syncLocks.current.delete(entry.id);
    }
  };
  const refreshReviewStatuses = async (targetIds?: string[], silent = false) => {
    if (!loaded || !cloud.ok || !cloud.authenticated) return;
    const candidates = entriesRef.current.filter(
      e => e.kind === 'review' && e.syncState === 'synced' && e.reviewState !== 'organized' && (!targetIds || targetIds.includes(e.id))
    );
    const ids = candidates.map(e => e.id);
    if (!ids.length || refreshLock.current) return;
    refreshLock.current = true;
    try {
      const statuses = await fetchReviewStatuses(ids);
      const updated = applyReviewStatuses(entriesRef.current, statuses);
      if (updated !== entriesRef.current) {
        await persist(updated);
        if (!silent) {
          const single = targetIds?.length === 1 ? updated.find(e => e.id === targetIds[0]) : undefined;
          if (single?.reviewState === 'organized') setMessage('已整理进 Notion');
          else if (single?.reviewState === 'ai_error') setMessage(reviewErrorLabel(single.reviewError));
          else setMessage('复盘整理状态已更新');
        }
      } else if (!silent) {
        setMessage(candidates.length === 1 && candidates[0].reviewState === 'ai_error'
          ? `${reviewErrorLabel(candidates[0].reviewError)}，请稍后重试`
          : 'AI 尚未完成整理，请稍后再试');
      }
    } catch (failure) {
      if (!silent) {
        const code = safeSyncErrorCode(failure instanceof Error ? failure.message : undefined);
        setMessage(`状态刷新失败（${code}），请稍后重试`);
      }
    } finally {
      refreshLock.current = false;
    }
  };
  const refreshRef = useRef(refreshReviewStatuses);
  refreshRef.current = refreshReviewStatuses;
  const pullLedger = async (silent = false) => {
    if (!loaded || !cloud.ok || !cloud.authenticated || pullLock.current) return;
    pullLock.current = true;
    if (!silent) setPullBusy(true);
    try {
      const rows = await fetchLedgerRows();
      const { next, imported, updated, skipped } = mergeLedgerRows(entriesRef.current, rows, () => Crypto.randomUUID());
      if (imported > 0 || updated > 0) {
        await persist(next);
      }
      if (!silent) {
        const parts: string[] = [];
        if (imported > 0) parts.push(`已同步 ${imported} 条云端记账`);
        if (updated > 0) parts.push(`已更新 ${updated} 条`);
        if (imported === 0 && updated === 0) parts.push('已是最新');
        if (skipped > 0) parts.push(`跳过 ${skipped} 条无法解析的记录`);
        setMessage(parts.join('，'));
      }
    } catch (failure) {
      if (!silent) {
        const code = safeSyncErrorCode(failure instanceof Error ? failure.message : undefined);
        setMessage(`云端记账同步失败（${code}），本地记录不受影响，请稍后重试`);
      }
    } finally {
      pullLock.current = false;
      setPullBusy(false);
    }
  };
  const pullRef = useRef(pullLedger);
  pullRef.current = pullLedger;
  useEffect(() => {
    if (loaded && cloud.ok && cloud.authenticated && !pulledOnce.current) {
      pulledOnce.current = true;
      void pullRef.current(true);
    }
  }, [loaded, cloud.ok, cloud.authenticated]);
  useEffect(() => {
    const onAppState = (state: string) => {
      if (state === 'active') void refreshRef.current(undefined, true);
    };
    const sub = AppState?.addEventListener?.('change', onAppState);
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void refreshRef.current(undefined, true);
      }
    };
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      sub?.remove?.();
      if (Platform.OS === 'web' && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, []);
  const openNotionPage = async (url: string) => {
    if (!isSafeHttpUrl(url)) { setMessage('Notion 链接格式无效'); return; }
    try {
      if (Linking?.openURL) await Linking.openURL(url);
      else if (typeof window !== 'undefined' && typeof window.open === 'function') window.open(url, '_blank', 'noopener,noreferrer');
      else throw new Error('LINKING_UNAVAILABLE');
    } catch {
      setMessage('无法打开 Notion 链接，请稍后重试');
    }
  };
  const start = (kind?: Kind) => { setRaw(kind ? examples[kind] : ''); setDraft(null); setError(''); setOpen(true); };
  const close = () => { if (!lock.current) setOpen(false); };
  const save = async () => {
    if (!draft || lock.current || !loaded) return;
    const issue = validate(draft); if (issue) { setError(issue); return; }
    lock.current = true; setBusy(true); setError('');
    try {
      const entry = makeEntry(draft, Crypto.randomUUID());
      // Persist first: a killed process can leave an unscheduled record, never an invisible reminder.
      if (entry.kind === 'reminder') { entry.notificationId = entry.id; entry.notificationState = 'unavailable'; }
      const next = [entry, ...entriesRef.current];
      await persist(next);
      let notice = entry.kind === 'review' ? '每日复盘已保存到本机（未连接云端，登录后可同步）' : `${labels[entry.kind]}已保存到本机`;
      let cloudAttempted = false;
      if (entry.kind === 'reminder') {
        try {
          const ok = await schedule(entry.id, entry.text, entry.dueAt!);
          if (ok) {
            try { await persist(next.map(e => e.id === entry.id ? { ...e, notificationState: 'scheduled' as const } : e)); notice += '，通知已安排'; }
            catch { await cancel(entry.id); notice += '，通知状态保存失败，请重试通知'; }
          } else notice += '；通知未开启或当前平台不支持，请在工作台重试通知';
        } catch { notice += '；通知安排失败，请在工作台重试通知'; }
      }
      if ((entry.kind === 'ledger' || entry.kind === 'review') && cloud.ok && cloud.authenticated) {
        cloudAttempted = true;
        await syncOne(entry, next);
      }
      if (!cloudAttempted) setMessage(notice);
      setPendingLocalDelete(null); setOpen(false); setDraft(null); setRaw('');
    } catch { setError('保存失败，内容仍保留在这里，请重试。'); }
    finally { lock.current = false; setBusy(false); }
  };
  const mutate = async (entry: Entry, action: 'delete' | 'complete' | 'retry', localOnly = false) => {
    if (lock.current || !loaded) return;
    lock.current = true; setBusy(true); setPendingLocalDelete(null);
    try {
      if (action === 'retry') {
        if (!entry.dueAt || new Date(entry.dueAt).getTime() <= Date.now()) { setMessage('提醒已到期，请重新创建未来时间的提醒。'); return; }
        const ok = await schedule(entry.id, entry.text, entry.dueAt);
        if (!ok) { setMessage('通知未开启。请到手机设置允许 DuanOS 通知；网页版仅保存记录。'); return; }
        try { await persist(entriesRef.current.map(e => e.id === entry.id ? { ...e, notificationState: 'scheduled' as const } : e)); }
        catch (failure) { await cancel(entry.id); throw failure; }
        setMessage('通知已安排'); return;
      }
      const syncedLedger = isSheetSynced(entry);
      const syncedReview = entry.kind === 'review' && entry.syncState === 'synced';
      const shouldVoidSheet = action === 'delete' && !localOnly && syncedLedger && cloud.authenticated;
      if (shouldVoidSheet) {
        // Void the sheet row first: if the bridge cannot clear it, keep the local
        // record so the user can retry instead of losing the only trace of it.
        try { await voidLedgerEntry(entry); }
        catch (failure) {
          const code = safeSyncErrorCode(failure instanceof Error ? failure.message : undefined);
          if (code === 'BRIDGE_REMOTE_NOT_FOUND') {
            setPendingLocalDelete(entry);
            setMessage('表格中未找到对应记录（可能已被手动修改或删除）');
          } else {
            setMessage(`撤销失败（${code}），表格中的记录未清除，本地记录已保留`);
          }
          return;
        }
      }
      if (entry.kind === 'reminder') await cancel(entry.notificationId || entry.id);
      await persist(action === 'delete' ? entriesRef.current.filter(e => e.id !== entry.id) : entriesRef.current.map(e => e.id === entry.id ? { ...e, done: !e.done, ...(e.kind === 'reminder' ? { notificationState: 'cancelled' as const } : {}) } : e));
      setMessage(action === 'delete'
        ? (shouldVoidSheet ? '已撤销，表格中的记录已清除' : syncedLedger ? (localOnly ? '已仅删除本地记录' : '已仅删除本地记录，表格中的记录未清除') : syncedReview ? '已仅删除本地记录，Notion 中的已整理内容不受影响' : '记录已删除')
        : '状态已更新');
    } catch { setMessage('操作未完成，请重试。'); }
    finally { lock.current = false; setBusy(false); }
  };
  const remove = (e: Entry) => {
    const syncedLedger = isSheetSynced(e);
    const syncedReview = e.kind === 'review' && e.syncState === 'synced';
    const willVoidSheet = syncedLedger && cloud.authenticated;
    const localOnlyWarning = syncedLedger && !cloud.authenticated;
    if (Platform.OS === 'web') {
      const prompt = willVoidSheet ? '确定删除这条记录？表格中的记录也会清除。' : localOnlyWarning ? '未连接云端，本次仅删除本地记录、不会清除表格。确定删除吗？' : syncedReview ? '仅删除本地记录，Notion 中的已整理内容不受影响。确定删除吗？' : '确定删除这条记录？';
      if (window.confirm(prompt)) void mutate(e, 'delete');
    } else {
      const prompt = willVoidSheet ? '这条已同步到 Google Sheets，删除后表格中的记录也会清除。' : localOnlyWarning ? '未连接云端，本次仅删除本地记录、不会清除表格。' : syncedReview ? '仅删除本地记录，Notion 中的已整理内容不受影响。' : '删除后无法撤销。';
      Alert.alert('删除记录', prompt, [{ text: '取消', style: 'cancel' }, { text: localOnlyWarning || syncedReview ? '仅删除本地记录' : '删除', style: 'destructive', onPress: () => void mutate(e, 'delete') }]);
    }
  };
  const today = beijingDate(); const reviewToday = reviewDate(); const summary = totals(entries, today); const all = totals(entries);
  const pending = entries.filter(e => (e.kind === 'todo' || e.kind === 'reminder') && !e.done);
  const unsynced = pendingSyncCount(entries);
  const cloudLabel = unsynced ? `${unsynced} 条待同步` : cloud.ok && cloud.authenticated ? '云端已连接' : '本地模式';
  const patch = (value: Partial<Draft>) => setDraft(d => d ? { ...d, ...value } : d);
  const selectKind = (k: Kind) => setDraft(d => {
    if (!d || d.kind === k) return d;
    const hasExplicitDate = /\d{4}-\d{2}-\d{2}|昨天/.test(d.text);
    let nextDate = d.date;
    if (!hasExplicitDate) {
      if (k === 'review' && d.date === beijingDate()) nextDate = reviewDate();
      else if (d.kind === 'review' && k !== 'review' && d.date === reviewDate()) nextDate = beijingDate();
    }
    return { ...d, kind: k, date: nextDate };
  });
  const renderEntry = (e: Entry, isLast = false) => <View key={e.id} style={[s.entry, isLast && s.entryLast]}>
    <View style={[s.iconBox, { backgroundColor: e.kind === 'review' ? C.orangePale : C.pale }]}><Ionicons name={icons[e.kind]} size={20} color={e.kind === 'review' ? C.orange : C.accent} /></View>
    <View style={{ flex: 1, gap: 5 }}><Text style={[s.body, e.done && { textDecorationLine: 'line-through', color: C.muted }]}>{e.text}</Text><Text style={s.caption}>{labels[e.kind]} · {e.date}{e.account ? ` · ${e.account}${e.direction === 'transfer' && e.counterpartyAccount ? ` → ${e.counterpartyAccount}` : ''}` : ''}</Text>
      {e.kind === 'reminder' && <Text style={s.caption}>{timeLabel(e.dueAt!)} 北京时间 · {e.done ? '已完成' : e.notificationState === 'scheduled' ? '已安排通知' : '通知未安排'}</Text>}
      {e.kind === 'ledger' && <Text style={s.caption}>{e.syncState === 'synced' ? '已同步到 Google Sheets' : e.syncState === 'syncing' ? '正在同步' : e.syncState === 'error' ? syncErrorLabel(e.syncError) : '待同步'}</Text>}
      {e.kind === 'review' && <Text style={s.caption}>{reviewStatusLabel(e)}</Text>}
      <View style={s.row}>{(e.kind === 'todo' || e.kind === 'reminder') && <Pressable accessibilityRole="button" disabled={busy} onPress={() => void mutate(e, 'complete')} style={s.smallAction}><Text style={s.link}>{e.done ? '恢复待办' : '标记完成'}</Text></Pressable>}
      {e.kind === 'reminder' && !e.done && <Pressable accessibilityRole="button" disabled={busy} onPress={() => void mutate(e, 'retry')} style={s.smallAction}><Text style={s.link}>重试通知</Text></Pressable>}
      {(e.kind === 'ledger' || e.kind === 'review') && e.syncState !== 'synced' && cloud.authenticated && <Pressable accessibilityRole="button" disabled={busy || e.syncState === 'syncing'} onPress={() => void syncOne(e)} style={s.smallAction}><Text style={s.link}>重试同步</Text></Pressable>}
      {e.kind === 'review' && e.syncState === 'synced' && e.reviewState !== 'organized' && cloud.authenticated && <Pressable accessibilityRole="button" disabled={busy} onPress={() => void refreshReviewStatuses([e.id])} style={s.smallAction}><Text style={s.link}>{e.reviewState === 'ai_error' ? '重试' : '刷新状态'}</Text></Pressable>}
      {e.kind === 'review' && e.syncState === 'synced' && e.reviewState === 'organized' && isSafeHttpUrl(e.notionPageUrl) && <Pressable accessibilityRole="link" onPress={() => void openNotionPage(e.notionPageUrl!)} style={s.smallAction}><Text style={s.link}>在 Notion 查看</Text></Pressable>}
      <Pressable accessibilityRole="button" accessibilityLabel={`删除记录：${e.text}`} disabled={busy} onPress={() => remove(e)} style={s.smallAction}><Text style={s.caption}>删除</Text></Pressable></View>
    </View>{e.kind === 'ledger' && <Text style={[s.money, e.direction === 'income' && { color: C.greenText }]}>{e.direction === 'transfer' ? '↔ ¥' : e.direction === 'income' ? '+' : '−'}{cash(e.amountCents!)}</Text>}
  </View>;
  return <ThemeContext.Provider value={{ C, s }}><SafeAreaView style={s.safe} edges={['top', 'bottom']}><StatusBar barStyle={scheme === 'dark' ? 'light-content' : 'dark-content'} />
    <View style={s.top}><View style={s.row}><View style={s.logo}><Text style={s.logoText}>D</Text></View><Text style={s.brand}>DuanOS</Text></View><View style={s.badge}><View style={s.dot} /><Text style={s.caption}>{cloudLabel}</Text></View></View>
    <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <Text style={s.eyebrow}>PERSONAL WORKSPACE / V0.2.1</Text>
      <Text style={s.title}>{tab === '首页' ? '让生活，有条理。' : tab === '工作台' ? '把想法，变成行动。' : tab === 'AI' ? '一句话，开始整理。' : '每一步，都有记录。'}</Text>
      <Text style={s.subtitle}>{tab === '首页' ? `${today} · 只专注当下重要的事` : tab === '工作台' ? '记账、待办、提醒与复盘，集中管理' : tab === 'AI' ? '本地意图识别已就绪，无需 API Key' : '来自你的真实记录，不预填示例数据'}</Text>
      {(message || loadError) ? <View style={s.notice}><Pressable accessibilityRole="button" onPress={() => { setMessage(''); setPendingLocalDelete(null); }}><Text accessibilityLiveRegion="polite" style={s.body}>{loadError || message}</Text></Pressable>{pendingLocalDelete ? <View style={s.row}><Button title="仅删除本地记录" disabled={busy} onPress={() => void mutate(pendingLocalDelete, 'delete', true)} /><Pressable accessibilityRole="button" disabled={busy} onPress={() => { setPendingLocalDelete(null); setMessage(''); }} style={s.smallAction}><Text style={s.link}>取消</Text></Pressable></View> : null}</View> : null}
      {!loaded && !loadError && <ActivityIndicator color={C.accent} />}
      {tab === '首页' && <>
        <View style={s.hero}><View style={s.rowBetween}><Text style={s.heroLabel}>今日概览</Text><Ionicons name="sunny-outline" color={C.accent} size={22} /></View><Text style={s.heroNumber}>{pending.length}<Text style={{ fontSize: 17, fontWeight: '500', color: C.secondary }}> 件待完成</Text></Text><Text style={s.heroHint}>从一件小事开始，让今天向前一步。</Text><View style={s.heroDivider} /><View style={s.rowBetween}><View><Text style={s.heroLabel}>今日支出</Text><Text style={s.heroAmount}>¥ {cash(summary.expense)}</Text></View><View><Text style={s.heroLabel}>今日复盘</Text><Text style={s.heroAmount}>{entries.some(e => e.kind === 'review' && e.date === reviewToday) ? '已记录' : '待记录'}</Text></View></View></View>
        <View style={s.rowBetween}><Text style={s.sectionTitle}>快捷开始</Text><Text style={s.caption}>随手记，不遗漏</Text></View>
        <View style={s.grid}>{kinds.map(k => <Pressable key={k} accessibilityRole="button" disabled={!loaded} onPress={() => start(k)} style={s.quick}><Ionicons name={icons[k]} color={C.accent} size={22} /><Text style={[s.body, { flex: 1 }]}>{labels[k]}</Text><Ionicons name="chevron-forward" color={C.muted} size={16} /></Pressable>)}</View>
        <View style={s.rowBetween}><Text style={s.sectionTitle}>接下来</Text><Pressable accessibilityRole="button" onPress={() => setTab('工作台')}><Text style={s.link}>查看全部 →</Text></Pressable></View>
        <View style={s.list}>{pending.length ? pending.slice(0, 3).map((e, i, arr) => renderEntry(e, i === arr.length - 1)) : <View style={s.empty}><Ionicons name="leaf-outline" size={30} color={C.green} /><Text style={s.body}>留一点空间，给重要的事</Text><Text style={s.caption}>点击下方 +，记录第一个待办</Text></View>}</View>
      </>}
      {tab === '工作台' && <>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.row}>{[null, ...kinds].map(k => <Pressable accessibilityRole="button" accessibilityState={{ selected: filter === k }} key={k ?? 'all'} onPress={() => setFilter(k)} style={[s.chip, filter === k && s.chipActive]}><Text style={{ fontSize: 15, fontWeight: filter === k ? '600' : '500', color: filter === k ? '#FFF' : C.secondary }}>{k ? labels[k] : '全部'}</Text></Pressable>)}</ScrollView>
        <View style={s.list}>{entries.filter(e => !filter || e.kind === filter).length ? entries.filter(e => !filter || e.kind === filter).map((e, i, arr) => renderEntry(e, i === arr.length - 1)) : <View style={s.empty}><Text style={s.body}>这里还没有记录</Text><Text style={s.caption}>你的下一步，从 + 开始</Text><Button title="添加记录" onPress={() => start(filter ?? undefined)} disabled={!loaded} /></View>}</View>
      </>}
      {tab === 'AI' && <>
        <View style={[s.card, s.aiCard]}><View style={[s.iconBox, { width: 56, height: 56, borderRadius: 16 }]}><Ionicons name="sparkles-outline" size={28} color={C.accent} /></View><Text style={s.sectionTitle}>你的统一输入助手</Text><Text style={[s.subtitle, { textAlign: 'center' }]}>输入一句话，识别后核对保存。{'\n'}可使用 iPhone 键盘自带的语音听写。</Text><Button title="输入一条记录" onPress={() => start()} disabled={!loaded} /></View>
        <Text style={s.sectionTitle}>试着这样说</Text>
        <View style={s.list}>{kinds.map((k, i) => <Pressable accessibilityRole="button" disabled={!loaded} key={k} onPress={() => start(k)} style={[s.example, i === kinds.length - 1 && s.entryLast]}><View style={[s.iconBox, { backgroundColor: k === 'review' ? C.orangePale : C.pale }]}><Ionicons name={icons[k]} size={20} color={k === 'review' ? C.orange : C.accent} /></View><View style={{ flex: 1, gap: 4 }}><Text style={s.label}>{labels[k]}</Text><Text style={s.body}>{examples[k]}</Text></View><Ionicons name="chevron-forward" size={16} color={C.muted} /></Pressable>)}</View>
        <View style={s.notice}><Text style={s.sectionTitle}>DuanOS 云同步</Text><Text style={s.subtitle}>{cloud.authenticated ? 'Owner Session 已登录。记账可经私有桥接同步到 Google Sheets 并发送回执；每日复盘可发送到云端收件箱，由 AI 整理后写入 Notion。' : '当前使用本地模式。输入个人口令后可同步记账与每日复盘，待办和定时提醒仍保存在本机。'}</Text>{Platform.OS === 'web' && !cloud.authenticated && <><TextInput accessibilityLabel="Owner 登录口令" secureTextEntry value={ownerPassword} onChangeText={setOwnerPassword} placeholder="个人登录口令" placeholderTextColor={C.muted} style={s.input} /><Button title={authBusy ? '正在登录…' : '登录并启用云同步'} disabled={authBusy || !ownerPassword} onPress={() => void ownerLogin()} /></>}{Platform.OS === 'web' && cloud.authenticated && <Button title={authBusy ? '正在退出…' : '退出云端'} secondary disabled={authBusy} onPress={() => void ownerLogout()} />}</View>
      </>}
      {tab === '数据' && <>
        <View style={s.stats}><View style={[s.card, s.stat]}><Text style={s.caption}>累计支出</Text><Text style={s.statNumber}>¥{cash(all.expense)}</Text></View><View style={[s.card, s.stat]}><Text style={s.caption}>累计收入</Text><Text style={[s.statNumber, { color: C.greenText }]}>¥{cash(all.income)}</Text></View></View>
        <View style={[s.card, { padding: 20, gap: 16 }]}><Text style={s.sectionTitle}>记录分布</Text>{kinds.map(k => { const count = entries.filter(e => e.kind === k).length; return <View key={k} style={{ gap: 8 }}><View style={s.rowBetween}><Text style={s.body}>{labels[k]}</Text><Text style={s.caption}>{count} 条</Text></View><View style={s.track}><View style={[s.fill, { width: `${entries.length ? count / entries.length * 100 : 0}%` }]} /></View></View>; })}</View>
        <FanearImportCard authenticated={cloud.authenticated} />
        <View style={[s.card, { padding: 20, gap: 12 }]}><Text style={s.sectionTitle}>云端记账同步</Text><Text style={s.subtitle}>{cloud.authenticated ? '把 Google Sheets 里记的账拉回本机（比如在别处记的账），已有的不会重复。' : '登录云端后，可把 Google Sheets 里记的账拉回本机。'}</Text><Button title={pullBusy ? '正在同步…' : '同步云端记账'} disabled={!loaded || pullBusy || !cloud.authenticated} onPress={() => void pullLedger()} /></View>
        <View style={[s.card, { padding: 20, gap: 12 }]}><Text style={s.sectionTitle}>数据与隐私</Text><Text style={s.subtitle}>所有记录先保存在当前设备。Owner 登录后，记账与每日复盘会经私有桥接同步；待办与提醒仅存本机；网络失败不会删除本地记录。</Text><Text style={s.caption}>金额汇总基于本地流水，不代表银行账户余额。</Text><Text style={s.caption}>DuanOS v0.2.1 · Asia/Shanghai</Text></View>
      </>}
      <Text style={s.footer}>少一点切换，多一点专注。</Text>
    </ScrollView>
    <View style={s.nav}>{(['首页', '工作台', '+', 'AI', '数据'] as const).map((name, i) => name === '+' ? <Pressable key={name} accessibilityRole="button" accessibilityLabel="统一输入入口" disabled={!loaded || busy} onPress={() => start()} style={[s.plus, !loaded && { opacity: .4 }]}><Ionicons name="add" size={28} color="#FFFFFF" /></Pressable> : <Pressable key={name} accessibilityRole="tab" accessibilityState={{ selected: tab === name }} onPress={() => setTab(name)} style={s.navItem}><Ionicons name={(tab === name ? (['home', 'grid', 'add', 'sparkles', 'bar-chart'] as Icon[]) : (['home-outline', 'grid-outline', 'add', 'sparkles-outline', 'bar-chart-outline'] as Icon[]))[i]} size={23} color={tab === name ? C.accent : C.muted} /><Text style={[s.navText, tab === name && { color: C.accent, fontWeight: '600' }]}>{name}</Text></Pressable>)}</View>
    <Modal visible={open} animationType="slide" presentationStyle="pageSheet" onRequestClose={close}>
      <SafeAreaView style={s.modalSafe}><KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}><View style={s.modalTop}><Text style={s.sectionTitle}>{draft ? '核对这条记录' : '随手记一笔'}</Text><Pressable accessibilityRole="button" accessibilityLabel="关闭输入" disabled={busy} hitSlop={8} onPress={close} style={s.closeButton}><Ionicons name="close" size={20} color={C.secondary} /></Pressable></View>
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        {!draft ? <><Text style={s.subtitle}>一次记录一件事。支持记账、待办、定时提醒和每日复盘。</Text><Field label="输入内容" value={raw} onChange={setRaw} multiline placeholder="例如：微信支付午饭25元" /><Button title="识别内容" disabled={!raw.trim()} onPress={() => { setDraft(recognize(raw)); setError(''); }} /></> : <>
          <Text style={s.subtitle}>{draft.kind ? '已识别类型，可调整后保存。' : '暂未确定类型，请手动选择。'}</Text><View style={s.grid}>{kinds.map(k => <Pressable accessibilityRole="button" accessibilityState={{ selected: draft.kind === k }} key={k} onPress={() => selectKind(k)} style={[s.chip, draft.kind === k && s.chipActive]}><Text style={{ fontSize: 15, fontWeight: draft.kind === k ? '600' : '500', color: draft.kind === k ? '#FFF' : C.secondary }}>{labels[k]}</Text></Pressable>)}</View>
          <Field label="记录内容" value={draft.text} onChange={text => patch({ text })} multiline /><Field label="记录日期（北京时间）" value={draft.date} onChange={date => patch({ date })} placeholder="YYYY-MM-DD" />
          {draft.kind === 'ledger' && <><View style={s.row}>{(['expense', 'income', 'transfer'] as const).map(direction => <Pressable accessibilityRole="button" key={direction} onPress={() => patch({ direction })} style={[s.chip, draft.direction === direction && s.chipActive]}><Text style={{ fontSize: 15, fontWeight: draft.direction === direction ? '600' : '500', color: draft.direction === direction ? '#FFF' : C.secondary }}>{direction === 'expense' ? '支出' : direction === 'income' ? '收入' : '转账'}</Text></Pressable>)}</View><Field label="金额（元）" value={draft.amount} onChange={amount => patch({ amount })} numeric />{draft.direction === 'transfer' ? <><Field label="转出账户" value={draft.account} onChange={account => patch({ account })} placeholder="例如：工资卡" /><Field label="转入账户" value={draft.counterpartyAccount} onChange={counterpartyAccount => patch({ counterpartyAccount })} placeholder="例如：微信零钱" /></> : <Field label="账户" value={draft.account} onChange={account => patch({ account })} placeholder="例如：工资卡、微信零钱" />}</>}
          {draft.kind === 'reminder' && <><Field label="提醒时间（北京时间）" value={draft.time} onChange={time => patch({ time })} placeholder="YYYY-MM-DD HH:mm" /><Text style={s.caption}>单次本机通知，首次保存时申请系统通知权限。</Text></>}
          {draft.kind === 'todo' && <Text style={s.caption}>只保存待办，不申请通知权限。</Text>}
          {draft.kind === 'review' && <Text style={s.caption}>保存后将先存本机，连接云端后送至收件箱，由 AI 整理写入 Notion（04:00 前默认归属前一日）。</Text>}
          {error ? <Text accessibilityLiveRegion="assertive" style={{ color: C.redText, fontSize: 13, lineHeight: 19 }}>{error}</Text> : null}
          <Button title={busy ? '正在保存…' : '确认保存'} onPress={() => void save()} disabled={busy || !draft.kind} /><Button title="返回修改输入" secondary disabled={busy} onPress={() => { setDraft(null); setError(''); }} />
        </>}
      </ScrollView></KeyboardAvoidingView></SafeAreaView>
    </Modal>
  </SafeAreaView></ThemeContext.Provider>;
}
function makeStyles(C: Palette) { return StyleSheet.create({
  safe: { flex: 1, backgroundColor: C.bg },
  modalSafe: { flex: 1, backgroundColor: C.card },
  top: { paddingHorizontal: 20, paddingVertical: 12, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  modalTop: { paddingHorizontal: 20, paddingVertical: 14, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', borderBottomWidth: StyleSheet.hairlineWidth, borderColor: C.line },
  closeButton: { width: 32, height: 32, borderRadius: 16, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  logo: { backgroundColor: C.ink, width: 28, height: 28, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  logoText: { color: C.onInk, fontSize: 16, fontWeight: '700' },
  brand: { fontSize: 17, fontWeight: '700', letterSpacing: -0.4, color: C.ink },
  badge: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: C.card, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999 },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: C.green },
  content: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 28, gap: 16, maxWidth: 760, width: '100%', alignSelf: 'center' },
  eyebrow: { fontSize: 11, letterSpacing: 1.4, fontWeight: '600', color: C.muted, marginBottom: -10 },
  title: { color: C.ink, fontSize: 34, fontWeight: '700', lineHeight: 41, letterSpacing: -0.5, marginBottom: -8 },
  subtitle: { fontSize: 15, lineHeight: 22, color: C.secondary },
  hero: { backgroundColor: C.card, padding: 20, borderRadius: 16, gap: 12 },
  heroLabel: { color: C.secondary, fontSize: 13, fontWeight: '500' },
  heroNumber: { color: C.ink, fontSize: 38, fontWeight: '700', lineHeight: 44, letterSpacing: -0.8 },
  heroHint: { color: C.secondary, fontSize: 13, lineHeight: 19 },
  heroDivider: { height: StyleSheet.hairlineWidth, backgroundColor: C.line, marginVertical: 4 },
  heroAmount: { color: C.ink, fontSize: 20, fontWeight: '600', marginTop: 4 },
  sectionTitle: { fontSize: 20, fontWeight: '700', lineHeight: 26, letterSpacing: -0.3, color: C.ink },
  caption: { fontSize: 13, lineHeight: 19, color: C.muted },
  label: { color: C.secondary, fontSize: 13, fontWeight: '600' },
  body: { color: C.ink, fontSize: 17, lineHeight: 24 },
  link: { color: C.accentText, fontSize: 13, fontWeight: '600' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  quick: { width: '48%', flexGrow: 1, backgroundColor: C.card, paddingHorizontal: 14, paddingVertical: 16, borderRadius: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  card: { backgroundColor: C.card, borderRadius: 16, overflow: 'hidden' },
  list: { backgroundColor: C.card, borderRadius: 12, overflow: 'hidden' },
  empty: { padding: 28, alignItems: 'center', gap: 12 },
  entry: { flexDirection: 'row', paddingHorizontal: 16, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: C.line, gap: 12, alignItems: 'flex-start' },
  entryLast: { borderBottomWidth: 0 },
  iconBox: { backgroundColor: C.pale, width: 38, height: 38, borderRadius: 10, justifyContent: 'center', alignItems: 'center' },
  money: { color: C.ink, fontSize: 17, fontWeight: '600', marginTop: 1 },
  smallAction: { minHeight: 44, justifyContent: 'center', paddingRight: 8 },
  chip: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16, paddingVertical: 10, borderRadius: 12, backgroundColor: C.gray },
  chipActive: { backgroundColor: C.accentFill },
  button: { backgroundColor: C.accentFill, minHeight: 50, paddingHorizontal: 20, borderRadius: 12, justifyContent: 'center', alignItems: 'center' },
  secondary: { backgroundColor: C.gray },
  buttonText: { color: '#FFFFFF', fontSize: 17, fontWeight: '600' },
  input: { backgroundColor: C.bg, borderWidth: 0, borderRadius: 10, minHeight: 50, padding: 14, fontSize: 17, color: C.ink },
  notice: { backgroundColor: C.card, borderRadius: 16, padding: 18, gap: 12 },
  aiCard: { padding: 24, alignItems: 'center', gap: 14 },
  example: { paddingHorizontal: 16, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: C.line, flexDirection: 'row', gap: 12, alignItems: 'center' },
  stats: { flexDirection: 'row', gap: 12 },
  stat: { flex: 1, padding: 16, gap: 8 },
  statNumber: { fontSize: 24, fontWeight: '700', letterSpacing: -0.4, color: C.ink },
  track: { height: 8, borderRadius: 4, backgroundColor: C.bg, overflow: 'hidden' },
  fill: { height: 8, backgroundColor: C.accent, borderRadius: 4 },
  footer: { color: C.muted, textAlign: 'center', fontSize: 13, paddingVertical: 8 },
  nav: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-around', paddingTop: 8, paddingBottom: 6, paddingHorizontal: 8, backgroundColor: C.card, borderTopWidth: StyleSheet.hairlineWidth, borderColor: C.line },
  navItem: { alignItems: 'center', justifyContent: 'center', gap: 3, flex: 1, minHeight: 44, paddingVertical: 4 },
  navText: { color: C.muted, fontSize: 11, fontWeight: '500' },
  plus: { backgroundColor: C.accentFill, width: 50, height: 50, borderRadius: 25, alignItems: 'center', justifyContent: 'center', marginHorizontal: 10, shadowColor: '#000000', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.14, shadowRadius: 10, elevation: 4 },
}); }