import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useThemeStore } from '@/stores/theme-store';
import { ThemeSwitcher } from '@/components/ui/ThemeSwitcher';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Tooltip, TruncatedText } from '@/components/ui/Tooltip';
import { CitationPanel } from '@/components/chat/CitationPanel';
import { ChatSidebar } from '@/components/chat/ChatSidebar';
import SearchPage from '@/pages/SearchPage';
import DocumentsPage from '@/pages/DocumentsPage';
import DashboardPage from '@/pages/DashboardPage';
import { documentApi, conversationApi } from '@/services/api';

describe('Theme Store & ThemeSwitcher', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove('dark');
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  it('persists theme mode and toggles dark class on documentElement', () => {
    useThemeStore.getState().setMode('dark');
    expect(useThemeStore.getState().mode).toBe('dark');
    expect(useThemeStore.getState().resolved).toBe('dark');
    expect(localStorage.getItem('insightflow-theme')).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    useThemeStore.getState().setMode('light');
    expect(useThemeStore.getState().mode).toBe('light');
    expect(useThemeStore.getState().resolved).toBe('light');
    expect(localStorage.getItem('insightflow-theme')).toBe('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('renders single ThemeSwitcher toggle button and switches between light and dark', () => {
    useThemeStore.getState().setMode('light');
    render(<ThemeSwitcher />);

    const toDarkBtn = screen.getByRole('button', { name: 'Switch to dark mode' });
    fireEvent.click(toDarkBtn);

    expect(useThemeStore.getState().mode).toBe('dark');
    expect(localStorage.getItem('insightflow-theme')).toBe('dark');

    const toLightBtn = screen.getByRole('button', { name: 'Switch to light mode' });
    fireEvent.click(toLightBtn);

    expect(useThemeStore.getState().mode).toBe('light');
    expect(localStorage.getItem('insightflow-theme')).toBe('light');
    expect(screen.queryByText(/System/i)).toBeNull();
  });
});

describe('Tooltip', () => {
  it('shows full text on hover and hides on mouseleave', async () => {
    render(
      <Tooltip content="AIML4002_Practical_1_2_LLM_Full_Filename.pdf">
        <span>AIML4002_Practical...</span>
      </Tooltip>
    );

    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseEnter(screen.getByText('AIML4002_Practical...'));
    expect(screen.getByRole('tooltip').textContent).toBe(
      'AIML4002_Practical_1_2_LLM_Full_Filename.pdf'
    );

    fireEvent.mouseLeave(screen.getByText('AIML4002_Practical...'));
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).toBeNull();
    });
  });

  it('stays open when moving pointer onto tooltip and closes when leaving tooltip', async () => {
    render(
      <Tooltip content="Full tooltip text for hover bridge test">
        <span>Truncated...</span>
      </Tooltip>
    );

    const trigger = screen.getByText('Truncated...');
    fireEvent.mouseEnter(trigger);
    const tooltip = await screen.findByRole('tooltip');

    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(tooltip);

    // Wait past the hover-bridge delay; tooltip should remain open
    await new Promise((r) => setTimeout(r, 120));
    expect(screen.getByRole('tooltip')).toBeTruthy();

    fireEvent.mouseLeave(tooltip);
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).toBeNull();
    });
  });
});

describe('SearchPage', () => {
  it('renders clear knowledge search heading, description, and placeholder', () => {
    render(
      <MemoryRouter>
        <SearchPage />
      </MemoryRouter>
    );

    expect(screen.getByText('Search Your Knowledge')).toBeDefined();
    expect(
      screen.getByText(
        'Find relevant information across your uploaded documents using intelligent semantic and hybrid search.'
      )
    ).toBeDefined();
    expect(
      screen.getByPlaceholderText(
        'Search for concepts, questions, keywords, or information in your documents...'
      )
    ).toBeDefined();
  });
});

describe('StatusBadge', () => {
  it('renders friendly labels for document processing statuses', () => {
    const { rerender } = render(<StatusBadge status="completed" />);
    expect(screen.getByText('Ready')).toBeDefined();

    rerender(<StatusBadge status="processing" />);
    expect(screen.getByText('Processing')).toBeDefined();

    rerender(<StatusBadge status="queued" />);
    expect(screen.getByText('Queued')).toBeDefined();

    rerender(<StatusBadge status="failed" />);
    expect(screen.getByText('Failed')).toBeDefined();
  });
});

describe('CitationPanel', () => {
  it('expands and displays citation metadata and snippet on toggle', () => {
    const citations = [
      {
        sourceId: 'S1',
        documentId: 'doc-123',
        documentName: 'Q3-Report.pdf',
        chunkId: 'chk-1',
        snippet: 'Revenue grew by 24% year-over-year.',
        pageStart: 4,
      },
    ];

    render(
      <MemoryRouter>
        <CitationPanel citations={citations} />
      </MemoryRouter>
    );

    const toggleBtn = screen.getByRole('button', { name: /1 Source Citation/i });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Q3-Report.pdf')).toBeDefined();
    expect(screen.getByText('Page 4')).toBeDefined();
    expect(screen.getByText(/"Revenue grew by 24% year-over-year\."/)).toBeDefined();
  });
});

