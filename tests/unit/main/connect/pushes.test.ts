// @vitest-environment node
import { expect, it } from 'vitest'
import { PhoneAlertWatch } from '../../../../src/main/connect/pushes'
import type { AgentThread } from '../../../../src/shared/agents'

it('uses the phone’s alert transitions and treats the first list and repeated updates as already seen', () => {
  const watch = new PhoneAlertWatch()
  const alerts: string[] = []
  const thread: AgentThread = { id: 'thread', projectId: 'project', modelId: 'model', title: 'Workshop', status: 'idle', messages: [], requests: [] }
  function observe(change: Partial<AgentThread>) {
    watch.observe([{ ...thread, ...change }], (_, kind) => alerts.push(kind))
  }
  const question = { id: 'q', kind: 'question' as const, text: 'Question', options: [] }
  observe({ requests: [question] })
  observe({ requests: [question] })
  observe({ requests: [question, { ...question, kind: 'permission', id: 'p' }], status: 'error' })
  observe({ status: 'error' })
  observe({ finishedUnread: true, backgroundWork: [{ id: 'work', label: 'Build', type: 'workflow' }] })
  expect(alerts).toEqual(['permission'])
  observe({ finishedUnread: true })
  observe({ finishedUnread: true })
  observe({ status: 'error' })
  observe({ status: 'error' })
  expect(alerts).toEqual(['permission', 'finished', 'failed'])
})
