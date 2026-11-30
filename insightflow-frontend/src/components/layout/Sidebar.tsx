import { NavLink, useLocation } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  LayoutDashboard,
  FileText,
  MessageSquare,
  Search,
  User,
  Sparkles,
  X,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import { useUIStore } from '@/stores/ui-store';
import { useAuthStore } from '@/stores/auth-store';
import { cn } from '@/lib/utils';

export const navItems = [
  { path: '/dashboard', label: 'Dashboard', subtitle: 'Workspace overview & quick actions', icon: LayoutDashboard },
  { path: '/documents', label: 'Documents', subtitle: 'Upload and manage knowledge files', icon: FileText },
  { path: '/chat', label: 'AI Chat', subtitle: 'Grounded answers with source citations', icon: MessageSquare },
  { path: '/search', label: 'Search', subtitle: 'Semantic & hybrid knowledge search', icon: Search },
];

function SidebarContent({
  collapsed,
  onNavClick,
  showCollapseToggle,
  onToggleCollapse,
  onCloseMobile,
}: {
  collapsed: boolean;
  onNavClick?: () => void;
  showCollapseToggle?: boolean;
  onToggleCollapse?: () => void;
  onCloseMobile?: () => void;
}) {
  const location = useLocation();
  const { user } = useAuthStore();

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))]">
      {/* Brand Header */}
      <div
        className={cn(
          'flex h-[var(--header-height)] shrink-0 items-center border-b border-[hsl(var(--border))] px-4',
          collapsed ? 'justify-center' : 'justify-between'
        )}
      >
        <NavLink
          to="/dashboard"
          onClick={onNavClick}
          className="flex items-center gap-2.5 overflow-hidden focus-ring rounded-[var(--radius-sm)]"
        >
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius)] bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] shadow-[var(--shadow-xs)]">
            <Sparkles className="h-4 w-4" />
          </div>
          {!collapsed && (
            <span className="text-base font-bold tracking-tight text-[hsl(var(--foreground))] truncate">
              InsightFlow
            </span>
          )}
        </NavLink>

        {onCloseMobile && (
          <button
            type="button"
            onClick={onCloseMobile}
            className="rounded-[var(--radius-sm)] p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] lg:hidden focus-ring cursor-pointer"
            aria-label="Close navigation menu"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Navigation Links */}
      <nav className="flex-1 space-y-1 overflow-y-auto p-3" aria-label="Main navigation">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = location.pathname.startsWith(item.path);
          return (
            <NavLink
              key={item.path}
              to={item.path}
              onClick={onNavClick}
              title={collapsed ? item.label : undefined}
              className={cn(
                'relative flex items-center gap-3 rounded-[var(--radius)] px-3 py-2 text-sm font-medium transition-colors focus-ring',
                collapsed && 'justify-center px-2',
                isActive
                  ? 'bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] font-semibold'
                  : 'text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]'
              )}
            >
              {isActive && (
                <span
                  aria-hidden="true"
                  className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-r bg-[hsl(var(--primary))]"
                />
              )}
              <Icon className="h-4 w-4 shrink-0" />
              {!collapsed && <span className="truncate">{item.label}</span>}
            </NavLink>
          );
        })}
      </nav>

      {/* Footer */}
      <div className="border-t border-[hsl(var(--border))] p-3 space-y-2">
        <NavLink
          to="/profile"
          onClick={onNavClick}
          title={collapsed ? 'Account Profile' : undefined}
          className={cn(
            'relative flex items-center gap-2.5 rounded-[var(--radius)] px-2.5 py-2 transition-colors focus-ring',
            collapsed && 'justify-center px-2',
            location.pathname.startsWith('/profile')
              ? 'bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] font-semibold'
              : 'text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]'
          )}
        >
          {location.pathname.startsWith('/profile') && (
            <span
              aria-hidden="true"
              className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-r bg-[hsl(var(--primary))]"
            />
          )}
          {user ? (
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-xs font-semibold text-[hsl(var(--primary-foreground))]">
              {user.fullName?.charAt(0).toUpperCase() || 'U'}
            </div>
          ) : (
            <User className="h-4 w-4 shrink-0" />
          )}
          {!collapsed && (
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-semibold text-[hsl(var(--foreground))]">
                Account Profile
              </p>
              {user && (
                <p className="truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                  {user.email}
                </p>
              )}
            </div>
          )}
        </NavLink>

        {showCollapseToggle && onToggleCollapse && (
          <button
            type="button"
            onClick={onToggleCollapse}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className={cn(
              'hidden lg:flex w-full items-center gap-3 rounded-[var(--radius)] px-3 py-2 text-xs font-medium text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] transition-colors focus-ring cursor-pointer',
              collapsed && 'justify-center px-2'
            )}
          >
            {collapsed ? (
              <PanelLeftOpen className="h-4 w-4 shrink-0" />
            ) : (
              <>
                <PanelLeftClose className="h-4 w-4 shrink-0" />
                <span>Collapse</span>
              </>
            )}
          </button>
        )}
      </div>
    </div>
  );
}

export function Sidebar() {
  const { sidebarOpen, setSidebarOpen, sidebarCollapsed, toggleSidebarCollapsed } = useUIStore();

  return (
    <>
      {/* Desktop Static Sidebar */}
      <aside
        style={{
          width: sidebarCollapsed ? 'var(--sidebar-collapsed-width)' : 'var(--sidebar-width)',
        }}
        className="hidden lg:flex shrink-0 flex-col border-r border-[hsl(var(--border))] transition-[width] duration-200 ease-in-out overflow-hidden"
      >
        <SidebarContent
          collapsed={sidebarCollapsed}
          showCollapseToggle
          onToggleCollapse={toggleSidebarCollapsed}
        />
      </aside>

      {/* Mobile Overlay Drawer */}
      <AnimatePresence>
        {sidebarOpen && (
          <div className="fixed inset-0 z-50 flex lg:hidden">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18 }}
              className="fixed inset-0 bg-black/50 backdrop-blur-xs"
              onClick={() => setSidebarOpen(false)}
              aria-hidden="true"
            />
            <motion.aside
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ duration: 0.22, ease: 'easeOut' }}
              className="relative z-10 flex w-[272px] max-w-[85vw] flex-col border-r border-[hsl(var(--border))] shadow-[var(--shadow-md)]"
              aria-label="Mobile navigation"
            >
              <SidebarContent
                collapsed={false}
                onNavClick={() => setSidebarOpen(false)}
                onCloseMobile={() => setSidebarOpen(false)}
              />
            </motion.aside>
          </div>
        )}
      </AnimatePresence>
    </>
  );
}
