'use client';

import { useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const subscribe = () => () => {};

/**
 * Renders overlays (Modal, SlideOver) straight into <body>, so the page around them cannot
 * move or clip them: a parent's spacing (e.g. space-y-* adds margin-top), transform or
 * overflow would otherwise shift a `fixed inset-0` layer away from the viewport edges.
 * Nothing renders on the server or during hydration.
 */
export default function BodyPortal({ children }: { children: ReactNode }) {
  const isClient = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  return isClient ? createPortal(children, document.body) : null;
}
