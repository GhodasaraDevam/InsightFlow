import { Sparkles } from 'lucide-react';

export default function LoadingScreen() {
  return (
    <div
      className="flex h-screen w-full items-center justify-center bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
      role="status"
      aria-live="polite"
    >
      <div className="flex flex-col items-center gap-3.5">
        <div className="flex h-11 w-11 items-center justify-center rounded-[var(--radius-lg)] bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] shadow-[var(--shadow-sm)] animate-pulse-subtle">
          <Sparkles className="h-5 w-5" />
        </div>
        <p className="text-sm font-medium text-[hsl(var(--muted-foreground))]">
          Loading InsightFlow...
        </p>
      </div>
    </div>
  );
}