describe('ConfirmDialog', () => {
  it('invokes onConfirm and onClose when clicked', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();

    render(
      <ConfirmDialog
        open={true}
        onClose={onClose}
        onConfirm={onConfirm}
        title="Delete item?"
        message="This cannot be undone."
        confirmLabel="Delete"
        variant="destructive"
      />
    );

    expect(screen.getByText('Delete item?')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>
  );
}

describe('DocumentsPage sort direction button', () => {
  it('keeps stable width classes and toggles between Desc and Asc', async () => {
    const listSpy = vi.spyOn(documentApi, 'list').mockResolvedValue({
      data: { data: { documents: [], pagination: { totalDocuments: 0, totalPages: 1, page: 1, limit: 10 } } },
    } as never);

    renderWithQuery(<DocumentsPage />);

    const sortBtn = await screen.findByRole('button', {
      name: /Sort direction: Descending/i,
    });
    expect(sortBtn.textContent).toContain('Desc');
    expect(sortBtn.className).toContain('min-w-[5rem]');
    expect(sortBtn.className).toContain('justify-center');
    expect(sortBtn.className).toContain('shrink-0');

    fireEvent.click(sortBtn);

    const ascBtn = screen.getByRole('button', {
      name: /Sort direction: Ascending/i,
    });
    expect(ascBtn.textContent).toContain('Asc');
    expect(ascBtn.className).toContain('min-w-[5rem]');
    expect(ascBtn.className).toContain('justify-center');
    expect(ascBtn.className).toContain('shrink-0');

    listSpy.mockRestore();
  });
});

describe('TruncatedText tooltips in Dashboard Recent Chats and ChatSidebar', () => {
  it('shows full title tooltip on hover and link focus when truncated in Dashboard Recent Chats', async () => {
    const longTitle = 'Very Long Conversation Title That Should Be Truncated In Recent Chats List';
    const shortTitle = 'Short Chat';

    const docSpy = vi.spyOn(documentApi, 'list').mockResolvedValue({
      data: { data: { documents: [], pagination: { totalDocuments: 0 } } },
    } as never);
    const convSpy = vi.spyOn(conversationApi, 'list').mockResolvedValue({
      data: {
        data: {
          conversations: [
            {
              id: 'conv-1',
              title: longTitle,
              updatedAt: new Date().toISOString(),
              lastMessageAt: new Date().toISOString(),
            },
            {
              id: 'conv-2',
              title: shortTitle,
              updatedAt: new Date().toISOString(),
              lastMessageAt: new Date().toISOString(),
            },
          ],
        },
      },
    } as never);

    renderWithQuery(<DashboardPage />);

    const longEl = await screen.findByText(longTitle);
    const shortEl = screen.getByText(shortTitle);

    // Simulate truncation only for longEl
    Object.defineProperty(longEl, 'scrollWidth', { configurable: true, value: 320 });
    Object.defineProperty(longEl, 'clientWidth', { configurable: true, value: 140 });
    Object.defineProperty(shortEl, 'scrollWidth', { configurable: true, value: 80 });
    Object.defineProperty(shortEl, 'clientWidth', { configurable: true, value: 140 });

    // Non-truncated title does not show tooltip
    fireEvent.mouseEnter(shortEl);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseLeave(shortEl);

    // Truncated title shows tooltip on hover
    fireEvent.mouseEnter(longEl);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').textContent).toBe(longTitle);
    });
    fireEvent.mouseLeave(longEl);
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    // Keyboard focus on the parent Link also opens the tooltip
    const link = longEl.closest('a')!;
    fireEvent.focus(link);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').textContent).toBe(longTitle);
    });
    fireEvent.blur(link);
    expect(screen.queryByRole('tooltip')).toBeNull();

    docSpy.mockRestore();
    convSpy.mockRestore();
  });

  it('shows full title tooltip on hover and focus in ChatSidebar without blocking selection', async () => {
    const longTitle = 'Extremely Detailed Research Conversation About Distributed Consensus Protocols';
    const onSelectConversation = vi.fn();

    render(
      <ChatSidebar
        conversations={[
          {
            id: 'c-1',
            title: longTitle,
            status: 'active',
            messageCount: 2,
            documentIds: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            lastMessageAt: new Date().toISOString(),
          },
        ]}
        activeConversationId={undefined}
        isLoading={false}
        isCreating={false}
        mobileOpen={false}
        onCloseMobile={vi.fn()}
        onNewChat={vi.fn()}
        onSelectConversation={onSelectConversation}
        onRequestDelete={vi.fn()}
      />
    );

    const titleEl = screen.getByText(longTitle);
    Object.defineProperty(titleEl, 'scrollWidth', { configurable: true, value: 300 });
    Object.defineProperty(titleEl, 'clientWidth', { configurable: true, value: 150 });

    fireEvent.mouseEnter(titleEl);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').textContent).toBe(longTitle);
    });

    // Clicking conversation still triggers navigation/selection
    const row = titleEl.closest('[role="button"]')!;
    fireEvent.click(row);
    expect(onSelectConversation).toHaveBeenCalledWith('c-1');

    fireEvent.mouseLeave(titleEl);
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    // Keyboard focus on the conversation item shows tooltip
    fireEvent.focus(row);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').textContent).toBe(longTitle);
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('renders TruncatedText tooltip even when initially unmeasured', async () => {
    render(<TruncatedText text="Delayed Measurement Title" />);
    const el = screen.getByText('Delayed Measurement Title');
    Object.defineProperty(el, 'scrollWidth', { configurable: true, value: 250 });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 100 });

    fireEvent.mouseEnter(el);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').textContent).toBe('Delayed Measurement Title');
    });
  });
});
