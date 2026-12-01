'use client';

import React, { useEffect, useRef } from 'react';
import { getSchema } from '@tiptap/react';
import { DOMParser as PMDOMParser, DOMSerializer, type Schema } from '@tiptap/pm/model';
import { richTextExtensions } from '@/components/ui/RichTextEditor';

/**
 * Shows HTML written with RichTextEditor (broadcasts, lesson scripts). The HTML is parsed in an
 * inert document and rebuilt through the editor's schema, so only the editor's formats survive
 * (bold, italic, underline, strike, color, lists, safe links): no scripts, event handlers,
 * images or styles from anywhere else.
 */

let schema: Schema | null = null;
const richSchema = () => (schema ??= getSchema(richTextExtensions()));

function render(html: string): Node {
  const s = richSchema();
  const inert = new window.DOMParser().parseFromString(html, 'text/html');
  const doc = PMDOMParser.fromSchema(s).parse(inert.body);
  return DOMSerializer.fromSchema(s).serializeFragment(doc.content);
}

/** Text of the HTML as the database counts it (one line per paragraph or list item). */
export function richTextPlain(html: string): string {
  if (!html) return '';
  const withBreaks = html.replace(/<(br|\/p|\/li)[^>]*>/gi, '\n');
  const text =
    typeof window === 'undefined'
      ? withBreaks.replace(/<[^>]*>/g, '')
      : new window.DOMParser().parseFromString(withBreaks, 'text/html').body.textContent ?? '';
  return text.replace(/[ \t]+/g, ' ').replace(/\n\s*\n(\s*\n)+/g, '\n\n').trim();
}

export default function RichTextView({ html, className = '' }: { html: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.replaceChildren(render(html));
  }, [html]);
  return (
    <div
      ref={ref}
      className={
        'prose prose-sm max-w-none text-foreground break-words prose-p:my-1 prose-ul:my-1 prose-ol:my-1 ' +
        'prose-li:my-0.5 prose-a:text-primary [&>:first-child]:mt-0 [&>:last-child]:mb-0 ' +
        className
      }
    />
  );
}
