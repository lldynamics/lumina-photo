import { useEffect, useEffectEvent, useState } from 'react';
import { ChartColumn, MonitorSmartphone } from 'lucide-react';
import { useCatalog } from '../../context/CatalogContext';
import { useOverlay } from '../../context/OverlayContext';
import { useRefreshOnReturn, useResource } from '../../hooks/useResource';
import { apiGet } from '../../lib/api';
import type { Capacity, Overview } from '../../lib/insights';
import { pullReplica, type SyncPage } from '../../lib/mobileSync';
import { CollectionHeader, LoadNotice } from '../shared/CollectionTools';
import { MediaPicker } from '../shared/MediaPicker';
import { LibraryOverview } from './LibraryOverview';
import { SyncPanel } from './SyncPanel';

export default function InsightsView() {
  const [sync, setSync] = useState(false);
  const [year, setYear] = useState('');
  const { reloadToken } = useCatalog();
  const { toolDialog, setToolDialog, openLightbox } = useOverlay();
  const capacity = useResource(sync ? null : 'disk', signal => apiGet<Capacity>('/api/mobile/capacity', signal));
  const all = useResource(sync ? null : 'all', signal => apiGet<Overview>('/api/mobile/overview', signal));
  const selected = useResource(!sync && year ? year : null, signal => apiGet<Overview>('/api/mobile/overview?year=' + year, signal));
  const replica = useResource(sync ? 'sync' : null, signal => pullReplica(after =>
    apiGet<SyncPage>('/api/mobile/sync?after=' + after, signal)));
  const overview = year ? selected : all;
  const reload = () => {
    if (sync) replica.reload();
    else { all.reload(); capacity.reload(); if (year) selected.reload(); }
  };
  const busy = sync ? replica.loading : all.loading || overview.loading || capacity.loading;
  useRefreshOnReturn(reload);
  const reloadCurrentView = useEffectEvent(reload);
  useEffect(() => { if (reloadToken) reloadCurrentView(); }, [reloadToken]);
  useEffect(() => {
    if (sync && replica.error && !replica.data) setToolDialog(null);
  }, [sync, replica.error, replica.data, setToolDialog]);

  return (
    <>
      <CollectionHeader title="图库统计与同步" busy={busy} reload={reload} />
      <div className="@container flex-1 min-h-0 flex flex-col bg-[var(--lumina-bg)]">
        <div className="flex items-center gap-2 justify-between px-3 py-2 sm:px-5 shrink-0 w-full max-w-6xl mx-auto">
          <div className="tool-tabs flex-1 max-w-sm">
            <button type="button" aria-pressed={!sync} onClick={() => setSync(false)}>
              <ChartColumn className="size-4 hidden @min-[24rem]:block" />图库统计
            </button>
            <button type="button" aria-pressed={sync} onClick={() => setSync(true)}>
              <MonitorSmartphone className="size-4 hidden @min-[24rem]:block" />跨设备同步
            </button>
          </div>
        </div>
        <section key={sync ? 'sync' : year} data-scroll-container="true" aria-label={sync ? '跨设备同步' : '图库统计'} className="flex-1 min-h-0 overflow-y-auto">
          <div className="mx-auto max-w-6xl px-3 sm:px-5 pb-6">
            {sync ? (
              replica.data ? <SyncPanel replica={replica.data} reload={replica.reload} loading={replica.loading} /> :
                <LoadNotice error={replica.error} retry={replica.reload} label="正在读取同步记录…" />
            ) : !all.data || !overview.data ? (
              <LoadNotice error={all.error || overview.error} retry={reload} />
            ) : (
              <LibraryOverview all={all.data} data={overview.data} year={year} onYear={setYear} capacity={capacity} />
            )}
          </div>
        </section>
      </div>
      {toolDialog?.kind === 'visit' && (
        <MediaPicker title={toolDialog.label} filter={toolDialog.filter} onChoose={(item, items) => {
          setToolDialog(null);
          openLightbox(item, items, { boundary: false });
        }} />
      )}
    </>
  );
}
