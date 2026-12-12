import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { WorkspaceDockTabs } from './WorkspaceDockTabs'

const noop = vi.fn()

describe('WorkspaceDockTabs', () => {
  it('renders distinct selection and close controls, and keeps the dirty and saving cues', () => {
    const html = renderToStaticMarkup(
      <WorkspaceDockTabs
        tabs={[
          { id: 'file:1', label: 'README.md', title: '/fixture/README.md', kind: 'file', isDirty: true, isSaving: true },
          { id: 'browser:1', label: 'Fixture page', kind: 'browser', isDirty: false, isSaving: false },
        ]}
        activeTabId='file:1'
        onSelectTab={noop}
        onCloseTab={noop}
        toolbar={<span>Fixture toolbar</span>}
      />,
    )

    expect(html).toContain('role="tablist" aria-label="Workspace tabs"')
    expect(html).toContain('role="tab" aria-selected="true" title="/fixture/README.md"')
    expect(html).toContain('role="tab" aria-selected="false" title="Fixture page"')
    expect(html).toContain('aria-label="Unsaved changes"')
    expect(html).toContain('Saving…')
    expect(html).toContain('>Web<')
    expect(html).toMatch(/<\/button><button[^>]+aria-label="Close README.md"/)
    expect(html).toContain('Fixture toolbar')
  })
})
