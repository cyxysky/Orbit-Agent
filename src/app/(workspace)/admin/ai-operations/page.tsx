import { redirect } from 'next/navigation';
import { AiOperationsWorkspace } from '@/components/AiOperationsWorkspace';
import { readWorkspacePageContext } from '@/lib/backend-page-data';

export const dynamic = 'force-dynamic';

export default async function AiOperationsPage() {
  const context = await readWorkspacePageContext();
  if (!context.admin) redirect('/browser-chat');
  return <AiOperationsWorkspace initialSidebarCollapsed={context.sidebarCollapsed} />;
}
