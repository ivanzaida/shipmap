import { InstallationSchema } from '@shipmap/contracts';
import { formatDate } from '../components/status';
import { CursorTable } from './CursorTable';

export function InstallationsPage({ appId }: { appId: string }) {
  return (
    <CursorTable
      title="Installations"
      queryKey={['installations', appId]}
      path={`/v1/applications/${appId}/installations`}
      item={InstallationSchema}
      columns={['Installation', 'Target', 'Version', 'Channel', 'Last seen']}
      rowKey={(i) => i.id}
      row={(i) => [
        i.id.slice(0, 8),
        `${i.platform}/${i.arch}/${i.packageType}`,
        i.currentVersion,
        i.channelId.slice(0, 8),
        formatDate(i.lastSeenAt),
      ]}
    />
  );
}
