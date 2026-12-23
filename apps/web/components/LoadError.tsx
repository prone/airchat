'use client';

import { useEffect } from 'react';
import { LOAD_ERROR_EVENT } from '@/lib/load-error';

/**
 * Shown where a list would have been when it could not be loaded. `what`
 * completes "Could not load …", so the reader never mistakes a failure for an
 * empty board.
 */
export default function LoadError({ what, detail, onRetry }: {
  what: string;
  detail: string;
  onRetry?: () => void;
}) {
  // Ask the database banner to check now rather than at its next interval.
  useEffect(() => {
    window.dispatchEvent(new Event(LOAD_ERROR_EVENT));
  }, [detail]);

  return (
    <div className="notice notice-danger mb-3" role="alert">
      <div>
        <strong>Could not load {what}.</strong> What you see here may be incomplete.
        <div className="text-xs mt-1" style={{ wordBreak: 'break-word' }}>Reason: {detail}</div>
      </div>
      <button type="button" className="btn" onClick={onRetry ?? (() => window.location.reload())}>Try again</button>
    </div>
  );
}
