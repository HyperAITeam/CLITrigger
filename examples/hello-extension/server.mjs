// Server side of the example extension. Runs inside the CLITrigger server.
const started = new Map(); // sessionId -> ISO time of the last start

export function activate(ctx) {
  ctx.sessions.onStart((s) => {
    started.set(s.id, new Date().toISOString());
    if (ctx.settings.get('verbose')) ctx.log('info', `session ${s.id} starting in ${s.workDir}`);
  });
  ctx.sessions.onDeleted((id) => { started.delete(id); });

  // GET /api/ext/hello/sessions/:id
  ctx.router.get('/sessions/:id', (req, res) => {
    const session = ctx.sessions.get(req.params.id);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json({
      greeting: ctx.settings.get('greeting', session.projectId),
      workDir: session.workDir,
      startedAt: started.get(session.id) ?? null,
    });
  });

  ctx.mcp.registerTool(
    'greet',
    { description: 'Returns the configured greeting for a project.', args: { project_id: { type: 'string' } } },
    ({ project_id }) => `${ctx.settings.get('greeting', project_id)}!`,
  );
}
