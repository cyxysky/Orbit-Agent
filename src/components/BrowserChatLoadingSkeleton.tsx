'use client';

import { Plus, SlidersHorizontal } from 'lucide-react';
import { OrbitIcon } from '@/components/OrbitIcon';
import { WorkspaceSidebarArchiveFilter, WorkspaceSidebarArchiveHeader } from '@/components/WorkspaceSidebarArchive';
import { SkeletonBlock, WorkspaceArchiveSkeleton } from '@/components/WorkspaceSkeleton';
import { useI18n } from '@/i18n/I18nProvider';

export function BrowserChatEmptyStart({ loading = false }: { loading?: boolean }) {
  const { t } = useI18n();
  return (
    <section aria-busy={loading} aria-label={t('开始新对话')} className="browser-chat-empty-start">
      <div className="browser-chat-empty-heading">
        <div className="browser-chat-empty-icon"><OrbitIcon size={64} /></div>
        <span>Orbit</span>
      </div>
    </section>
  );
}

export function BrowserChatLoadingArchive() {
  const { t } = useI18n();
  return (
    <section className="browser-chat-sidebar-section browser-chat-recent-section workspace-sidebar-archive browser-chat-conversation-history">
      <div className="browser-chat-recent-panel">
        <WorkspaceSidebarArchiveHeader actions={<>
          <button aria-label={t('新建对话')} className="ui-icon-button browser-chat-section-create" disabled type="button"><Plus aria-hidden="true" size={18} /></button>
          <button aria-label={t('对话操作')} className="ui-icon-button browser-chat-section-create" disabled type="button"><SlidersHorizontal aria-hidden="true" size={16} /></button>
        </>}>
          <WorkspaceSidebarArchiveFilter
            ariaLabel={t('筛选对话历史')}
            clearLabel={t('清空对话筛选')}
            clearTitle={t('清空筛选')}
            disabled
            onChange={() => {}}
            placeholder={t('搜索对话')}
            value=""
          />
        </WorkspaceSidebarArchiveHeader>
        <div aria-busy="true" className="browser-chat-history-stage is-loading">
          <WorkspaceArchiveSkeleton label={t('正在加载对话')} />
        </div>
      </div>
    </section>
  );
}

export function BrowserChatHeaderSkeleton({ toolCount = 4, showRuntime = true, showMenu = true }: {
  toolCount?: number;
  showRuntime?: boolean;
  showMenu?: boolean;
}) {
  return (
    <header aria-hidden="true" className="browser-chat-conversation-header browser-chat-header-skeleton">
      <div className="browser-chat-conversation-title-area"><SkeletonBlock height={15} width={176} /></div>
      <div className="browser-chat-conversation-header-actions">
        <div className="browser-chat-conversation-tools">
          {Array.from({ length: toolCount }, (_, index) => (
            <span className="browser-chat-conversation-direct-action" key={index}><SkeletonBlock height={16} width={16} /></span>
          ))}
        </div>
        {showRuntime ? <span className="browser-chat-conversation-direct-action"><SkeletonBlock height={16} width={16} /></span> : null}
        {showMenu ? <span className="browser-chat-conversation-direct-action"><SkeletonBlock height={16} width={16} /></span> : null}
      </div>
    </header>
  );
}

export function BrowserChatWorkspaceSkeleton({ sessionLoading = false }: { sessionLoading?: boolean }) {
  const { t } = useI18n();
  return (
    <div aria-busy="true" className={`browser-chat-chat-pane${sessionLoading ? ' has-messages' : ''}`}>
      {sessionLoading ? <>
        <BrowserChatHeaderSkeleton />
        <div className="browser-chat-message-stage"><BrowserChatLoadingSkeleton label={t('正在加载对话')} /></div>
      </> : <BrowserChatEmptyStart loading />}
      <div aria-hidden="true" className="browser-chat-composer-shell">
        <div className="browser-chat-compose">
          <div className="browser-chat-inline-editor"><SkeletonBlock height={13} width={100} /></div>
          <div className="browser-chat-compose-actions">
            <div className="browser-chat-compose-tools">
              {[0, 1, 2, 3].map(index => <span className="browser-chat-composer-placeholder-control" key={index}><SkeletonBlock height={17} width={17} /></span>)}
            </div>
            <div className="browser-chat-compose-submit">
              <SkeletonBlock height={16} width={16} />
              <div className="browser-chat-model-control"><SkeletonBlock height={14} width={108} /></div>
              <span className="browser-chat-composer-placeholder-control"><SkeletonBlock height={28} width={28} /></span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function BrowserChatLoadingSkeleton({ label }: { label: string }) {
  return (
    <div className="browser-chat-loading-skeleton" role="status">
      <span className="sr-only">{label}</span>
      <div aria-hidden="true" className="browser-chat-skeleton-messages">
        <div className="browser-chat-skeleton-user">
          <SkeletonBlock height={13} width="90%" /><SkeletonBlock height={13} width="62%" />
        </div>
        <div className="browser-chat-skeleton-reply">
          <SkeletonBlock height={15} width="27%" />
          <SkeletonBlock height={13} width="94%" /><SkeletonBlock height={13} width="86%" />
          <SkeletonBlock height={13} width="64%" />
        </div>
      </div>
    </div>
  );
}
