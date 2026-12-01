'use client';

import { Activity, Gauge, LockKeyhole, RefreshCw } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { useWorkspaceAccess } from '@/components/WorkspaceAccessProvider';
import { WorkspaceNavigationSidebar } from '@/components/WorkspaceSidebar';
import { useSidebarCollapsed } from '@/hooks/useSidebarCollapsed';
import { useI18n } from '@/i18n/I18nProvider';
import { useTheme } from '@/theme/ThemeProvider';
import '@/app/styles/domains/ai-operations-workspace.css';

const rangeOptions = [7, 30, 90] as const;

export type AiOperationsView = 'overview' | 'runtime';

export function AiOperationsShell({ children, initialSidebarCollapsed, pending }: {
  children: ReactNode;
  initialSidebarCollapsed?: boolean;
  pending?: boolean;
}) {
  const { t } = useI18n();
  const { mode, setMode } = useTheme();
  const access = useWorkspaceAccess();
  const { collapsed, toggle } = useSidebarCollapsed(initialSidebarCollapsed ?? access.initialSidebarCollapsed);

  return (
    <div className="browser-chat-shell ai-operations-page-shell" data-workspace-pending={pending ? '/admin/ai-operations' : undefined}>
      <section className={collapsed ? 'browser-chat-layout ai-operations-layout sidebar-collapsed' : 'browser-chat-layout ai-operations-layout'}>
        <WorkspaceNavigationSidebar
          activeKey="/admin/ai-operations"
          className="ai-operations-sidebar"
          collapsed={collapsed}
          onToggleCollapse={toggle}
          onThemeChange={setMode}
          showAiOperations={access.showAiOperations}
          themeMode={mode}
          translate={t}
        >
          <section aria-label={t('管理员')} className="browser-chat-sidebar-section ai-operations-sidebar-summary">
            <div aria-current="page" className="ai-operations-sidebar-current">
              <span className="ai-operations-sidebar-current-icon"><Gauge aria-hidden="true" size={16} /></span>
              <span>{t('运营视图')}</span>
            </div>
            <small className="ai-operations-sidebar-access">
              <LockKeyhole aria-hidden="true" size={12} />
              <span>{t('仅用户 1 可访问')}</span>
            </small>
          </section>
        </WorkspaceNavigationSidebar>
        <main className="browser-chat-main ai-operations-main">{children}</main>
      </section>
    </div>
  );
}

export function AiOperationsHeader({
  activeView = 'overview', rangeDays = 30, loading = false, focusHeading = false,
  onViewChange, onRangeChange, onRefresh,
}: {
  activeView?: AiOperationsView;
  rangeDays?: number;
  loading?: boolean;
  focusHeading?: boolean;
  onViewChange?: (view: AiOperationsView) => void;
  onRangeChange?: (days: number) => void;
  onRefresh?: () => void;
}) {
  const { t } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusHeading) heading.current?.focus({ preventScroll: true });
  }, [focusHeading]);

  return <>
    <header className="ai-operations-page-header">
      <div>
        <div className="ai-operations-eyebrow"><Activity size={14} /> {t('管理员专属')}</div>
        <h1 ref={heading} tabIndex={focusHeading ? -1 : undefined}>{t('AI 运营中心')}</h1>
        <p>{t('查看 AI 对话、自动化运行、模型使用、异常任务与系统运行状态。')}</p>
      </div>
      {activeView === 'overview' ? <div className="ai-operations-header-controls">
        <div className="ai-operations-range" aria-label={t('统计时间范围')}>
          {rangeOptions.map(days => (
            <button
              aria-pressed={rangeDays === days}
              className={rangeDays === days ? 'active' : undefined}
              disabled={loading || !onRangeChange}
              key={days}
              onClick={() => onRangeChange?.(days)}
              type="button"
            >
              {days} {t('天')}
            </button>
          ))}
        </div>
        <button className="ai-operations-refresh" disabled={loading || !onRefresh} onClick={onRefresh} type="button">
          <RefreshCw className={loading ? 'spin' : undefined} size={15} />
          {t('刷新')}
        </button>
      </div> : null}
    </header>
    <div className="ai-operations-page-tabs" role="tablist" aria-label={t('AI 运营子页面')}>
      <button aria-selected={activeView === 'overview'} className={activeView === 'overview' ? 'active' : undefined}
        disabled={!onViewChange} onClick={() => onViewChange?.('overview')} role="tab" type="button">{t('运营概览')}</button>
      <button aria-selected={activeView === 'runtime'} className={activeView === 'runtime' ? 'active' : undefined}
        disabled={!onViewChange} onClick={() => onViewChange?.('runtime')} role="tab" type="button">{t('后端状态')}</button>
    </div>
  </>;
}
