export const WORKSPACE_SETTINGS_CHANGED_EVENT = 'orbit:workspace-settings-changed';

export type WorkspaceSettingsChange = 'model' | 'runtime' | 'skills';
export type SettingsAutoSaveState = 'idle' | 'pending' | 'error';
