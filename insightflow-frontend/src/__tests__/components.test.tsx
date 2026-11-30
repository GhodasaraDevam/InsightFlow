import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import ProtectedRoute from '@/components/shared/ProtectedRoute';
import { useAuthStore } from '@/stores/auth-store';

describe('ProtectedRoute Component', () => {
  it('shows loading screen while initializing', () => {
    useAuthStore.setState({ isAuthenticated: false, isInitialized: false });

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <Routes>
          <Route path="/login" element={<div>Login Page Mock</div>} />
          <Route element={<ProtectedRoute />}>
            <Route path="/dashboard" element={<div>Protected Dashboard</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );

    expect(screen.queryByText('Login Page Mock')).toBeNull();
    expect(screen.queryByText('Protected Dashboard')).toBeNull();
  });

  it('redirects unauthenticated users to /login when initialized', () => {
    useAuthStore.setState({ isAuthenticated: false, isInitialized: true });

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <Routes>
          <Route path="/login" element={<div>Login Page Mock</div>} />
          <Route element={<ProtectedRoute />}>
            <Route path="/dashboard" element={<div>Protected Dashboard</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );

    expect(screen.getByText('Login Page Mock')).toBeDefined();
    expect(screen.queryByText('Protected Dashboard')).toBeNull();
  });

  it('renders child routes when authenticated and initialized', () => {
    useAuthStore.setState({ isAuthenticated: true, isInitialized: true });

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <Routes>
          <Route path="/login" element={<div>Login Page Mock</div>} />
          <Route element={<ProtectedRoute />}>
            <Route path="/dashboard" element={<div>Protected Dashboard</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );

    expect(screen.getByText('Protected Dashboard')).toBeDefined();
    expect(screen.queryByText('Login Page Mock')).toBeNull();
  });
});
