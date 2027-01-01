import type { PortalNavItem } from './portalNav';
import { Award, BarChart3, BookOpen, Briefcase, CheckCircle, ClipboardCheck, ClipboardList, Compass, FileText, HelpCircle, Home, Layers, Library, MessageSquare, Shield, Sparkles, User } from 'lucide-react';
import { isWioaPortalAvailable } from '@/lib/wioa/wioaAvailability';

const WIOA_AVAILABLE = isWioaPortalAvailable(process.env.NEXT_PUBLIC_WIOA_ENABLED);

export const MEMBER_PORTAL_NAV_ITEMS_I18N: PortalNavItem[] = [
  { href: '/dashboard', label: 'nav:dashboard', group: 'primary', tab: 'journey', Icon: Home, tourTarget: 'tour-dashboard' },
  { href: '/dashboard/program', label: 'nav:programs', group: 'primary', tab: 'program', Icon: BookOpen, tourTarget: 'tour-programs' },
  {
    href: '/dashboard/jobs',
    label: 'nav:jobBoard',
    group: 'primary',
    tab: 'jobs',
    Icon: Briefcase,
    tourTarget: 'tour-jobs',
  },
  { href: '/dashboard/readiness', label: 'nav:myProgress', group: 'insights', tab: 'jobs', Icon: CheckCircle },
  { href: '/dashboard/ai-tools', label: 'nav:careerToolkit', group: 'primary', tab: 'me', Icon: Sparkles, tourTarget: 'tour-ai-tools' },
  { href: '/dashboard/certifications', label: 'nav:certifications', group: 'manage', tab: 'program', Icon: Award, aliases: ['/certifications'] },
  { href: '/dashboard/documents', label: 'nav:myDocuments', group: 'manage', tab: 'program', Icon: FileText },
  { href: '/dashboard/career-brief', label: 'nav:careerPlan', group: 'insights', tab: 'program', Icon: ClipboardList },
  ...(WIOA_AVAILABLE
    ? [
        {
          href: '/dashboard/learning/wioa-qualification',
          label: 'nav:fundingEligibility',
          group: 'insights',
          tab: 'program',
          Icon: Shield,
        } as PortalNavItem,
      ]
    : []),
  {
    href: '/dashboard/job-applications',
    label: 'nav:jobApplications',
    group: 'workflows',
    tab: 'jobs',
    Icon: FileText,
    aliases: ['/dashboard/ai-tools/application-tracker', '/applications'],
    badgeKey: 'applications_new',
  },
  { href: '/dashboard/resume', label: 'nav:resume', group: 'workflows', tab: 'jobs', Icon: FileText, aliases: ['/dashboard/ai-tools/resume-studio', '/dashboard/ai-tools/resume-analysis', '/dashboard/ai-tools/resume-rewriter', '/dashboard/ai-tools/resume-coach'] },
  {
    href: '/dashboard/learning',
    label: 'nav:learningHub',
    group: 'workflows',
    tab: 'me',
    Icon: Library,
    aliases: ['/resources', '/dashboard/career-library'],
    tourTarget: 'tour-learning',
  },
  {
    href: '/dashboard/learning/find-your-career',
    label: 'nav:findYourCareer',
    group: 'workflows',
    tab: 'me',
    Icon: Compass,
    aliases: ['/dashboard/learning/interest-profiler'],
  },
  {
    href: '/dashboard/assessment',
    label: 'nav:trainingPreassessment',
    group: 'insights',
    tab: 'me',
    Icon: ClipboardCheck,
    aliases: ['/dashboard/assessments', '/dashboard/skills-assessment'],
  },
  { href: '/dashboard/weekly-recap', label: 'nav:weeklyRecap', group: 'insights', tab: 'journey', Icon: BarChart3 },
  {
    href: '/dashboard/messages',
    label: 'nav:myCounselor',
    group: 'primary',
    tab: 'journey',
    Icon: MessageSquare,
    badgeKey: 'counselor_messages_unread',
    tourTarget: 'tour-messages',
  },
  { href: '/dashboard/resources', label: 'nav:resources', group: 'workflows', tab: 'me', Icon: Layers, tourTarget: 'tour-resources' },
  {
    href: '/dashboard/help',
    label: 'nav:helpSupport',
    group: 'manage',
    tab: 'me',
    Icon: HelpCircle,
    aliases: ['/help'],
  },
  { href: '/dashboard/guide', label: 'nav:memberGuide', group: 'manage', tab: 'me', Icon: BookOpen },
  {
    href: '/dashboard/profile',
    label: 'nav:profile',
    group: 'manage',
    tab: 'me',
    Icon: User,
    aliases: ['/profile', '/account'],
    tourTarget: 'tour-profile',
  },
];
