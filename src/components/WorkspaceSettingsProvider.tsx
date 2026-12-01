'use client';

import dynamic from 'next/dynamic';
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { Loader2, X } from 'lucide-react';
import { Dialog, Modal, ModalOverlay } from 'react-aria-components';
import { useWorkspaceAccess } from '@/components/WorkspaceAccessProvider';
import type { SettingsTab } from '@/config/settings';
import { useI18n } from '@/i18n/I18nProvider';
import { WORKSPACE_SETTINGS_CHANGED_EVENT, type SettingsAutoSaveState, type WorkspaceSettingsChange } from '@/lib/workspace-settings';
import styles from './WorkspaceSettingsProvider.module.css';

function SettingsLoading() {
  const { t } = useI18n();
  return <div className={styles.loading} role="status"><Loader2 aria-hidden="true" className="spin" size={20} />{t('正在读取配置')}</div>;
}

const SettingsContent = dynamic(() => import('@/components/EnvironmentSettings').then(module => module.EnvironmentSettings), {
  loading: SettingsLoading,
});

function settingsChanged(detail: WorkspaceSettingsChange) {
  return () => window.dispatchEvent(new CustomEvent(WORKSPACE_SETTINGS_CHANGED_EVENT, { detail }));
}

const modelSaved = settingsChanged('model');
const runtimeSaved = settingsChanged('runtime');
const skillsChanged = settingsChanged('skills');

const WorkspaceSettingsContext = createContext<{
  settingsOpen: boolean;
  openSettings?: (tab?: SettingsTab) => void;
}>({ settingsOpen: false });

export function useWorkspaceSettings() {
  return useContext(WorkspaceSettingsContext);
}

export function WorkspaceSettingsProvider({ children, userId }: { children: ReactNode; userId: string }) {
  const { t } = useI18n();
  const { settingsMenuVisible } = useWorkspaceAccess();
  const [tab, setTab] = useState<SettingsTab | null>(null);
  const [closing, setClosing] = useState(false);
  const saveState = useRef<SettingsAutoSaveState>('idle');
  const closeRequested = useRef(false);
  const settingsOpen = settingsMenuVisible && tab !== null;

  const openSettings = useCallback((initialTab: SettingsTab = 'general') => {
    if (settingsMenuVisible) setTab(initialTab);
  }, [settingsMenuVisible]);

  const close = useCallback(() => {
    closeRequested.current = false;
    saveState.current = 'idle';
    setClosing(false);
    setTab(null);
  }, []);

  function requestClose() {
    if (saveState.current === 'pending') {
      closeRequested.current = true;
      setClosing(true);
    } else {
      close();
    }
  }

  const onAutoSaveStateChange = useCallback((state: SettingsAutoSaveState) => {
    saveState.current = state;
    if (!closeRequested.current || state === 'pending') return;
    if (state === 'idle') close();
    else {
      closeRequested.current = false;
      setClosing(false);
    }
  }, [close]);

  return (
    <WorkspaceSettingsContext.Provider value={{ openSettings: settingsMenuVisible ? openSettings : undefined, settingsOpen }}>
      {children}
      {settingsOpen ? (
        <ModalOverlay className={styles.overlay} isDismissable={!closing} isKeyboardDismissDisabled={closing} isOpen onOpenChange={open => { if (!open) requestClose(); }}>
          <Modal className={styles.modal}>
            <Dialog aria-label={t('设置')} className={styles.dialog}>
              <button
                aria-label={t(closing ? '正在自动保存' : '关闭')}
                className={styles.close}
                data-slot="button"
                disabled={closing}
                onClick={requestClose}
                title={t(closing ? '正在自动保存' : '关闭')}
                type="button"
              >
                {closing ? <Loader2 aria-hidden="true" className="spin" size={18} /> : <X aria-hidden="true" size={20} />}
              </button>
              <SettingsContent
                activeTab={tab}
                defaultUserId={userId}
                onActiveTabChange={setTab}
                onAutoSaveStateChange={onAutoSaveStateChange}
                onModelSaved={modelSaved}
                onRuntimeSettingsSaved={runtimeSaved}
                onSkillsChanged={skillsChanged}
                presentation="workspace"
                userId={userId}
              />
            </Dialog>
          </Modal>
        </ModalOverlay>
      ) : null}
    </WorkspaceSettingsContext.Provider>
  );
}
