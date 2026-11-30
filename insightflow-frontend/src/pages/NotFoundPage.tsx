import { Link } from 'react-router-dom';
import { Sparkles, ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui';

export default function NotFoundPage() {
  return (
    <div className="flex min-h-screen w-full flex-col items-center justify-center bg-[hsl(var(--background))] p-4 text-center text-[hsl(var(--foreground))]">
      <div className="flex h-12 w-12 items-center justify-center rounded-[var(--radius-xl)] bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] shadow-[var(--shadow-sm)]">
        <Sparkles className="h-6 w-6" />
      </div>
      <h1 className="mt-6 text-4xl font-bold tracking-tight sm:text-5xl">404</h1>
      <h2 className="mt-2 text-lg font-semibold text-[hsl(var(--foreground))]">Page not found</h2>
      <p className="mt-1.5 max-w-sm text-sm text-[hsl(var(--muted-foreground))]">
        The page you are looking for doesn&apos;t exist or has been moved.
      </p>
      <Link to="/dashboard" className="mt-6">
        <Button variant="primary">
          <ArrowLeft className="h-4 w-4" />
          Back to Dashboard
        </Button>
      </Link>
    </div>
  );
}
