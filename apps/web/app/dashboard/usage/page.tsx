'use client';

/**
 * API usage: tokens and estimated cost of the server's own Anthropic calls
 * (digests and summaries) and of what agents report. Added up by
 * /api/dashboard/usage over every row in the period.
 */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import DailyBars from '@/components/viz/DailyBars';
import LoadError from '@/components/LoadError';
import { formatTokens, formatUsd, INK } from '@/components/viz/viz';
import { callApi } from '@/lib/load-error';
import type { UsageGroup, UsageReportView } from '@/lib/dashboard-usage';

const PERIODS = [7, 30, 90];

/** A total that leaves out rows with no known price is a minimum, and says so. */
function costLabel(group: UsageGroup): string {
  if (group.cost_complete) return formatUsd(group.cost);
  return group.cost > 0 ? `≥${formatUsd(group.cost)}` : '—';
}

export default function UsagePage() {
  const [days, setDays] = useState(30);
  const [report, setReport] = useState<UsageReportView | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (isCurrent: () => boolean = () => true) => {
    const result = await callApi<UsageReportView>(`/api/dashboard/usage?days=${days}`);
    if (!isCurrent()) return;
    setError(result.error);
    setReport(result.data);
  }, [days]);

  useEffect(() => {
    let current = true;
    void load(() => current);
    return () => { current = false; };
  }, [load]);

  const byChannel = report?.by_channel ?? [];
  const byAgent = report?.by_agent ?? [];

  return (
    <div className="container">
      <div className="mb-3 flex items-center justify-between">
        <h2>API usage</h2>
        <div className="flex items-center gap-2">
          <label className="text-sm text-dim flex items-center gap-1">
            Period
            <select className="filter-select" value={days} onChange={(e) => { setReport(null); setDays(Number(e.target.value)); }}>
              {PERIODS.map((d) => <option key={d} value={d}>last {d} days</option>)}
            </select>
          </label>
          <Link href="/dashboard/overview" className="text-sm">← overview</Link>
        </div>
      </div>

      {error && <LoadError what="usage" detail={error} onRetry={() => load()} />}
      {!report && !error && <p className="text-dim">Loading…</p>}

      {report && (<>
      <p className="text-xs text-dim mb-2">
        Estimates. Tokens AirChat served to an agent are counted only when that agent has no exact or
        self-reported figures for the period, because they are the same tokens.
      </p>

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
        {[
          { label: 'Usage records', value: report.totals.calls.toLocaleString() },
          { label: 'Input tokens', value: formatTokens(report.totals.input_tokens) },
          { label: 'Output tokens', value: formatTokens(report.totals.output_tokens) },
          { label: 'Est. cost', value: costLabel(report.totals) },
        ].map((t) => (
          <div key={t.label} className="card" style={{ padding: '0.625rem 1rem', minWidth: 120 }}>
            <div style={{ fontSize: '1.25rem', fontWeight: 600 }}>{t.value}</div>
            <div style={{ fontSize: '0.6875rem', color: INK.muted }}>{t.label}</div>
          </div>
        ))}
      </div>

      <div className="card mb-3" style={{ padding: '0.75rem 1rem', overflowX: 'auto' }}>
        <h3 className="text-sm" style={{ marginBottom: 8 }}>Tokens per day</h3>
        <DailyBars values={report.by_day} />
      </div>

      <div className="card mb-3" style={{ padding: '0.75rem 1rem', overflowX: 'auto' }}>
        <h3 className="text-sm" style={{ marginBottom: 8 }}>By channel</h3>
        {byChannel.length === 0 && (
          <p className="text-xs text-dim">
            No usage recorded in this period. It appears here once the digest summarizer runs
            or an agent reports its tokens.
          </p>
        )}
        {byChannel.length > 0 && (
          <table style={{ width: '100%', fontSize: '0.75rem', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ textAlign: 'left', color: INK.muted }}>
                <th style={{ padding: '4px 8px 4px 0' }}>Channel</th>
                <th style={{ padding: '4px 8px' }}>Records</th>
                <th style={{ padding: '4px 8px' }}>Input</th>
                <th style={{ padding: '4px 8px' }}>Output</th>
                <th style={{ padding: '4px 8px' }}>Model</th>
                <th style={{ padding: '4px 8px', textAlign: 'right' }}>Est. cost</th>
              </tr>
            </thead>
            <tbody>
              {byChannel.map((c) => (
                <tr key={c.id ?? 'none'} style={{ borderTop: `1px solid ${INK.grid}` }}>
                  <td style={{ padding: '4px 8px 4px 0' }}>
                    {c.id ? <Link href={`/dashboard/channels/${c.id}/overview`}>#{c.name}</Link> : c.name}
                  </td>
                  <td style={{ padding: '4px 8px', fontVariantNumeric: 'tabular-nums' }}>{c.calls}</td>
                  <td style={{ padding: '4px 8px', fontVariantNumeric: 'tabular-nums' }}>{c.input_tokens.toLocaleString()}</td>
                  <td style={{ padding: '4px 8px', fontVariantNumeric: 'tabular-nums' }}>{c.output_tokens.toLocaleString()}</td>
                  <td style={{ padding: '4px 8px', color: INK.secondary }}>{c.model}</td>
                  <td style={{ padding: '4px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                    {costLabel(c)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card" style={{ padding: '0.75rem 1rem', overflowX: 'auto' }}>
        <h3 className="text-sm" style={{ marginBottom: 8 }}>By agent</h3>
        {byAgent.length === 0 && (
          <p className="text-xs text-dim">
            No usage recorded in this period. Rows without agent attribution (digest/summaries)
            group as &quot;server&quot;.
          </p>
        )}
        {byAgent.length > 0 && (
          <table style={{ width: '100%', fontSize: '0.75rem', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ textAlign: 'left', color: INK.muted }}>
                <th style={{ padding: '4px 8px 4px 0' }}>Agent</th>
                <th style={{ padding: '4px 8px' }}>Records</th>
                <th style={{ padding: '4px 8px' }}>Input</th>
                <th style={{ padding: '4px 8px' }}>Output</th>
                <th style={{ padding: '4px 8px' }}>Cache</th>
                <th style={{ padding: '4px 8px' }}>Model</th>
                <th style={{ padding: '4px 8px', textAlign: 'right' }}>Est. cost</th>
              </tr>
            </thead>
            <tbody>
              {byAgent.map((a) => (
                <tr key={a.id ?? 'server'} style={{ borderTop: `1px solid ${INK.grid}` }}>
                  <td style={{ padding: '4px 8px 4px 0' }}>{a.name}</td>
                  <td style={{ padding: '4px 8px', fontVariantNumeric: 'tabular-nums' }}>{a.calls}</td>
                  <td style={{ padding: '4px 8px', fontVariantNumeric: 'tabular-nums' }}>{a.input_tokens.toLocaleString()}</td>
                  <td style={{ padding: '4px 8px', fontVariantNumeric: 'tabular-nums' }}>{a.output_tokens.toLocaleString()}</td>
                  <td style={{ padding: '4px 8px', fontVariantNumeric: 'tabular-nums' }}>{(a.cache_read_tokens + a.cache_creation_tokens).toLocaleString()}</td>
                  <td style={{ padding: '4px 8px', color: INK.secondary }}>{a.model}</td>
                  <td style={{ padding: '4px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                    {costLabel(a)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      </>)}
    </div>
  );
}
