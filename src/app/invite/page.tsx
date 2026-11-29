import type { Metadata } from 'next';
import InviteClient from './components/InviteClient';

export const metadata: Metadata = {
  title: 'Happy Hearts',
  robots: { index: false, follow: false },
};

/** Set a password from an invitation email (public). */
export default function InvitePage() {
  return <InviteClient />;
}
