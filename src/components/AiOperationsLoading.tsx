'use client';

import { Button } from '@heroui/react/button';
import { AiOperationsHeader, AiOperationsShell } from '@/components/AiOperationsShell';
import { useI18n } from '@/i18n/I18nProvider';

function SkeletonLine({ width }: { width: string }) {
  return <i className="ai-operations-skeleton-line" style={{ inlineSize: width }} />;
}

function PanelHeadingSkeleton() {
  return <div>
    <h2><SkeletonLine width="6em" /></h2>
    <p><SkeletonLine width="15em" /></p>
  </div>;
}

function TableSkeleton({ columns }: { columns: number }) {
  return (
    <div className="ai-operations-table-section">
      <div className="ai-operations-panel-header"><PanelHeadingSkeleton /></div>
      {[0, 1, 2].map(row => (
        <div className="ai-operations-skeleton-table-row" key={row}>
          {Array.from({ length: columns }, (_, column) => (
            <SkeletonLine key={column} width={column === 0 ? '65%' : '45%'} />
          ))}
        </div>
      ))}
    </div>
  );
}

function OverviewSkeleton() {
  return (
    <div aria-hidden="true">
      <div className="ai-operations-meta-row"><SkeletonLine width="7em" /><SkeletonLine width="11em" /></div>
      <div className="ai-operations-metric-grid">
        {[0, 1, 2, 3].map(metric => (
          <div className="ai-operations-metric-card" key={metric}>
            <header><SkeletonLine width="5em" /><SkeletonLine width="1.25em" /></header>
            <strong><SkeletonLine width="2.4em" /></strong>
            <small><SkeletonLine width="8em" /></small>
          </div>
        ))}
      </div>
      <div className="ai-operations-analysis-grid">
        <div className="ai-operations-panel ai-operations-chart-panel">
          <div className="ai-operations-panel-header">
            <PanelHeadingSkeleton />
            <div className="ai-operations-chart-actions">
              <div className="ai-operations-chart-tabs ai-operations-skeleton-trend-tabs"><SkeletonLine width="8em" /></div>
              <div className="ai-operations-trend-user-filter">
                <div className="ai-operations-user-select ai-operations-skeleton-select"><SkeletonLine width="65%" /></div>
              </div>
            </div>
          </div>
          <div className="ai-operations-chart">
            <div className="ai-operations-chart-scale">
              {[0, 1, 2, 3, 4].map(tick => <SkeletonLine key={tick} width="65%" />)}
            </div>
            <div className="ai-operations-chart-grid"><span /><span /><span /><span /><span /></div>
            <div className="ai-operations-chart-columns">
              {[32, 48, 40, 60, 72, 55, 44, 64].map(height => (
                <div className="ai-operations-chart-column" key={height}>
                  <div className="ai-operations-chart-column-track">
                    <i className="ai-operations-stacked-bar ai-operations-skeleton-line" style={{ height: `${height}%` }} />
                  </div>
                  <span className="ai-operations-chart-label"><SkeletonLine width="1.8em" /></span>
                </div>
              ))}
            </div>
            <div className="ai-operations-chart-legend"><SkeletonLine width="5.5em" /><SkeletonLine width="5.5em" /></div>
          </div>
        </div>
        <div className="ai-operations-run-summary">
          <header><h2><SkeletonLine width="4em" /></h2><SkeletonLine width="1.25em" /></header>
          <div className="ai-operations-running-count">
            <strong><SkeletonLine width="1em" /></strong><span><SkeletonLine width="5em" /></span>
          </div>
          <dl className="ai-operations-summary-list">
            {[0, 1, 2, 3].map(index => (
              <div key={index}>
                <dt><SkeletonLine width="5.5em" /></dt>
                <dd><SkeletonLine width="2em" />{index === 1 ? <small><SkeletonLine width="4em" /></small> : null}</dd>
              </div>
            ))}
          </dl>
          <footer><SkeletonLine width="15em" /></footer>
        </div>
      </div>
      <div className="ai-operations-table-grid"><TableSkeleton columns={7} /><TableSkeleton columns={6} /></div>
      <div className="ai-operations-lower-grid"><TableSkeleton columns={5} /><TableSkeleton columns={3} /></div>
    </div>
  );
}

export function AiOperationsLoadingContent({ error, onRetry, focusHeading }: {
  error?: string;
  onRetry?: () => void;
  focusHeading?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="ai-operations-content">
      <AiOperationsHeader focusHeading={focusHeading} />
      {error ? <div role="alert"><p>{t(error)}</p><Button onPress={onRetry} size="sm">{t('重试')}</Button></div>
        : <><span className="sr-only" role="status">{t('正在读取统计数据…')}</span><OverviewSkeleton /></>}
    </div>
  );
}

export function AiOperationsLoading({ focusHeading, initialSidebarCollapsed, pending }: {
  focusHeading?: boolean;
  initialSidebarCollapsed?: boolean;
  pending?: boolean;
}) {
  return <AiOperationsShell initialSidebarCollapsed={initialSidebarCollapsed} pending={pending}>
    <AiOperationsLoadingContent focusHeading={focusHeading} />
  </AiOperationsShell>;
}
