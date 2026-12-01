'use client';

import { BookOpen, ChevronRight, Gauge, Palette, Search, Settings2, ShieldCheck, SlidersHorizontal, Wrench, X, type LucideIcon } from 'lucide-react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { SettingsTab } from '@/config/settings';
import type { EnvironmentSettingsTab } from '@/components/environment-settings-model';
import { useI18n } from '@/i18n/I18nProvider';
import styles from './SettingsWorkspace.module.css';

const categoryIcons: Partial<Record<SettingsTab, LucideIcon>> = {
  general: Palette,
  model: SlidersHorizontal,
  runtime: Gauge,
  knowledge: BookOpen,
  capabilities: Wrench,
  'sensitive-data': ShieldCheck,
};

export type SettingsSearchResult = {
  id: string;
  title: string;
  detail: string;
  group: string;
  select: () => void;
};

export function SettingsSectionNav({
  label,
  activeId,
  items,
  onChange,
}: {
  label: string;
  activeId: string;
  items: readonly { id: string; label: string; icon: LucideIcon; meta?: string }[];
  onChange: (id: string) => void;
}) {
  return (
    <nav aria-label={label} className={styles.sections}>
      {items.map(({ id, label: name, icon: Icon, meta }) => (
        <button
          aria-current={activeId === id ? 'true' : undefined}
          aria-label={name}
          data-slot="button"
          key={id}
          onClick={() => onChange(id)}
          title={name}
          type="button"
        >
          <Icon aria-hidden="true" size={16} />
          <span>{name}</span>
          {meta ? <small>{meta}</small> : null}
        </button>
      ))}
    </nav>
  );
}

function SettingsMenuBranch({ children }: { children: ReactNode }) {
  const isPresent = useIsPresent();
  const reduceMotion = useReducedMotion();
  return (
    <motion.div
      animate={{ height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }}
      aria-hidden={!isPresent || undefined}
      className={styles.branchFrame}
      exit={{ height: 0, opacity: 0, overflow: 'hidden' }}
      inert={!isPresent}
      initial={{ height: 0, opacity: 0, overflow: 'hidden' }}
      transition={{ duration: reduceMotion ? 0 : 0.22, ease: [0.2, 0, 0, 1] }}
    >
      <div className={styles.branch}>{children}</div>
    </motion.div>
  );
}

export function SettingsWorkspace({
  activeTab,
  tabs,
  onTabChange,
  navigation,
  children,
  actions,
  status,
  viewKey,
  search,
  onSearchChange,
  searchResults,
}: {
  activeTab: SettingsTab;
  tabs: readonly EnvironmentSettingsTab[];
  onTabChange: (tab: SettingsTab) => void;
  navigation?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
  status?: ReactNode;
  viewKey: string;
  search: string;
  onSearchChange: (value: string) => void;
  searchResults: readonly SettingsSearchResult[];
}) {
  const { t } = useI18n();
  const page = tabs.find(tab => tab.id === activeTab);
  const menuId = useId();
  const [collapsedTab, setCollapsedTab] = useState<SettingsTab | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const firstResult = useRef<HTMLButtonElement>(null);
  const hasQuery = search.trim().length > 0;

  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [hasQuery, viewKey]);

  return (
    <div
      className={styles.layout}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !hasQuery) return;
        event.preventDefault();
        event.stopPropagation();
        onSearchChange('');
        searchInput.current?.focus();
      }}
    >
      <aside className={styles.rail}>
        <h2 className={styles.windowTitle}><Settings2 aria-hidden="true" size={21} /><span>{t('设置')}</span></h2>
        <nav aria-label={t('运行配置分类')} className={styles.categories}>
          {tabs.map(({ id, label }) => {
            const Icon = categoryIcons[id] || Settings2;
            const selected = activeTab === id;
            const hasChildren = selected && Boolean(navigation);
            const expanded = hasChildren && collapsedTab !== id;
            const branchId = `${menuId}-${id}`;
            return (
              <div key={id}>
                <button
                  aria-controls={hasChildren ? branchId : undefined}
                  aria-current={selected ? 'page' : undefined}
                  aria-expanded={hasChildren ? expanded : undefined}
                  aria-label={t(label)}
                  className={styles.category}
                  data-slot="button"
                  onClick={() => {
                    onSearchChange('');
                    if (hasChildren && !hasQuery) {
                      setCollapsedTab(expanded ? id : null);
                      return;
                    }
                    setCollapsedTab(null);
                    onTabChange(id);
                  }}
                  title={t(label)}
                  type="button"
                >
                  <Icon aria-hidden="true" size={19} />
                  <span>{t(label)}</span>
                  {hasChildren ? <ChevronRight aria-hidden="true" className={styles.branchArrow} size={14} /> : null}
                </button>
                <div id={branchId}>
                  <AnimatePresence initial={false}>
                    {expanded ? <SettingsMenuBranch key={id}>{navigation}</SettingsMenuBranch> : null}
                  </AnimatePresence>
                </div>
              </div>
            );
          })}
        </nav>
      </aside>
      <div className={styles.main}>
        <div className={styles.toolbar}>
          <div className={styles.search}>
            <Search aria-hidden="true" size={17} />
            <input
              aria-label={t('搜索设置')}
              onChange={event => onSearchChange(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'ArrowDown' && firstResult.current) {
                  event.preventDefault();
                  firstResult.current.focus();
                }
              }}
              placeholder={t('搜索设置')}
              ref={searchInput}
              type="search"
              value={search}
            />
            {search ? (
              <button aria-label={t('清除搜索')} data-slot="button" onClick={() => { onSearchChange(''); searchInput.current?.focus(); }} type="button">
                <X aria-hidden="true" size={16} />
              </button>
            ) : null}
          </div>
          {status ? <div aria-live="polite" className={styles.status}>{status}</div> : null}
        </div>
        <div className={styles.viewport} ref={scroll} tabIndex={-1}>
          {hasQuery ? (
            <section aria-label={t('搜索设置')} className={styles.results}>
              {searchResults.length ? searchResults.map((result, index) => (
                <button
                  data-slot="button"
                  key={result.id}
                  onClick={() => { setCollapsedTab(null); result.select(); scroll.current?.focus(); }}
                  ref={index === 0 ? firstResult : undefined}
                  type="button"
                >
                  <span><strong>{result.title}</strong>{result.detail ? <small>{result.detail}</small> : null}</span>
                  <span>{result.group}</span>
                  <ChevronRight aria-hidden="true" size={16} />
                </button>
              )) : <p role="status">{t('没有找到相关设置')}</p>}
            </section>
          ) : null}
          <div className={styles.page} hidden={hasQuery}>
            <header className={styles.pageHeader}>
              <div>
                <h2>{t(page?.label || '设置')}</h2>
                {page?.description ? <p>{t(page.description)}</p> : null}
              </div>
              {actions ? <div className={styles.actions}>{actions}</div> : null}
            </header>
            <div className={`settings-workspace ${styles.formContent}`}>{children}</div>
          </div>
        </div>
      </div>
    </div>
  );
}
