import { createFileRoute } from '@tanstack/react-router';
import { requireSettingsPermission } from '@/lib/settings';
import { ArchiveImportsMonitor } from '@/components/admin/archive-imports-monitor';

export const Route = createFileRoute('/_app/admin/imports')({
  beforeLoad: async () => {
    await requireSettingsPermission('archives');
  },
  component: ArchiveImportsMonitor,
});
