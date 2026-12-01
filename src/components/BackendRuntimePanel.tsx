'use client';

import { Activity, CircleStop, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { DataTable } from '@/components/ui/data-table';
import { DataTableStatus, DataTableText } from '@/components/ui/data-table-cells';
import { Button } from '@heroui/react/button';
import { EmptyState } from '@heroui/react/empty-state';
import { SkeletonBlock } from '@/components/WorkspaceSkeleton';
import { readApiJson } from '@/lib/api-client';
import { withWebPilotBasePath } from '@/lib/webpilot-base-path';
import { useI18n } from '@/i18n/I18nProvider';
import type { BackendRuntimeStatus } from '@/server/observability/backend-runtime-status';


export function BackendRuntimePanel() {
  const { t } = useI18n();
  const [data, setData] = useState<BackendRuntimeStatus>();
  const [loading, setLoading] = useState(true);
  const [closing, setClosing] = useState('');
  const [error, setError] = useState('');
  const requestRef = useRef<AbortController | null>(null);
  const memorySize = (bytes: number) => `${(bytes / 1024 / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} MiB`;
  const load = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    try {
      const response = await fetch(withWebPilotBasePath('/api/admin/ai-operations/runtime'), { cache: 'no-store', signal: controller.signal });
      const next = await readApiJson<BackendRuntimeStatus>(response, '加载后端状态失败');
      if (controller.signal.aborted) return;
      setData(next);
      setError('');
    } catch (loadError) {
      if (!controller.signal.aborted) setError(loadError instanceof Error ? loadError.message : '加载后端状态失败');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const refresh = () => { if (document.visibilityState === 'visible' && !requestRef.current?.signal.aborted) void load(); };
    const timer = window.setInterval(refresh, 10_000);
    document.addEventListener('visibilitychange', refresh);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh); requestRef.current?.abort(); };
  }, [load]);

  const closeBrowser = async (browserId: string) => {
    setClosing(browserId);
    try {
      const response = await fetch(withWebPilotBasePath(`/api/admin/ai-operations/runtime/browsers/${encodeURIComponent(browserId)}`), { method: 'DELETE' });
      await readApiJson(response, '关闭测试浏览器失败');
      await load();
    } catch (closeError) {
      setError(closeError instanceof Error ? closeError.message : '关闭测试浏览器失败');
    } finally {
      setClosing('');
    }
  };

  const initialLoading = loading && !data;
  const label = t('正在读取后端状态…');
  const metrics = [
    { icon: Activity, label: t('活跃对话'), value: data?.activeConversations, detail: t('当前正在执行或排队') },
    { icon: CircleStop, label: t('测试浏览器'), value: data?.browserCount, detail: t('主会话与子 Agent 浏览器') },
    { icon: Activity, label: t('Node 进程 RSS 合计'), value: data && memorySize(data.memory.nodeRssBytes), detail: t('API 与执行进程，每 5 秒采样') },
    { icon: Activity, label: t('系统可用内存'), value: data && memorySize(data.memory.host.freeBytes), detail: data && `${t('系统总内存')} ${memorySize(data.memory.host.totalBytes)}` },
  ];

  return (
    <div className="ai-runtime-status" aria-busy={loading}>
      <div className="ai-runtime-toolbar">
        <div><strong>{t("当前后端状态")}</strong><span>{t("每 10 秒自动刷新，仅管理员 1 可见")}</span></div>
        <button disabled={loading} onClick={() => void load()} type="button"><RefreshCw className={loading ? 'spin' : undefined} size={15} />{t("刷新")}</button>
      </div>
      {error ? <p className="ai-runtime-error" role="alert">{t(error)}</p> : null}
      <section className="ai-runtime-metrics">
        {metrics.map(({ icon: Icon, label: title, value, detail }) => (
          <article key={title}>
            <Icon aria-hidden="true" size={18} />
            <span>{title}</span>
            <strong>{initialLoading ? <SkeletonBlock height="1.2em" width="3em" /> : value ?? '—'}</strong>
            <small>{detail ?? (initialLoading ? <SkeletonBlock height="1.5em" width="9em" /> : '—')}</small>
          </article>
        ))}
      </section>
      <section className="ai-operations-panel">
        <header className="ai-operations-panel-header"><div><h2>{t('进程内存')}</h2><p>{t('RSS 为常驻内存，JS 堆、外部内存分别展示。')}</p></div></header>
        <DataTable<BackendRuntimeStatus['memory']['processes'][number]> pagination filterable compact data={data?.memory.processes || []}
          emptyText={error ? t('加载后端状态失败') : label}
          getRowId={item => String(item.pid)} loading={initialLoading ? { label, rows: 2 } : undefined} minWidth={700} columns={[
            {
              id: 'role', header: t('进程'), accessor: item => item.role,
              cell: item => <DataTableText primary={t(item.role === 'api' ? 'API 进程' : '执行进程')} secondary={`PID ${item.pid}`} />,
              loadingCell: <DataTableText primary={<SkeletonBlock height="1lh" width="5em" />} secondary={<SkeletonBlock height="1lh" width="4em" />} />,
            },
            { id: 'rss', header: 'RSS', accessor: item => item.rss, cell: item => memorySize(item.rss) },
            { id: 'heapUsed', header: t('JS 堆已用'), accessor: item => item.heapUsed, cell: item => memorySize(item.heapUsed) },
            { id: 'heapTotal', header: t('JS 堆已分配'), accessor: item => item.heapTotal, cell: item => memorySize(item.heapTotal) },
            { id: 'heapLimit', header: t('JS 堆上限'), accessor: item => item.heapLimit, cell: item => memorySize(item.heapLimit) },
            { id: 'external', header: t('外部内存'), accessor: item => item.external, cell: item => memorySize(item.external) },
          ]} />
      </section>
      <section className="ai-operations-panel ai-runtime-browser-panel">
        <header className="ai-operations-panel-header"><div><h2>{t("当前测试浏览器")}</h2><p>{t("展示所属用户、会话、页面与实时状态")}</p></div><span>{initialLoading ? <SkeletonBlock width="1em" /> : data?.browsers.length ?? '—'}</span></header>
        {data?.browsers.length ? (
          <DataTable<BackendRuntimeStatus['browsers'][number]>
            pagination filterable compact
            columns={[
              { id: 'page', header: t('页面'), accessor: item => item.title || item.sessionId, cell: item => <DataTableText primary={item.title || item.sessionId} secondary={item.currentUrl || 'about:blank'} /> },
              { id: 'user', header: t('用户'), accessor: item => item.userId || '', cell: item => item.userId || t('未知') },
              { id: 'kind', header: t('类型'), accessor: item => t(item.kind === 'subagent' ? '子 Agent' : '主会话'), cell: item => t(item.kind === 'subagent' ? '子 Agent' : '主会话') },
              { id: 'tabs', header: t('标签页'), accessor: item => item.tabCount, cell: item => item.tabCount },
              { id: 'status', header: t('状态'), accessor: item => item.busy ? t('使用中') : t(({ initializing: '正在初始化', ready: '就绪', running: '执行中', completed: '已完成', interrupted: '已中断', failed: '失败', closed: '已结束', blocked: '阻塞' } as Record<string, string>)[item.status] || item.status), cell: item => <DataTableStatus status={item.busy ? 'busy' : item.status}>{item.busy ? t('使用中') : t(({ initializing: '正在初始化', ready: '就绪', running: '执行中', completed: '已完成', interrupted: '已中断', failed: '失败', closed: '已结束', blocked: '阻塞' } as Record<string, string>)[item.status] || item.status)}</DataTableStatus> },
              { id: 'actions', header: t('操作'), cell: item => <Button variant="secondary" size="sm" isDisabled={closing === item.id} onPress={() => void closeBrowser(item.id)}><CircleStop size={15} />{t(closing === item.id ? '关闭中…' : '关闭浏览器')}</Button> },
            ]}
            data={data.browsers} emptyText={t('当前没有测试浏览器')} getRowId={item => item.id} minWidth={700}
          />
        ) : <EmptyState className="ai-operations-empty">{initialLoading ? <SkeletonBlock height="1em" width="10em" /> : t("当前没有测试浏览器")}</EmptyState>}
      </section>
    </div>
  );
}
