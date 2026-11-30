import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import {
  Eye,
  EyeOff,
  User,
  Shield,
  Sliders,
  Activity,
  LogOut,
  ShieldAlert,
  CheckCircle,
  AlertCircle,
  Loader2,
  Sun,
  Moon,
  RefreshCw,
} from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { useThemeStore } from '@/stores/theme-store';
import { userApi, getApiBaseUrl } from '@/services/api';
import { formatDate, extractApiError, cn } from '@/lib/utils';
import {
  Button,
  Input,
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Badge,
  ConfirmDialog,
} from '@/components/ui';
import toast from 'react-hot-toast';

type ProfileTab = 'personal' | 'security' | 'preferences' | 'status';

const tabs: Array<{ id: ProfileTab; label: string; icon: typeof User }> = [
  { id: 'personal', label: 'Personal Information', icon: User },
  { id: 'security', label: 'Security', icon: Shield },
  { id: 'preferences', label: 'Preferences', icon: Sliders },
  { id: 'status', label: 'Application Status', icon: Activity },
];

export default function ProfilePage() {
  const navigate = useNavigate();
  const { user, fetchUser, logout, logoutAll } = useAuthStore();
  const { mode, toggleMode } = useThemeStore();

  const [activeTab, setActiveTab] = useState<ProfileTab>('personal');

  // Personal info state
  const [fullName, setFullName] = useState(user?.fullName || '');

  // Password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  // Session state
  const [logoutAllConfirmOpen, setLogoutAllConfirmOpen] = useState(false);
  const [isLoggingOutAll, setIsLoggingOutAll] = useState(false);

  // Health status state
  const [systemHealth, setSystemHealth] = useState<'checking' | 'healthy' | 'unhealthy'>('checking');
  const [healthMessage, setHealthMessage] = useState<string>('');

  useEffect(() => {
    if (user?.fullName) {
      setFullName(user.fullName);
    }
  }, [user?.fullName]);

  const checkHealth = useCallback(async () => {
    setSystemHealth('checking');
    try {
      const res = await fetch(`${getApiBaseUrl()}/health`);
      const data = await res.json();
      if (data.success) {
        setSystemHealth('healthy');
        setHealthMessage('Backend API is operational');
      } else {
        setSystemHealth('unhealthy');
        setHealthMessage('Backend reported abnormal status');
      }
    } catch {
      setSystemHealth('unhealthy');
      setHealthMessage('Unable to reach backend API');
    }
  }, []);

  useEffect(() => {
    checkHealth();
  }, [checkHealth]);

  const profileMutation = useMutation({
    mutationFn: async () => {
      await userApi.updateProfile({ fullName: fullName.trim() });
    },
    onSuccess: () => {
      toast.success('Profile updated successfully');
      fetchUser();
    },
    onError: (err) => {
      toast.error(extractApiError(err));
    },
  });

  const passwordMutation = useMutation({
    mutationFn: async () => {
      setPasswordError(null);
      if (newPassword !== confirmPassword) {
        throw new Error('New passwords do not match');
      }
      if (newPassword.length < 8) {
        throw new Error('Password must be at least 8 characters');
      }
      await userApi.changePassword({ currentPassword, newPassword });
    },
    onSuccess: () => {
      toast.success('Password changed successfully');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordError(null);
    },
    onError: (err) => {
      const msg = extractApiError(err);
      setPasswordError(msg);
      toast.error(msg);
    },
  });

  const handleLogout = async () => {
    try {
      await logout();
      toast.success('Signed out');
      navigate('/login');
    } catch {
      toast.error('Logout failed');
    }
  };

  const handleLogoutAllConfirm = async () => {
    setIsLoggingOutAll(true);
    try {
      await logoutAll();
      setLogoutAllConfirmOpen(false);
      toast.success('Signed out from all devices');
      navigate('/login');
    } catch {
      toast.error('Failed to log out all devices');
    } finally {
      setIsLoggingOutAll(false);
    }
  };

  const isDark = mode === 'dark';

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-[hsl(var(--foreground))] sm:text-2xl">
          Account Profile
        </h2>
        <p className="mt-0.5 text-sm text-[hsl(var(--muted-foreground))]">
          Manage your personal information, security, preferences, and application status
        </p>
      </div>

      {/* Section Tabs */}
      <div
        role="tablist"
        aria-label="Account Profile sections"
        className="flex flex-wrap gap-1.5 rounded-[var(--radius-lg)] border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 p-1"
      >
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isSelected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`tab-${tab.id}`}
              aria-selected={isSelected}
              aria-controls={`panel-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={cn(
                'inline-flex items-center gap-2 rounded-[var(--radius)] px-3 py-2 text-xs sm:text-sm font-medium transition-all focus-ring cursor-pointer',
                isSelected
                  ? 'bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-[var(--shadow-xs)]'
                  : 'text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]'
              )}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* 1. Personal Information */}
      {activeTab === 'personal' && (
        <div role="tabpanel" id="panel-personal" aria-labelledby="tab-personal">
          <Card>
            <CardHeader className="border-b border-[hsl(var(--border))] pb-5">
              <div className="flex flex-wrap items-center gap-4">
                <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-lg font-bold text-[hsl(var(--primary-foreground))]">
                  {user?.fullName?.charAt(0).toUpperCase() || 'U'}
                </div>
                <div className="min-w-0">
                  <CardTitle className="text-lg">{user?.fullName}</CardTitle>
                  <CardDescription className="mt-0.5">{user?.email}</CardDescription>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Badge variant="default" className="capitalize">
                      {user?.role || 'user'}
                    </Badge>
                    <span className="text-xs text-[hsl(var(--muted-foreground))]">
                      Joined {user?.createdAt ? formatDate(user.createdAt) : 'Recently'}
                    </span>
                  </div>
                </div>
              </div>
            </CardHeader>

            <CardContent className="pt-5">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  profileMutation.mutate();
                }}
                className="max-w-md space-y-4"
              >
                <Input
                  label="Full Name"
                  type="text"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  required
                />

                <Input
                  label="Email Address"
                  type="email"
                  value={user?.email || ''}
                  disabled
                  hint="Email address cannot be modified directly."
                />

                <Button
                  type="submit"
                  variant="primary"
                  isLoading={profileMutation.isPending}
                  disabled={!fullName.trim()}
                >
                  Save Profile
                </Button>
              </form>
            </CardContent>
          </Card>
        </div>
      )}

      {/* 2. Security */}
      {activeTab === 'security' && (
        <div role="tabpanel" id="panel-security" aria-labelledby="tab-security" className="space-y-6">
          {/* Change Password Card */}
          <Card>
            <CardHeader className="border-b border-[hsl(var(--border))] pb-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <CardTitle>Change Password</CardTitle>
                  <CardDescription className="mt-1">
                    Updating your password will revoke all active sessions on other devices.
                  </CardDescription>
                </div>
                <button
                  type="button"
                  onClick={() => setShowPasswords((s) => !s)}
                  aria-label={showPasswords ? 'Hide passwords' : 'Show passwords'}
                  className="rounded-[var(--radius-sm)] p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] focus-ring cursor-pointer"
                >
                  {showPasswords ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </CardHeader>

            <CardContent className="pt-5">
              {passwordError && (
                <div
                  role="alert"
                  className="mb-4 max-w-md rounded-[var(--radius)] border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300"
                >
                  {passwordError}
                </div>
              )}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  passwordMutation.mutate();
                }}
                className="max-w-md space-y-4"
              >
                <Input
                  label="Current Password"
                  type={showPasswords ? 'text' : 'password'}
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  required
                  autoComplete="current-password"
                />

                <Input
                  label="New Password"
                  type={showPasswords ? 'text' : 'password'}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  required
                  autoComplete="new-password"
                  hint="Minimum 8 characters"
                />

                <Input
                  label="Confirm New Password"
                  type={showPasswords ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                  autoComplete="new-password"
                />

                <Button type="submit" variant="primary" isLoading={passwordMutation.isPending}>
                  Update Password
                </Button>
              </form>
            </CardContent>
          </Card>

          {/* Session Management */}
          <Card>
            <CardHeader>
              <CardTitle>Session Management</CardTitle>
              <CardDescription>Manage your active login sessions across devices.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-3">
              <Button variant="outline" onClick={handleLogout}>
                <LogOut className="h-4 w-4" />
                Sign Out Current Session
              </Button>
              <Button variant="destructive" onClick={() => setLogoutAllConfirmOpen(true)}>
                <ShieldAlert className="h-4 w-4" />
                Sign Out All Devices
              </Button>
            </CardContent>
          </Card>
        </div>
      )}

      {/* 3. Preferences */}
      {activeTab === 'preferences' && (
        <div role="tabpanel" id="panel-preferences" aria-labelledby="tab-preferences">
          <Card>
            <CardHeader>
              <CardTitle>Appearance</CardTitle>
              <CardDescription>
                Choose between Dark and Light mode for your InsightFlow workspace.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="flex items-center justify-between gap-4 rounded-[var(--radius)] border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 p-4">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius)] bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]">
                    {isDark ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-[hsl(var(--foreground))]">
                      Theme Mode: {isDark ? 'Dark' : 'Light'}
                    </p>
                    <p className="text-xs text-[hsl(var(--muted-foreground))]">
                      Currently using {isDark ? 'dark' : 'light'} appearance.
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={toggleMode}
                  aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
                >
                  {isDark ? (
                    <>
                      <Sun className="h-4 w-4" />
                      Switch to Light
                    </>
                  ) : (
                    <>
                      <Moon className="h-4 w-4" />
                      Switch to Dark
                    </>
                  )}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* 4. Application Status */}
      {activeTab === 'status' && (
        <div role="tabpanel" id="panel-status" aria-labelledby="tab-status">
          <Card>
            <CardHeader className="flex flex-row items-start justify-between gap-4">
              <div>
                <CardTitle>System Connectivity</CardTitle>
                <CardDescription className="mt-1">
                  Live health status of the connected InsightFlow backend.
                </CardDescription>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={checkHealth}
                disabled={systemHealth === 'checking'}
              >
                <RefreshCw className={cn('h-3.5 w-3.5', systemHealth === 'checking' && 'animate-spin')} />
                Refresh
              </Button>
            </CardHeader>
            <CardContent>
              <div className="flex items-center justify-between gap-3 rounded-[var(--radius)] border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 p-4">
                <div className="flex items-center gap-3 min-w-0">
                  {systemHealth === 'checking' ? (
                    <Loader2 className="h-5 w-5 shrink-0 animate-spin text-[hsl(var(--primary))]" />
                  ) : systemHealth === 'healthy' ? (
                    <CheckCircle className="h-5 w-5 shrink-0 text-emerald-500" />
                  ) : (
                    <AlertCircle className="h-5 w-5 shrink-0 text-[hsl(var(--destructive))]" />
                  )}
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-[hsl(var(--foreground))]">
                      {systemHealth === 'checking'
                        ? 'Checking backend...'
                        : systemHealth === 'healthy'
                        ? 'API Connected'
                        : 'API Disconnected'}
                    </p>
                    <p className="truncate text-xs text-[hsl(var(--muted-foreground))]">
                      {healthMessage || getApiBaseUrl()}
                    </p>
                  </div>
                </div>
                <Badge variant="secondary" className="shrink-0 font-mono">
                  v1.0.0
                </Badge>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      <ConfirmDialog
        open={logoutAllConfirmOpen}
        onClose={() => setLogoutAllConfirmOpen(false)}
        onConfirm={handleLogoutAllConfirm}
        title="Sign out all devices?"
        message="Are you sure you want to log out from all devices? You will need to sign in again everywhere."
        confirmLabel="Sign out all"
        variant="destructive"
        isLoading={isLoggingOutAll}
      />
    </div>
  );
}
