'use client';

import { Gauge, MessageCircleMore, PanelLeft, Settings, Workflow } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import type { ThemeMode } from '@/theme/ThemeProvider';
import { AnimatedThemeToggler } from '@/components/ui/animated-theme-toggler';
import { AuroraText } from '@/components/ui/aurora-text';
import { useWorkspaceBrand } from '@/brand/WorkspaceBrandProvider';
import { OrbitIcon } from '@/components/OrbitIcon';
import { AdministratorLogoutButton } from '@/components/AdministratorSession';
import { useWorkspaceSettings } from '@/components/WorkspaceSettingsProvider';
import { useWorkspaceNavigation, type WorkspacePath } from '@/components/workspace-navigation-context';
import styles from './WorkspaceSidebar.module.css';

type WorkspaceSidebarProps = {
  children: ReactNode;
  className?: string;
  collapsed: boolean;
  collapseLabel: string;
  onToggleCollapse: () => void;
  onThemeChange: (theme: ThemeMode) => void;
  settingsLabel: string;
  themeMode: ThemeMode;
  themeToggleLabel: string;
  themeToggleTitle: string;
};

type WorkspaceModeTabsProps = {
  activeKey: WorkspacePath;
  aiOperationsLabel: string;
  ariaLabel: string;
  automationLabel: string;
  conversationLabel: string;
  showAiOperations?: boolean;
};

type WorkspaceNavigationSidebarProps = Pick<
  WorkspaceSidebarProps,
  'children' | 'className' | 'collapsed' | 'onThemeChange' | 'onToggleCollapse' | 'themeMode'
> & {
  activeKey: WorkspacePath;
  showAiOperations?: boolean;
  translate: (value: string) => string;
};

export function WorkspaceModeTabs({
  activeKey,
  aiOperationsLabel,
  ariaLabel,
  automationLabel,
  conversationLabel,
  showAiOperations = false,
}: WorkspaceModeTabsProps) {
  const { pendingPath, startNavigation } = useWorkspaceNavigation();
  const selectedKey = pendingPath || activeKey;
  const visibleConversationLabel = conversationLabel.replace(/(?:模式| Mode)$/u, '');
  const items = [
    { path: '/browser-chat', label: visibleConversationLabel, ariaLabel: conversationLabel, icon: MessageCircleMore },
    { path: '/automation', label: automationLabel, ariaLabel: automationLabel, icon: Workflow },
    ...(showAiOperations ? [{ path: '/admin/ai-operations', label: aiOperationsLabel, ariaLabel: aiOperationsLabel, icon: Gauge }] : []),
  ];

  return (
    <nav className="workspace-mode-tabs" aria-label={ariaLabel}>
      <div data-slot="tabs-list-container"><div className="tabs__list-container__scroller"><div data-slot="tabs-list">
        {items.map(({ path, label, ariaLabel: accessibleLabel, icon: Icon }) => <Link key={path} href={path} prefetch="auto" scroll={false}
          onNavigate={event => { if (startNavigation) { event.preventDefault(); startNavigation(path as WorkspacePath); } }}
          aria-label={accessibleLabel} aria-current={selectedKey === path ? 'page' : undefined} data-slot="tabs-tab" className="workspace-mode-link">
          <Icon aria-hidden="true" /><span className="workspace-mode-tab-label">{label}</span>
        </Link>)}
      </div></div></div>
    </nav>
  );
}

export function WorkspaceSidebar({
  children,
  className,
  collapsed,
  collapseLabel,
  onToggleCollapse,
  onThemeChange,
  themeMode,
  themeToggleLabel,
  themeToggleTitle,
  settingsLabel,
}: WorkspaceSidebarProps) {
  const { brandPrefix, brandText } = useWorkspaceBrand();
  const { openSettings, settingsOpen } = useWorkspaceSettings();
  return (
    <aside className={className ? `browser-chat-sidebar ${className}` : 'browser-chat-sidebar'}>
      <div className="browser-chat-brand">
        <strong className="browser-chat-brand-title">
          <OrbitIcon size={16} />
          {brandPrefix ? <AuroraText className="browser-chat-brand-aurora" speed={1.2}>{brandPrefix}</AuroraText> : null}
          {brandText ? <span>{brandText}</span> : null}
        </strong>
        <button
          aria-label={collapseLabel}
          className="ui-icon-button"
          onClick={onToggleCollapse}
          title={collapseLabel}
          type="button"
        >
          {collapsed ? <OrbitIcon size={16} /> : <PanelLeft aria-hidden="true" size={18} />}
        </button>
      </div>

      {children}

      <div className={`browser-chat-sidebar-footer ${styles.footer}`}>
        {openSettings ? (
          <button
            aria-expanded={settingsOpen}
            aria-haspopup="dialog"
            aria-label={settingsLabel}
            className={styles.command}
            data-slot="button"
            onClick={() => openSettings()}
            title={settingsLabel}
            type="button"
          >
            <Settings aria-hidden="true" size={20} />
          </button>
        ) : null}
        <div className={styles.secondary}>
          <AdministratorLogoutButton className={styles.command} />
          <AnimatedThemeToggler
            aria-label={themeToggleLabel}
            className={styles.command}
            data-slot="button"
            duration={600}
            onThemeChange={onThemeChange}
            theme={themeMode}
            title={themeToggleTitle}
          />
        </div>
      </div>
    </aside>
  );
}

export function WorkspaceNavigationSidebar({
  activeKey,
  children,
  className,
  collapsed,
  onThemeChange,
  onToggleCollapse,
  showAiOperations,
  themeMode,
  translate,
}: WorkspaceNavigationSidebarProps) {
  const lightTheme = themeMode === 'dark';
  return (
    <WorkspaceSidebar
      className={className}
      collapsed={collapsed}
      collapseLabel={translate(collapsed ? '展开侧边栏' : '折叠侧边栏')}
      onToggleCollapse={onToggleCollapse}
      onThemeChange={onThemeChange}
      settingsLabel={translate('设置')}
      themeMode={themeMode}
      themeToggleLabel={translate(lightTheme ? '切换到浅色模式' : '切换到深色模式')}
      themeToggleTitle={translate(lightTheme ? '浅色模式' : '深色模式')}
    >
      <WorkspaceModeTabs
        activeKey={activeKey}
        aiOperationsLabel={translate('AI 运营')}
        ariaLabel={translate('工作模式')}
        automationLabel={translate('自动化')}
        conversationLabel={translate('对话模式')}
        showAiOperations={showAiOperations}
      />
      {children}
    </WorkspaceSidebar>
  );
}
