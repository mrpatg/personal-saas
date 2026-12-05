import type { AppNavItem } from '../layouts/AppLayout.astro';

/** 24x24 outline icon paths for the signed-in navigation. */
const icons = {
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  clients: 'M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6m13 9v-1a4 4 0 0 0-3-3.87M16 4.13a3 3 0 0 1 0 5.74',
  invoices: 'M7 3h10a2 2 0 0 1 2 2v16l-3-2-2 2-2-2-2 2-2-2-3 2V5a2 2 0 0 1 2-2zm2 6h6m-6 4h6',
  activity: 'M12 7v5l3 2m6-2a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
  calendar: 'M8 3v3m8-3v3M4 9h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm3 8h2m4 0h2m-8 4h2',
  leads: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm-1 9h5l2 3h4l2-3h5',
  assistant: 'M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z',
  projects: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
};

/** Client area navigation. */
export const clientNav: AppNavItem[] = [
  { label: 'Overview', href: '/app', icon: icons.home },
  { label: 'Projects', href: '/app/projects', icon: icons.projects },
  { label: 'Invoices', href: '/app/invoices', icon: icons.invoices },
];

/** Admin area navigation. */
export const adminNav: AppNavItem[] = [
  { label: 'Overview', href: '/admin', icon: icons.home },
  { label: 'Leads', href: '/admin/leads', icon: icons.leads },
  { label: 'Calendar', href: '/admin/calendar', icon: icons.calendar },
  { label: 'Clients', href: '/admin/clients', icon: icons.clients },
  { label: 'Projects', href: '/admin/projects', icon: icons.projects },
  { label: 'Invoices', href: '/admin/invoices', icon: icons.invoices },
  { label: 'Activity', href: '/admin/activity', icon: icons.activity },
  // On phones it's reached from the Overview page instead.
  { label: 'Assistant', href: '/admin/assistant', icon: icons.assistant, desktopOnly: true },
];
