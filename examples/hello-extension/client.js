// Client side of the example extension. Plain ESM, no build step: it uses the
// host's React from window.__CLITRIGGER_EXT__ (a bundled extension aliases
// `react` to that global instead). Using a hook here proves the React instance
// is shared — a second copy would throw "Invalid hook call".
const { React } = window.__CLITRIGGER_EXT__;
const h = React.createElement;

function HelloPanel(props) {
  const [info, setInfo] = React.useState(null);
  const [error, setError] = React.useState(null);
  const [changes, setChanges] = React.useState(0);

  React.useEffect(() => {
    props.fetchJson(`sessions/${props.sessionId}`).then(setInfo, (e) => setError(e.message));
  }, [props.sessionId]);

  // Live file-change events from the host's WebSocket.
  React.useEffect(() => {
    props.sendWs({ type: 'git:watch', projectId: props.projectId });
    const off = props.onWsEvent((ev) => {
      if (ev.type === 'git:changed' && ev.projectId === props.projectId) setChanges((n) => n + 1);
    });
    return () => { off(); props.sendWs({ type: 'git:unwatch', projectId: props.projectId }); };
  }, [props.projectId]);

  const row = (label, value) => h('div', { style: { display: 'flex', gap: 8 } },
    h('span', { style: { opacity: 0.6, minWidth: 90 } }, label), h('span', { style: { wordBreak: 'break-all' } }, value));

  return h('div', { style: { padding: 12, fontSize: 12, fontFamily: 'system-ui, sans-serif', display: 'flex', flexDirection: 'column', gap: 6 } },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', fontWeight: 600 } },
      `${info ? info.greeting : props.settings.greeting} 👋`,
      h('button', { onClick: props.onClose }, '×')),
    row('session', props.sessionId),
    row('lang / theme', `${props.lang} / ${props.theme}`),
    row('workDir', info ? info.workDir : error ?? '…'),
    row('started', info ? info.startedAt ?? '(not since server start)' : '…'),
    row('file changes', String(changes)));
}

export function activate() {
  return { sessionPanel: HelloPanel };
}
