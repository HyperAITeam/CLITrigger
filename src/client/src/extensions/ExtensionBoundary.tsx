import { Component, type ReactNode } from 'react';

interface Props {
  extensionId: string;
  /** Rendered instead of the extension's UI after it throws. */
  fallback: (error: Error) => ReactNode;
  children: ReactNode;
}

/** Keeps a crashing extension component from taking down the host view. */
export default class ExtensionBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`[ext:${this.props.extensionId}] render failed:`, error);
  }

  render() {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}
