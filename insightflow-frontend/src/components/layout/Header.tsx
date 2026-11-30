import { useState, useRef, useEffect } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { Menu, User, LogOut, ShieldAlert, ChevronDown } from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { useUIStore } from '@/stores/ui-store';
import { ThemeSwitcher } from '@/components/ui/ThemeSwitcher';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { navItems } from './Sidebar';
import toast from 'react-hot-toast';

export function Header() {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, logout, logoutAll } = useAuthStore();
  const { setSidebarOpen } = useUIStore();
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [logoutAllConfirmOpen, setLogoutAllConfirmOpen] = useState(false);
  const [isLoggingOutAll, setIsLoggingOutAll] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!dropdownOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDropdownOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [dropdownOpen]);

  const matchedNav = navItems.find((item) => location.pathname.startsWith(item.path));
  const pageTitle = matchedNav?.label
    || (location.pathname.startsWith('/profile')
      ? 'Account Profile'
      : 'InsightFlow');
  const pageSubtitle = matchedNav?.subtitle
    || (location.pathname.startsWith('/profile')
      ? 'Personal information, security, preferences & system status'
      : undefined);

  const handleLogout = async () => {
    setDropdownOpen(false);
    try {
      await logout();
      toast.success('Signed out successfully');
      navigate('/login');
    } catch {
      toast.error('Logout error');
    }
  };

  const handleLogoutAllConfirm = async () => {
    setIsLoggingOutAll(true);
    try {
      await logoutAll();
      setLogoutAllConfirmOpen(false);
      toast.success('Signed out of all devices');
      navigate('/login');
    } catch {
      toast.error('Failed to sign out of all devices');
    } finally {
      setIsLoggingOutAll(false);
    }
  };

  return (
    <>
      <header className="flex h-[var(--header-height)] shrink-0 items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 sm:px-6">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => setSidebarOpen(true)}
            className="rounded-[var(--radius-sm)] p-2 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] lg:hidden focus-ring cursor-pointer"
            aria-label="Open navigation menu"
          >
            <Menu className="h-5 w-5" />
          </button>
          <div className="min-w-0">
            <h1 className="truncate text-sm sm:text-base font-semibold text-[hsl(var(--foreground))]">
              {pageTitle}
            </h1>
            {pageSubtitle && (
              <p className="hidden sm:block truncate text-xs text-[hsl(var(--muted-foreground))]">
                {pageSubtitle}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          <ThemeSwitcher />

          {/* User dropdown */}
          <div className="relative" ref={dropdownRef}>
            <button
              type="button"
              onClick={() => setDropdownOpen((o) => !o)}
              aria-expanded={dropdownOpen}
              aria-haspopup="menu"
              className="flex items-center gap-2 rounded-full py-1 pl-1 pr-2 hover:bg-[hsl(var(--accent))] transition-colors focus-ring cursor-pointer"
            >
              <div className="flex h-7 w-7 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-xs font-semibold text-[hsl(var(--primary-foreground))]">
                {user?.fullName?.charAt(0).toUpperCase() || 'U'}
              </div>
              <span className="hidden md:inline-block max-w-[140px] truncate text-sm font-medium text-[hsl(var(--foreground))]">
                {user?.fullName || 'User'}
              </span>
              <ChevronDown className="hidden md:block h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" />
            </button>

            <AnimatePresence>
              {dropdownOpen && (
                <motion.div
                  role="menu"
                  initial={{ opacity: 0, scale: 0.96, y: -4 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.96, y: -4 }}
                  transition={{ duration: 0.14 }}
                  className="absolute right-0 mt-2 z-40 w-56 rounded-[var(--radius-lg)] border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1.5 text-[hsl(var(--popover-foreground))] shadow-[var(--shadow-md)]"
                >
                  <div className="border-b border-[hsl(var(--border))] px-3.5 py-2.5">
                    <p className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                      {user?.fullName}
                    </p>
                    <p className="truncate text-xs text-[hsl(var(--muted-foreground))]">
                      {user?.email}
                    </p>
                  </div>

                  <div className="py-1">
                    <NavLink
                      to="/profile"
                      role="menuitem"
                      onClick={() => setDropdownOpen(false)}
                      className="flex items-center gap-2.5 px-3.5 py-2 text-sm text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))] transition-colors"
                    >
                      <User className="h-4 w-4 text-[hsl(var(--muted-foreground))]" />
                      Account Profile
                    </NavLink>
                  </div>

                  <div className="my-1 border-t border-[hsl(var(--border))]" />

                  <div className="py-1">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={handleLogout}
                      className="flex w-full items-center gap-2.5 px-3.5 py-2 text-sm text-red-600 dark:text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer"
                    >
                      <LogOut className="h-4 w-4" />
                      Sign out
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setDropdownOpen(false);
                        setLogoutAllConfirmOpen(true);
                      }}
                      className="flex w-full items-center gap-2.5 px-3.5 py-2 text-xs text-amber-600 dark:text-amber-400 hover:bg-amber-500/10 transition-colors cursor-pointer"
                    >
                      <ShieldAlert className="h-3.5 w-3.5" />
                      Sign out all devices
                    </button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </header>

      <ConfirmDialog
        open={logoutAllConfirmOpen}
        onClose={() => setLogoutAllConfirmOpen(false)}
        onConfirm={handleLogoutAllConfirm}
        title="Sign out all devices?"
        message="This will revoke all active sessions across your devices. You will need to sign in again."
        confirmLabel="Sign out all"
        variant="destructive"
        isLoading={isLoggingOutAll}
      />
    </>
  );
}
