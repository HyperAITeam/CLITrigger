import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as jsxRuntime from 'react/jsx-runtime';
import type { ComponentType } from 'react';
import type { WsEvent } from '../hooks/useWebSocket';
import type { SettingValue } from './api';

// Extension client bundles must share this app's React — a second copy breaks
// hooks. Extensions build with react / react-dom / react/jsx-runtime aliased to
// tiny shims that read from this global (see SnapDiff's clitrigger package).

export const EXTENSION_CLIENT_API_VERSION = 1;

export interface SessionPanelProps {
  sessionId: string;
  projectId: string;
  onClose: () => void;
  /** Effective settings for this project (project → app → default). */
  settings: Record<string, SettingValue>;
  /** UI language and theme of the host app. */
  lang: 'en' | 'ko';
  theme: string;
  /** fetch() against this extension's own routes: path is relative to /api/ext/<id>/. */
  fetchJson: <T = unknown>(path: string, init?: RequestInit) => Promise<T>;
  /** The host's WebSocket (e.g. send { type: 'git:watch', projectId } and listen for 'git:changed'). */
  sendWs: (message: object) => void;
  onWsEvent: (cb: (event: WsEvent) => void) => () => void;
}

export interface ClientExtension {
  sessionPanel?: ComponentType<SessionPanelProps>;
}

export interface ClientExtensionModule {
  activate(host: { apiVersion: number }): ClientExtension | Promise<ClientExtension>;
}

declare global {
  interface Window {
    __CLITRIGGER_EXT__?: {
      apiVersion: number;
      React: typeof React;
      ReactDOM: typeof ReactDOM;
      ReactDOMClient: typeof ReactDOMClient;
      jsxRuntime: typeof jsxRuntime;
    };
  }
}

export function exposeExtensionHost(): void {
  window.__CLITRIGGER_EXT__ = { apiVersion: EXTENSION_CLIENT_API_VERSION, React, ReactDOM, ReactDOMClient, jsxRuntime };
}
