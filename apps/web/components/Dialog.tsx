'use client';

import { useEffect, useRef } from 'react';

/**
 * A modal built on the browser's own <dialog>: showModal() keeps focus inside,
 * makes the page behind inert, closes on Escape and returns focus to where it
 * was. Clicking the backdrop closes it too.
 */
export default function Dialog({ label, onClose, children }: {
  label: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);

  return (
    <dialog
      ref={ref}
      className="profile-card"
      aria-label={label}
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      // A second Escape can close it without asking. `open` is checked because
      // React's development mode closes and reopens it once on mount.
      onClose={() => { if (ref.current && !ref.current.open) onClose(); }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="profile-body">{children}</div>
    </dialog>
  );
}
