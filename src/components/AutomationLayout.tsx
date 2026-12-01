'use client';

import { Plus, RefreshCw, SlidersHorizontal, Workflow } from 'lucide-react';
import type { ReactNode } from 'react';
import { WorkspaceOverflowMenu } from '@/components/WorkspaceOverflowMenu';
import { WorkspaceSidebarArchiveFilter, WorkspaceSidebarArchiveHeader } from '@/components/WorkspaceSidebarArchive';
import { SkeletonBlock, WorkspaceArchiveSkeleton } from '@/components/WorkspaceSkeleton';
import { useI18n } from '@/i18n/I18nProvider';

export function AutomationPageHeader({ loading, onCreate, onRefresh }: {
  loading?: boolean;
  onCreate?: () => void;
  onRefresh?: () => void;
}) {
  const { t } = useI18n();
  return (
    <header className="automation-page-header">
      <div>
        <h1>{t('自动化')}</h1>
        <p>{t('设定任务，交给 AI 按时执行并交付结果。')}</p>
      </div>
      <div className="automation-header-actions">
        <button className="automation-icon-action automation-secondary-action" disabled={!onCreate} onClick={onCreate} type="button">
          <Plus aria-hidden="true" size={16} /><span>{t('新建任务')}</span>
        </button>
        <button className="automation-icon-action" disabled={loading || !onRefresh} onClick={onRefresh} type="button">
          <RefreshCw aria-hidden="true" className={loading ? 'spin' : undefined} size={16} /><span>{t('刷新')}</span>
        </button>
      </div>
    </header>
  );
}

export function AutomationHistoryPane({ children, filter = '', loading, onCreate, onFilterChange, onRefresh }: {
  children?: ReactNode;
  filter?: string;
  loading?: boolean;
  onCreate?: () => void;
  onFilterChange?: (value: string) => void;
  onRefresh?: () => void;
}) {
  const { t } = useI18n();
  return (
    <section className="browser-chat-sidebar-section browser-chat-recent-section workspace-sidebar-archive browser-chat-conversation-history">
      <div className="browser-chat-recent-panel">
        <WorkspaceSidebarArchiveHeader actions={<>
          <button
            aria-label={t('新建任务')}
            className="ui-icon-button browser-chat-section-create"
            disabled={loading || !onCreate}
            onClick={onCreate}
            title={t('新建任务')}
            type="button"
          ><Plus aria-hidden="true" size={18} /></button>
          <WorkspaceOverflowMenu className="browser-chat-recent-actions" icon={<SlidersHorizontal size={16} />} label={t('更多操作')} title={t('更多操作')}>
            <button disabled={loading || !onRefresh} onClick={event => {
              event.currentTarget.closest('details')?.removeAttribute('open');
              onRefresh?.();
            }} type="button">
              <RefreshCw aria-hidden="true" size={14} /><span>{t('刷新')}</span>
            </button>
          </WorkspaceOverflowMenu>
        </>}>
          <WorkspaceSidebarArchiveFilter
            ariaLabel={t('筛选任务历史')}
            clearLabel={t('清空任务筛选')}
            clearTitle={t('清空筛选')}
            disabled={loading}
            onChange={value => onFilterChange?.(value)}
            placeholder={t('筛选任务')}
            value={filter}
          />
        </WorkspaceSidebarArchiveHeader>
        <div aria-busy={loading} className={loading ? 'browser-chat-history-stage is-loading' : 'browser-chat-history-stage'}>
          {loading ? <WorkspaceArchiveSkeleton label={t('正在加载任务')} /> : children}
        </div>
      </div>
    </section>
  );
}

export function AutomationEmptyState({ loading = false, onCreate }: { loading?: boolean; onCreate?: () => void }) {
  const { t } = useI18n();
  return (
    <section aria-busy={loading} className={`automation-empty-state${loading ? ' automation-loading-content' : ''}`}>
      {loading ? <span className="sr-only" role="status">{t('正在加载自动化任务')}</span> : null}
      <Workflow aria-hidden="true" size={24} />
      <h2>{loading ? <SkeletonBlock height="1.5em" width="8em" /> : t('还没有自动化任务')}</h2>
      <p>{loading ? <SkeletonBlock height="1.5em" width="16em" /> : t('从对话生成任务，或设定目标、操作指引和完成条件。')}</p>
      <button className="automation-icon-action automation-primary-action" disabled={loading || !onCreate} onClick={onCreate} type="button">
        <Plus aria-hidden="true" size={16} /><span>{t('新建任务')}</span>
      </button>
    </section>
  );
}

export function AutomationContentSkeleton({ taskSelected = false }: { taskSelected?: boolean }) {
  const { t } = useI18n();
  if (!taskSelected) return <AutomationEmptyState loading />;
  return (
    <div className="automation-loading-content" role="status">
      <span className="sr-only">{t('正在加载自动化任务')}</span>
      <div aria-hidden="true">
        <div className="automation-mobile-case-picker">
          <label>{t('自动化任务')}</label>
          <SkeletonBlock height={42} />
        </div>
        <section className="automation-case-section">
          <div className="automation-case-workbench">
            <article className="automation-case-detail">
              <section className="automation-case-overview">
                <header className="automation-case-detail-header">
                  <div className="automation-case-detail-heading">
                    <div className="automation-case-title-row"><h2><SkeletonBlock height="1.4em" width={224} /></h2></div>
                    <p><SkeletonBlock height="1.7em" width={294} /></p>
                  </div>
                  <div className="automation-case-actions">
                    <SkeletonBlock height={34} width={70} /><SkeletonBlock height={34} width={58} /><SkeletonBlock height={34} width={90} />
                  </div>
                </header>
                <div className="automation-case-context"><SkeletonBlock height={16} width={153} /><SkeletonBlock height={16} width={116} /></div>
              </section>
              <div className="automation-case-detail-sections">
                <section className="automation-case-subsection automation-run-history">
                  <div className="execution-history">
                    <header className="execution-history-heading"><div><h3>{t('执行记录')}</h3></div><SkeletonBlock height={34} width={130} /></header>
                    <div className="execution-latest">
                      <div className="execution-latest-heading"><SkeletonBlock height={16} width={108} /></div>
                      <div className="execution-latest-output automation-result-content">
                        <SkeletonBlock height={13} width="86%" /><SkeletonBlock height={13} width="59%" />
                      </div>
                    </div>
                  </div>
                </section>
                <aside className="automation-case-configuration">
                  <div className="automation-case-instruction">
                    <span>{t('执行目标')}</span>
                    <div className="automation-loading-lines"><SkeletonBlock height={12} /><SkeletonBlock height={12} width="70%" /></div>
                  </div>
                  <section className="automation-case-subsection automation-schedules">
                    <div className="automation-subsection-heading"><div><h3>{t('执行计划')}</h3></div><SkeletonBlock height={30} width={72} /></div>
                    <SkeletonBlock height={36} />
                  </section>
                </aside>
              </div>
            </article>
          </div>
        </section>
      </div>
    </div>
  );
}
