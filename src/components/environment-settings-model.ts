import type { SettingsTab } from '@/config/settings';

export type EnvironmentSettingsTab = {
  id: SettingsTab;
  label: string;
  description: string;
};

export const environmentSettingsTabs: EnvironmentSettingsTab[] = [
  { id: 'general', label: '外观与偏好', description: '语言与品牌' },
  { id: 'model', label: '模型与供应商', description: '模型、密钥和服务地址' },
  { id: 'runtime', label: 'Agent 运行', description: '推理、上下文和并发策略' },
  { id: 'knowledge', label: '知识库', description: '导入、管理业务知识包和下载模板' },
  { id: 'capabilities', label: '工具能力', description: '工具开关、浏览器、文件、桌面和外部连接' },
  { id: 'sensitive-data', label: '安全与隐私', description: '敏感数据过滤、检测和评测' },
];

const administratorOnlySettingsTabs = new Set<SettingsTab>([
  'model',
  'runtime',
  'browser',
  'capabilities',
  'sensitive-data',
]);

export function isAdministratorOnlySettingsTab(tab: SettingsTab) {
  return administratorOnlySettingsTabs.has(tab);
}

export function environmentSettingsTabsForUser(userId?: string, defaultUserId = '1') {
  if ((userId || '').trim() === defaultUserId.trim()) return environmentSettingsTabs;
  return environmentSettingsTabs.filter((tab) => !administratorOnlySettingsTabs.has(tab.id));
}
