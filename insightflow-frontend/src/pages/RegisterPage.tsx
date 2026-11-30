import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Sparkles, Eye, EyeOff } from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { extractApiError } from '@/lib/utils';
import { Button, Input, Card, ThemeSwitcher } from '@/components/ui';
import toast from 'react-hot-toast';

export default function RegisterPage() {
  const navigate = useNavigate();
  const { register, isLoading } = useAuthStore();

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!fullName.trim()) {
      setError('Full name is required');
      return;
    }
    if (!email.trim()) {
      setError('Valid email address is required');
      return;
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters long');
      return;
    }

    try {
      await register(fullName.trim(), email.trim().toLowerCase(), password);
      toast.success('Registration successful! Please sign in.');
      navigate('/login');
    } catch (err: unknown) {
      setError(extractApiError(err));
    }
  };

  return (
    <div className="relative flex min-h-screen w-full items-center justify-center bg-[hsl(var(--background))] p-4 text-[hsl(var(--foreground))]">
      <div className="absolute right-4 top-4">
        <ThemeSwitcher />
      </div>

      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.22, ease: 'easeOut' }}
        className="w-full max-w-md"
      >
        <Card className="p-6 sm:p-8 space-y-6 shadow-[var(--shadow-md)]">
          <div className="text-center">
            <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-[var(--radius-lg)] bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] shadow-[var(--shadow-sm)]">
              <Sparkles className="h-5 w-5" />
            </div>
            <h1 className="mt-4 text-xl sm:text-2xl font-bold tracking-tight text-[hsl(var(--foreground))]">
              Create an account
            </h1>
            <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
              Get started with InsightFlow document intelligence
            </p>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-[var(--radius)] border border-red-500/20 bg-red-500/10 p-3 text-sm text-red-700 dark:text-red-300"
            >
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <Input
              label="Full Name"
              type="text"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              required
              autoComplete="name"
              placeholder="Jane Doe"
            />

            <Input
              label="Email address"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="email"
              placeholder="jane@example.com"
            />

            <Input
              label="Password"
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoComplete="new-password"
              placeholder="••••••••"
              hint="Must be 8+ characters with uppercase, lowercase, number, and special character"
              suffix={
                <button
                  type="button"
                  onClick={() => setShowPassword((s) => !s)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] focus-ring rounded-sm p-0.5 cursor-pointer"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              }
            />

            <Button type="submit" variant="primary" size="lg" isLoading={isLoading} className="w-full">
              {isLoading ? 'Creating account...' : 'Create account'}
            </Button>
          </form>

          <p className="text-center text-sm text-[hsl(var(--muted-foreground))]">
            Already have an account?{' '}
            <Link
              to="/login"
              className="font-medium text-[hsl(var(--primary))] hover:underline focus-ring rounded-xs"
            >
              Sign in
            </Link>
          </p>
        </Card>
      </motion.div>
    </div>
  );
}
