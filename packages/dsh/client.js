/**
 * Client half of the oh-my-team DSH bundle.
 *
 * Two registrations make one sidebar destination, matching how the shipped
 * plugins do it:
 * - `sidebar.panellist` adds the icon row in the left column (Team).
 * - `main` renders the page, keyed by the same id so selecting the row opens it.
 *
 * Every value is derived on each render from the Host's `agentTeam` projection
 * through the standard `useSessions` hook: the Client folds no session events and
 * keeps no local snapshot, so a client HMR reload rebuilds the view.
 */

window.__ModuleLoader__.load({
  id: '@oh-my-team/dsh',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** The sidebar entry id; `main` is keyed by it. */
    const PANEL_ID = 'oh-my-team'

    /** DSH task status → the label this page shows. */
    const STATUS_LABEL = {
      pending: 'pending',
      in_progress: 'running',
      completed: 'done',
      deleted: 'deleted',
    }

    /** Status → theme token. Only theme tokens, never literal colors. */
    const STATUS_TOKEN = {
      pending: 'var(--dsw-alias-label-tertiary)',
      in_progress: 'var(--dsw-alias-brand-primary)',
      completed: 'var(--dsw-alias-state-success-primary)',
      deleted: 'var(--dsw-alias-label-tertiary)',
    }

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: 12, padding: '16px 20px' },
      header: { display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' },
      title: { fontSize: 16, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      meta: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      panel: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 16,
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        fontSize: 13,
        color: 'var(--dsw-alias-label-secondary)',
      },
      hint: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12,
        color: 'var(--dsw-alias-label-tertiary)',
      },
      list: { display: 'flex', flexDirection: 'column', gap: 8, margin: 0, padding: 0, listStyle: 'none' },
      row: {
        display: 'flex',
        alignItems: 'flex-start',
        gap: 10,
        padding: '10px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      dot: { width: 8, height: 8, borderRadius: 4, marginTop: 6, flex: '0 0 auto' },
      body: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
      subject: { fontSize: 13, color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-word' },
      detail: { fontSize: 12, color: 'var(--dsw-alias-label-caption)' },
    }

    /**
     * The sidebar row glyph. It renders in the 16px cell the sidebar allocates.
     * @param props - the owner passes `size` when the rail is collapsed.
     * @returns an inline SVG.
     */
    function TeamIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h(
        'svg',
        {
          xmlns: 'http://www.w3.org/2000/svg',
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': true,
          style: { display: 'block' },
        },
        // Three stacked rows: a team board.
        h('rect', { x: 1.5, y: 2.5, width: 13, height: 3, rx: 1, fill: 'currentColor', opacity: 0.9 }),
        h('rect', { x: 1.5, y: 6.5, width: 9, height: 3, rx: 1, fill: 'currentColor', opacity: 0.65 }),
        h('rect', { x: 1.5, y: 10.5, width: 13, height: 3, rx: 1, fill: 'currentColor', opacity: 0.4 }),
      )
    }

    /**
     * Render one task row.
     * @param props - the native task view.
     * @returns the row element.
     */
    function TaskRow({ task }) {
      const label = STATUS_LABEL[task.status] ?? task.status
      const owner = task.ownerName ?? task.ownerId ?? 'unowned'
      const blocked = task.status === 'pending' && !task.ready
      return h(
        'li',
        { style: styles.row, 'data-team-task': task.id, 'data-status': task.status },
        h('span', {
          style: {
            ...styles.dot,
            background: blocked ? 'var(--dsw-alias-state-warn-primary)' : STATUS_TOKEN[task.status],
          },
          // Status must not be carried by color alone.
          role: 'img',
          'aria-label': blocked ? `blocked: ${label}` : label,
        }),
        h(
          'span',
          { style: styles.body },
          h('span', { style: styles.subject }, task.subject),
          h(
            'span',
            { style: styles.detail },
            `${label} · ${owner}${blocked ? ' · blocked' : task.ready ? '' : ' · not ready'}`,
          ),
        ),
      )
    }

    /**
     * The team page shown in the central panel.
     *
     * `useSessions` is a snapshot selector from the standard slot props. The
     * listed root session's `agentTeam` projection is the Host's own computed
     * board, so this component performs no folding of its own.
     * @param props - slot owner props plus standard hooks.
     * @returns the page element.
     */
    function TeamPage(props) {
      const useSessions = props?.useSessions
      const list = typeof useSessions === 'function' ? useSessions((state) => state) : undefined
      const ids = Array.isArray(list?.ids) ? list.ids : []
      const rootId = ids.length > 0 ? ids[0] : undefined
      const team =
        rootId === undefined
          ? undefined
          : list?.projectionsBySession?.[rootId]?.values?.agentTeam
      const tasks = Array.isArray(team?.tasks) ? team.tasks : []

      const done = tasks.filter((task) => task.status === 'completed').length
      const running = tasks.filter((task) => task.status === 'in_progress').length

      const header = h(
        'div',
        { style: styles.header },
        h('span', { style: styles.title }, 'Team'),
        tasks.length > 0
          ? h(
              'span',
              { style: styles.meta },
              `${done}/${tasks.length} done${running > 0 ? ` · ${running} running` : ''}`,
            )
          : null,
      )

      if (tasks.length === 0) {
        return h(
          'div',
          { style: styles.root, 'data-team-panel': 'empty' },
          header,
          h(
            'div',
            { style: styles.panel },
            h('span', {}, 'No team plan yet.'),
            h('span', { style: styles.hint }, 'Ask the agent to call team_plan.'),
          ),
        )
      }

      return h(
        'div',
        { style: styles.root, 'data-team-panel': 'board' },
        header,
        h(
          'ul',
          { style: styles.list },
          tasks.map((task) => h(TaskRow, { key: task.id, task })),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // The icon row in the sidebar; selecting it opens the `main` page below.
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 40, label: () => 'Team' },
            TeamIcon,
          ),
        )
        // The page itself, dispatched by the sidebar entry id.
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, TeamPage),
        )
      },
    }
  },
})
