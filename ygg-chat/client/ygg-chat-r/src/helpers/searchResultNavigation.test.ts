import { describe, expect, it } from 'vitest'
import { getSearchResultHref } from './searchResultNavigation'

const result = {
  project_id: 'project-1',
  conversation_id: 'conversation-1',
  message_id: 'message-on-other-branch',
}

describe('search result navigation', () => {
  it('anchors hits to the matched message, not just the chat', () => {
    expect(getSearchResultHref(result)).toBe('/chat/project-1/conversation-1#message-on-other-branch')
  })

  it('encodes message IDs as chat selection anchors', () => {
    expect(getSearchResultHref({ ...result, message_id: 'other#branch %' })).toBe('/chat/project-1/conversation-1#other%23branch%20%25')
  })

  it('distinguishes results on different branches of the same conversation', () => {
    expect(getSearchResultHref({ ...result, message_id: 'sibling-branch-message' })).not.toBe(getSearchResultHref(result))
  })

  it('preserves the unknown project route fallback', () => {
    expect(getSearchResultHref({ ...result, project_id: null })).toBe('/chat/unknown/conversation-1#message-on-other-branch')
  })

  it('omits empty anchors', () => {
    expect(getSearchResultHref({ ...result, message_id: '' })).toBe('/chat/project-1/conversation-1')
  })
})
