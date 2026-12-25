import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { buildPageMetadataAsync } from '@/app/seo';
import { getUser, withAuthGuc } from '@/lib/auth/server';
import { isAdmin, isSuperAdmin } from '@/lib/auth/roles';
import { getActorOrganizationId } from '@/lib/tenant/organization';
import { prisma } from '@/lib/db/prisma';
import { countUnansweredMemberThreads, getSlaStatusForThreads } from '@/lib/messages/superAdminMessageQueries';
import AdminDataLoadError from '@/components/admin/AdminDataLoadError';
import AdminSuperMessagesClient from '@/components/admin/AdminSuperMessagesClient';
import {
  MessagesKit,
  type MessageThread,
} from '@/components/portal/kit/pages/admin-subviews/MessagesKit';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  return buildPageMetadataAsync({
  title: 'Portal messages (super admin)',
  description: 'Member, employer, and partner message threads with WorkforceAP staff.',
  path: '/admin/messages',
});
}

/** Compact relative-time caption, e.g. "2h ago" / "3d ago". */
function relativeTime(date: Date): string {
  const diffMs = Date.now() - date.getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/**
 * Load the member ↔ staff threads for the kit's read table. Mirrors the
 * default ("member") inbox of the legacy /api/admin/messages/threads loader:
 * member-kind threads that have at least one message, newest activity first.
 * Re-establishes the auth GUC context because RSC renders outside the root
 * layout's gucContextStorage scope (otherwise prisma runs with anonymous RLS).
 */
async function loadMemberThreads(organizationId?: string): Promise<MessageThread[]> {
  return withAuthGuc(async () => {
    const threads = await prisma.messageThread.findMany({
      where: {
        kind: 'member',
        member: {
          deletedAt: null,
          ...(organizationId ? { organizationId } : {}),
        },
        messages: { some: {} },
      },
      orderBy: { updatedAt: 'desc' },
      take: 100,
      select: {
        id: true,
        updatedAt: true,
        member: { select: { fullName: true, email: true } },
        messages: {
          orderBy: { createdAt: 'desc' as const },
          take: 1,
          select: { body: true, createdAt: true },
        },
      },
    });

    // SLA tells us whether the latest member message is still awaiting a staff
    // reply — sort unanswered threads FIRST so stale threads never fall behind row 30.
    const slaMap = await getSlaStatusForThreads(threads.map((t) => t.id));

    return threads
      .map((t) => {
        const last = t.messages[0];
        const email = t.member?.email?.trim() || undefined;
        const from = t.member?.fullName?.trim() || email || 'Unknown member';
        const subject = last
          ? last.body.length > 80
            ? `${last.body.slice(0, 77)}…`
            : last.body
          : 'No messages yet';
        const lastActiveDate = last?.createdAt ?? t.updatedAt;
        const needsReply = slaMap.get(t.id)?.needsCounselorReply ?? false;
        return {
          needsReply,
          lastActiveMs: lastActiveDate.getTime(),
          row: {
            id: t.id,
            from,
            email,
            subject,
            channel: 'In-app' as const,
            unread: needsReply,
            lastActive: relativeTime(lastActiveDate),
          },
        };
      })
      .sort((a, b) => {
        if (a.needsReply !== b.needsReply) return a.needsReply ? -1 : 1;
        return a.needsReply ? a.lastActiveMs - b.lastActiveMs : b.lastActiveMs - a.lastActiveMs;
      })
      .slice(0, 30)
      .map((item) => item.row);
  });
}

export default async function AdminMessagesPage({
  searchParams,
}: {
  searchParams?: Promise<{ ui?: string }>;
}) {
  const user = await getUser();
  if (!user) redirect('/login?redirectTo=/admin/messages');
  const superAdmin = await isSuperAdmin(user.id);
  const orgAdmin = superAdmin || (await isAdmin(user.id));
  if (!orgAdmin) redirect('/admin');
  const scopedOrgId = superAdmin ? undefined : await getActorOrganizationId(user.id);

  const params = await searchParams;
  const requestedUi = typeof params?.ui === 'string' ? params.ui : null;

  // Redesigned kit is now the DEFAULT; the legacy interactive inbox is still
  // available at ?ui=legacy (super-admin only). Org admins see their org's
  // threads sorted with oldest unanswered threads first.
  if (requestedUi !== 'legacy' || !superAdmin) {
    try {
      const [threads, unansweredCount] = await Promise.all([
        loadMemberThreads(scopedOrgId),
        withAuthGuc(() => countUnansweredMemberThreads(scopedOrgId)),
      ]);
      return <MessagesKit threads={threads} unansweredCount={unansweredCount} />;
    } catch (err) {
      console.error('[admin/messages] failed to load member threads:', err);
      return <AdminDataLoadError title="Could not load messages" />;
    }
  }

  return <AdminSuperMessagesClient />;
}
