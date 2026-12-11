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
    let clientContext

    const fallbackText = {
      en: { team: 'Team', roleSessions: 'Role sessions', done: 'done', running: 'running', blocked: 'blocked', pending: 'pending', deleted: 'deleted', finished: 'finished', failed: 'needs attention', unknown: 'status unavailable', started: 'started', unowned: 'unowned', details: 'Details', blockedBy: 'Blocked by', files: 'Files', session: 'Session', openSession: 'Open session', noPlan: 'No team plan yet.', askPlan: 'Ask the agent to call team_plan.', unavailable: 'Team data is unavailable.', noSessions: 'No session is available.', noTeamSession: 'No Team session was found.', selectTeamHint: 'Choose which Team session to view.', selectTeam: 'Select a Team session', notReady: 'not ready', waitingOnDependency: 'Waiting on dependencies', navigationUnavailable: 'Session navigation is unavailable.', teamSession: 'Team session' },
      zh: { team: '团队', roleSessions: '角色会话', done: '已完成', running: '进行中', blocked: '阻塞', pending: '待处理', deleted: '已删除', finished: '已结束', ended: '已停止', failed: '需要关注', unknown: '状态不可用', started: '已启动', unowned: '未分配', details: '详情', blockedBy: '依赖任务', files: '文件范围', session: '会话', openSession: '打开会话', noPlan: '还没有团队计划。', askPlan: '请 Agent 调用 team_plan。', unavailable: '团队数据暂不可用。', noSessions: '当前没有可用会话。', noTeamSession: '没有找到团队会话。', selectTeamHint: '请选择要查看的团队会话。', selectTeam: '选择团队会话', notReady: '尚未就绪', waitingOnDependency: '正在等待依赖任务', navigationUnavailable: '当前 Host 未提供会话跳转功能。', teamSession: '团队会话' },
    }

    function t(key) {
      const locale = clientContext?.locale
      try {
        const value = locale?.t?.(`ui.${key}`)
        if (typeof value === 'string' && value !== `ui.${key}`) return value
      } catch {}
      const language = String(locale?.language ?? locale?.locale ?? (typeof navigator !== 'undefined' ? navigator.language : 'en'))
      return (language.toLowerCase().startsWith('zh') ? fallbackText.zh : fallbackText.en)[key] ?? key
    }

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
      expand: { marginTop: 6, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' },
      description: { margin: '6px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: 'var(--dsw-alias-label-secondary)' },
      metadata: { margin: '4px 0 0', color: 'var(--dsw-alias-label-caption)' },
      agentPanel: { marginTop: 8 },
      sessionButton: { alignSelf: 'flex-start', marginTop: 6, border: 0, padding: 0, background: 'transparent', color: 'var(--dsw-alias-brand-primary)', cursor: 'pointer', font: 'inherit' },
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
    function TaskRow({ task, onOpenSession }) {
      const label = t(STATUS_LABEL[task.status] ?? 'unknown')
      const owner = task.ownerName ?? task.ownerId ?? t('unowned')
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
          'aria-label': blocked ? `${t('blocked')}: ${label}` : label,
        }),
        h(
          'span',
          { style: styles.body },
          h('span', { style: styles.subject }, task.subject),
          h(
            'span',
            { style: styles.detail },
            `${label} · ${owner}${blocked ? ` · ${t('blocked')}` : task.ready ? '' : ` · ${t('notReady')}`}`,
          ),
          blocked
            ? h('span', { style: styles.detail }, Array.isArray(task.blockedBy) && task.blockedBy.length > 0
              ? `${t('blockedBy')}: ${task.blockedBy.join(', ')}`
              : t('waitingOnDependency'))
            : null,
          h(
            'details',
            { style: styles.expand },
            h('summary', {}, t('details')),
            task.description ? h('p', { style: styles.description }, task.description) : null,
            Array.isArray(task.blockedBy) && task.blockedBy.length > 0
              ? h('p', { style: styles.metadata }, `${t('blockedBy')}: ${task.blockedBy.join(', ')}`)
              : null,
            Array.isArray(task.writeScopes) && task.writeScopes.length > 0
              ? h('p', { style: styles.metadata }, `${t('files')}: ${task.writeScopes.join(', ')}`)
              : null,
          ),
          task.ownerId
            ? onOpenSession
              ? h('button', { type: 'button', style: styles.sessionButton, onClick: () => onOpenSession(task.ownerId) }, t('openSession'))
              : h('span', { style: styles.metadata }, t('navigationUnavailable'))
            : null,
        ),
      )
    }

    function AgentList({ children, projections, onOpenSession }) {
      if (children.length === 0) return null
      return h(
        'section',
        { style: styles.agentPanel, 'data-team-agents': true },
        h('div', { style: styles.title }, `${t('roleSessions')} · ${children.length}`),
        h(
          'ul',
          { style: styles.list },
          children.map((child) => {
            const timing = projections?.[child.id]?.values?.subagentTiming
            const statusKey = timing?.active ? 'running' : timing?.lastTurnCompleted === true ? 'finished' : timing?.lastTurnCompleted === false ? 'ended' : 'unknown'
            const status = t(statusKey)
            const name = child.name ?? child.label ?? child.id
            const statusColor = statusKey === 'running'
              ? STATUS_TOKEN.in_progress
              : statusKey === 'finished'
                ? STATUS_TOKEN.completed
                : statusKey === 'failed'
                  ? 'var(--dsw-alias-state-warn-primary)'
                  : 'var(--dsw-alias-label-tertiary)'
            return h(
              'li',
              { key: child.id, style: styles.row, 'data-team-agent': child.id, 'data-status': status },
              h('span', { style: { ...styles.dot, background: statusColor }, role: 'img', 'aria-label': `${name} · ${status}` }),
              h('span', { style: styles.body },
                h('span', { style: styles.subject }, name),
                h('span', { style: styles.detail }, `${status} · ${child.mode ?? 'agent'}${child.label && child.name ? ` · ${child.label}` : ''}`),
                h('span', { style: styles.metadata }, `${t('session')}: ${child.id}`),
                onOpenSession
                  ? h('button', { type: 'button', style: styles.sessionButton, onClick: () => onOpenSession(child.id) }, t('openSession'))
                  : h('span', { style: styles.metadata }, t('navigationUnavailable')),
              ),
            )
          }),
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
      const [selectedRootId, setSelectedRootId] = React.useState('')
      const ids = Array.isArray(list?.ids) ? list.ids : []
      const projections = list?.projectionsBySession ?? {}
      const taskRootIds = ids.filter((id) => Array.isArray(projections[id]?.values?.agentTeam?.tasks))
      const catalogRootIds = taskRootIds.length > 0
        ? taskRootIds
        : ids.filter((id) => Array.isArray(projections[id]?.values?.subagentCatalog))
      const requestedId = props?.activeSessionId ?? props?.selectedSessionId ?? props?.sessionId
      const rootId = requestedId && catalogRootIds.includes(requestedId)
        ? requestedId
        : catalogRootIds.length === 1
          ? catalogRootIds[0]
          : catalogRootIds.includes(selectedRootId)
            ? selectedRootId
            : undefined
      const rootProjection = rootId === undefined ? undefined : projections[rootId]?.values
      const team = rootProjection?.agentTeam
      const tasks = Array.isArray(team?.tasks) ? team.tasks : []
      const children = Array.isArray(rootProjection?.subagentCatalog) ? rootProjection.subagentCatalog : []
      const onOpenSession = typeof props?.onOpenSession === 'function' ? props.onOpenSession : undefined

      if (typeof useSessions !== 'function' || !Array.isArray(list?.ids) || (rootId !== undefined && !rootProjection)) {
        return h('div', { style: styles.root, 'data-team-panel': 'unavailable' },
          h('span', { style: styles.title }, t('team')),
          h('div', { style: styles.panel }, t('unavailable')),
        )
      }
      if (ids.length === 0) {
        return h('div', { style: styles.root, 'data-team-panel': 'empty-sessions' },
          h('span', { style: styles.title }, t('team')),
          h('div', { style: styles.panel }, t('noSessions')),
        )
      }
      if (catalogRootIds.length === 0) {
        return h('div', { style: styles.root, 'data-team-panel': 'no-team-session' },
          h('span', { style: styles.title }, t('team')),
          h('div', { style: styles.panel }, t('noTeamSession')),
        )
      }
      if (!rootId) {
        return h('div', { style: styles.root, 'data-team-panel': 'select-root' },
          h('span', { style: styles.title }, t('team')),
          h('div', { style: styles.panel },
            h('label', { htmlFor: 'oh-my-team-root-session' }, t('selectTeamHint')),
            h('select', {
              id: 'oh-my-team-root-session',
              value: selectedRootId,
              onChange: (event) => setSelectedRootId(event.target.value),
            },
            h('option', { value: '' }, t('selectTeam')),
            catalogRootIds.map((id) => {
              const count = projections[id]?.values?.agentTeam?.tasks?.length ?? 0
              return h('option', { key: id, value: id }, `${id} · ${count} ${t('tasks')}`)
            })),
          ),
        )
      }

      const done = tasks.filter((task) => task.status === 'completed').length
      const running = tasks.filter((task) => task.status === 'in_progress').length
      const blocked = tasks.filter((task) => task.status === 'pending' && !task.ready).length

      const header = h(
        'div',
        { style: styles.header },
        h('span', { style: styles.title }, t('team')),
        rootId ? h('span', { style: styles.meta }, `${t('teamSession')}: ${rootId}`) : null,
        rootId
          ? onOpenSession
            ? h('button', { type: 'button', style: styles.sessionButton, onClick: () => onOpenSession(rootId) }, t('openSession'))
            : h('span', { style: styles.metadata }, t('navigationUnavailable'))
          : null,
        tasks.length > 0
          ? h(
              'span',
              { style: styles.meta },
              `${done}/${tasks.length} ${t('done')}${running > 0 ? ` · ${running} ${t('running')}` : ''}${blocked > 0 ? ` · ${blocked} ${t('blocked')}` : ''}${children.length > 0 ? ` · ${children.length} ${t('roleSessions')}` : ''}`,
            )
          : children.length > 0
            ? h('span', { style: styles.meta }, `${children.length} ${t('roleSessions')}`)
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
            h('span', {}, t('noPlan')),
            children.length === 0 ? h('span', { style: styles.hint }, t('askPlan')) : null,
          ),
          h(AgentList, { children, projections, onOpenSession }),
        )
      }

      return h(
        'div',
        { style: styles.root, 'data-team-panel': 'board' },
        header,
        h(
          'ul',
          { style: styles.list },
          [...tasks].sort((a, b) => Number(b.status === 'pending' && !b.ready) - Number(a.status === 'pending' && !a.ready))
            .map((task) => h(TaskRow, { key: task.id, task, onOpenSession })),
        ),
        h(AgentList, { children, projections, onOpenSession }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        clientContext = ctx
        // The icon row in the sidebar; selecting it opens the `main` page below.
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 40, label: () => t('team') },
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
