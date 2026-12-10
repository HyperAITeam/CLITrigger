import { useEffect, useState, type ReactNode } from 'react';
import Sidebar from './Sidebar';
import type { WsEvent } from '../hooks/useWebSocket';
import { Menu } from 'lucide-react';
import IconButton from './IconButton';
import { useI18n } from '../i18n';

interface LayoutProps {
  children: ReactNode;
  onLogout: () => void;
  authRequired: boolean;
  connected: boolean;
  onEvent: (cb: (event: WsEvent) => void) => () => void;
}

export default function Layout({ children, onLogout, authRequired, connected, onEvent }: LayoutProps) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const { t } = useI18n();
  // Desktop-only collapse to a 56px icon rail. Hydrated synchronously so the
  // first paint matches the persisted width (no expand→collapse flash).
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('sidebarCollapsed') === '1');

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem('sidebarCollapsed', next ? '1' : '0');
      return next;
    });
  };

  // Page shortcuts. Inner handlers (terminal stacks, the Files tab) run first
  // and preventDefault the keys they claim, so a prevented event is skipped.
  // Targets are found by data attribute, so the owning views need no wiring:
  // Ctrl+1~9 → Nth project tab, Alt+1~9 → Nth automation sub-tab,
  // N → the current view's "new" button, Ctrl+Enter in a form's textarea → submit,
  // Ctrl+S / Esc inside a form → its data-shortcut="save" / "cancel" button.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.shiftKey) return;
      const target = e.target as HTMLElement;
      const mod = e.ctrlKey || e.metaKey;
      const digit = /^Digit[1-9]$/.test(e.code) ? Number(e.code.slice(5)) - 1 : -1;
      let button: HTMLElement | undefined;
      if (digit >= 0 && mod && !e.altKey) {
        button = document.querySelectorAll<HTMLElement>('[data-project-tabs] [role="tab"]')[digit];
      } else if (digit >= 0 && e.altKey && !mod) {
        button = document.querySelectorAll<HTMLElement>('[data-automation-tabs] [role="tab"]')[digit];
      } else if (mod && !e.altKey && e.key === 'Enter' && target instanceof HTMLTextAreaElement && target.form) {
        e.preventDefault();
        target.form.requestSubmit();
        return;
      } else if (!e.altKey && ((mod && e.code === 'KeyS') || (!mod && e.key === 'Escape'))) {
        const form = target.closest('form, [data-shortcut-form]');
        button = form?.querySelector<HTMLElement>(`[data-shortcut="${e.key === 'Escape' ? 'cancel' : 'save'}"]`) ?? undefined;
      } else if (!mod && !e.altKey && e.code === 'KeyN'
        && !target.matches('input, textarea, select') && !target.isContentEditable
        && !document.querySelector('.z-modal')) {
        button = Array.from(document.querySelectorAll<HTMLElement>('[data-shortcut="new"]'))
          .find((element) => element.offsetParent !== null);
      }
      if (!button) return;
      e.preventDefault();
      button.click();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="flex h-screen bg-theme-bg">
      {/* Sidebar - desktop: always visible, mobile: overlay */}
      <aside
        data-app-sidebar
        className={`
          fixed inset-y-0 left-0 z-40 flex-shrink-0
          transition-[transform,width] duration-200 ease-in-out
          md:translate-x-0 md:static md:z-auto
          ${collapsed ? 'w-60 md:w-14' : 'w-60'}
          ${sidebarOpen ? 'translate-x-0' : '-translate-x-full'}
        `}
      >
        <Sidebar
          onLogout={onLogout}
          authRequired={authRequired}
          connected={connected}
          onEvent={onEvent}
          onClose={() => setSidebarOpen(false)}
          collapsed={collapsed}
          onToggleCollapsed={toggleCollapsed}
        />
      </aside>

      {/* Mobile backdrop */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-overlay bg-black/50 backdrop-blur-sm md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Main content */}
      <div className="flex-1 flex flex-col overflow-hidden min-w-0">
        {/* Mobile hamburger */}
        <div className="md:hidden flex items-center px-4 py-3 border-b border-theme-border bg-theme-bg-secondary z-20">
          <IconButton
            onClick={() => setSidebarOpen(true)}
            label={t('sidebar.expand')}
            size="md"
          >
            <Menu size={20} />
          </IconButton>
          <span className="ml-3 text-sm font-semibold text-theme-text">CLITrigger</span>
        </div>

        {/* Scrollable content area. The --dock-inset-* variables are written
            by SessionWindowsHost while a floating terminal is docked to a
            content-area edge; margins (not padding) so the scrollbar stays
            visible next to the docked window. */}
        <main
          className="flex-1 overflow-y-auto relative"
          style={{
            marginLeft: 'var(--dock-inset-left, 0px)',
            marginRight: 'var(--dock-inset-right, 0px)',
            marginTop: 'var(--dock-inset-top, 0px)',
            marginBottom: 'var(--dock-inset-bottom, 0px)',
          }}
        >
          <div className="relative" style={{ zIndex: 1 }}>
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
