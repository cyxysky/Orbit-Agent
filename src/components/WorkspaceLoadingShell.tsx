'use client';

import { useEffect, useRef } from 'react';
import { Button } from '@heroui/react/button';
import { useSearchParams } from 'next/navigation';
import { AutomationContentSkeleton, AutomationHistoryPane, AutomationPageHeader } from '@/components/AutomationLayout';
import { WorkspaceNavigationSidebar } from '@/components/WorkspaceSidebar';
import { BrowserChatLoadingArchive, BrowserChatWorkspaceSkeleton } from '@/components/BrowserChatLoadingSkeleton';
import { useWorkspaceAccess } from '@/components/WorkspaceAccessProvider';
import type { WorkspacePath } from '@/components/workspace-navigation-context';
import { useSidebarCollapsed } from '@/hooks/useSidebarCollapsed';
import { useTheme } from '@/theme/ThemeProvider';
import { useI18n } from '@/i18n/I18nProvider';
import '@/app/styles/domains/browser-chat.css';
import '@/app/styles/domains/automation-workspace.css';
import '@/app/styles/domains/automation-execution-history.css';
import styles from './WorkspaceLoadingShell.module.css';

type GenericWorkspacePath = Exclude<WorkspacePath, '/admin/ai-operations'>;

const titles: Record<GenericWorkspacePath, string> = {
  '/browser-chat': '对话模式', '/automation': '自动化',
};

export function WorkspaceLoadingShell({ route, initialSidebarCollapsed, error, onRetry, focusHeading = false, pending = false }: {
  route: GenericWorkspacePath;
  initialSidebarCollapsed?: boolean;
  error?: string;
  onRetry?: () => void;
  focusHeading?: boolean;
  pending?: boolean;
}) {
  const { t } = useI18n();
  const searchParams = useSearchParams();
  const { mode, setMode } = useTheme();
  const access = useWorkspaceAccess();
  const initialCollapsed = initialSidebarCollapsed ?? access.initialSidebarCollapsed;
  const { collapsed, toggle } = useSidebarCollapsed(initialCollapsed);
  const main = useRef<HTMLElement>(null);
  useEffect(() => { if (focusHeading) main.current?.focus({ preventScroll: true }); }, [focusHeading, route]);
  const isChat = route === '/browser-chat';
  return <div className={`browser-chat-shell${isChat ? '' : ' automation-page-shell'}`} data-workspace-pending={pending ? route : undefined}>
    <section className={`browser-chat-layout ${isChat ? 'browser-chat-conversation-layout' : 'automation-layout'}${collapsed ? ' sidebar-collapsed' : ''}`}>
      <WorkspaceNavigationSidebar activeKey={route} className={isChat ? undefined : 'automation-sidebar'} collapsed={collapsed} showAiOperations={access.showAiOperations}
        onToggleCollapse={toggle}
        onThemeChange={setMode} themeMode={mode} translate={t}>
        {isChat ? <BrowserChatLoadingArchive /> : <AutomationHistoryPane loading />}
      </WorkspaceNavigationSidebar>
      <main aria-busy={!error} aria-label={t(titles[route])} className={`browser-chat-main ${styles.main}${isChat ? '' : ' automation-main'}`} ref={main} tabIndex={focusHeading ? -1 : undefined}>
        {error ? <div className={styles.error} role="alert"><p>{t(error)}</p><Button onPress={onRetry} size="sm">{t('重试')}</Button></div>
          : isChat ? <div className="browser-chat-conversation-surface"><BrowserChatWorkspaceSkeleton sessionLoading={!pending && Boolean(searchParams.get('sessionId')?.trim())} /></div>
            : <div className="automation-content"><AutomationPageHeader loading /><div className="automation-feedback" /><AutomationContentSkeleton taskSelected={!pending && Boolean(searchParams.get('caseId')?.trim())} /></div>}
      </main>
    </section>
  </div>;
}
