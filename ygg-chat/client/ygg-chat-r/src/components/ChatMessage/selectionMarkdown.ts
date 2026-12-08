import type { BlockContent, Heading, PhrasingContent, Table, TableCell } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkStringify from 'remark-stringify'
import { unified } from 'unified'

const markdown = unified().use(remarkGfm).use(remarkStringify, { bullet: '-', emphasis: '*', fences: true, listItemIndent: 'one' })

const ignored = 'button, input, select, textarea, svg, script, style, [hidden], [inert], .katex-mathml, [aria-hidden="true"]:not(.katex-html)'
const blockContainers = new Set(['DIV', 'ARTICLE', 'SECTION', 'HEADER', 'FOOTER', 'FIGURE', 'FIGCAPTION', 'DETAILS', 'SUMMARY'])
const formattingTags = /^(A|B|BLOCKQUOTE|CODE|DEL|EM|H[1-6]|I|LI|OL|P|PRE|S|STRONG|TABLE|TBODY|TD|TH|THEAD|TFOOT|TR|UL)$/

type Content = BlockContent | { type: 'inline'; children: PhrasingContent[] }
const inline = (children: PhrasingContent[]): Content => ({ type: 'inline', children })
const hasContent = (children: PhrasingContent[]): boolean => children.some(node => node.type !== 'text' || node.value.trim())

function asInline(content: Content[]): PhrasingContent[] {
  return content.flatMap(node => node.type === 'inline' || node.type === 'paragraph' ? node.children : [])
}

function trimInlineEdges(children: PhrasingContent[]): PhrasingContent[] {
  const result = [...children]
  while (result[0]?.type === 'text' && !result[0].value.trim()) result.shift()
  const first = result[0]
  if (first?.type === 'text') result[0] = { ...first, value: first.value.trimStart() }
  while (result.length) {
    const last = result[result.length - 1]
    if (last.type !== 'text') break
    if (last.value.trim()) {
      result[result.length - 1] = { ...last, value: last.value.trimEnd() }
      break
    }
    result.pop()
  }
  return result
}

function asBlocks(content: Content[]): BlockContent[] {
  const blocks: BlockContent[] = []
  let paragraph: PhrasingContent[] = []
  const flush = () => {
    if (hasContent(paragraph)) {
      blocks.push({ type: 'paragraph', children: trimInlineEdges(paragraph) })
    }
    paragraph = []
  }
  for (const node of content) {
    if (node.type === 'inline') paragraph.push(...node.children)
    else {
      flush()
      blocks.push(node)
    }
  }
  flush()
  return blocks
}

function childrenOf(node: Node): Content[] {
  return Array.from(node.childNodes).flatMap(readNode)
}

function readTable(table: HTMLTableElement): Table {
  const align: NonNullable<Table['align']> = []
  const children = Array.from(table.rows, row => {
    const cells = Array.from(row.cells, (cell, index): TableCell => {
      const alignment = cell.style.textAlign || cell.getAttribute('align')
      if (alignment === 'left' || alignment === 'right' || alignment === 'center') align[index] = alignment
      return { type: 'tableCell', children: asInline(childrenOf(cell)) }
    })
    return { type: 'tableRow' as const, children: cells }
  })
  return { type: 'table', align, children }
}

function readNode(node: Node): Content[] {
  if (node.nodeType === Node.TEXT_NODE) {
    return [inline([{ type: 'text', value: (node.nodeValue ?? '').replace(/[\t\n\r ]+/g, ' ') }])]
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return []
  const element = node as HTMLElement
  if (element.matches(ignored)) return []

  switch (element.tagName) {
    case 'BR': return [inline([{ type: 'break' }])]
    case 'HR': return [{ type: 'thematicBreak' }]
    case 'CODE': return element.textContent ? [inline([{ type: 'inlineCode', value: element.textContent }])] : []
    case 'PRE': {
      const code = element.querySelector('code')
      const lang = code?.className.match(/(?:^|\s)language-([^\s]+)/)?.[1]
      const value = (code ?? element).textContent?.replace(/\n$/, '')
      return value ? [{ type: 'code', lang, value }] : []
    }
    case 'OL':
    case 'UL': {
      const ordered = element.tagName === 'OL'
      const start = ordered ? (element as HTMLOListElement).start : undefined
      const children = Array.from(element.children).filter(child => child.tagName === 'LI').map(item => {
        const checkbox = item.querySelector<HTMLInputElement>(':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]')
        return { type: 'listItem' as const, checked: checkbox?.checked, children: asBlocks(childrenOf(item)) }
      }).filter(item => item.children.length > 0)
      return children.length ? [{ type: 'list', ordered, start, children }] : []
    }
    case 'TABLE': {
      const table = readTable(element as HTMLTableElement)
      return table.children.some(row => row.children.some(cell => hasContent(cell.children))) ? [table] : []
    }
  }

  const content = childrenOf(element)
  if (element.tagName === 'BLOCKQUOTE') {
    const children = asBlocks(content)
    return children.length ? [{ type: 'blockquote', children }] : []
  }
  if (element.tagName === 'P' || blockContainers.has(element.tagName)) return asBlocks(content)

  const children = asInline(content)
  // A range spanning multiple nodes can clone an empty marker at either endpoint.
  if (formattingTags.test(element.tagName) && !hasContent(children)) return content.filter(node => node.type === 'inline')
  switch (element.tagName) {
    case 'B':
    case 'STRONG': return [inline([{ type: 'strong', children }])]
    case 'I':
    case 'EM': return [inline([{ type: 'emphasis', children }])]
    case 'DEL':
    case 'S': return [inline([{ type: 'delete', children }])]
    case 'A': {
      const url = element.getAttribute('href')
      return url ? [inline([{ type: 'link', url, children }])] : content
    }
    default:
      return /^H[1-6]$/.test(element.tagName)
        ? [{ type: 'heading', depth: Number(element.tagName[1]) as Heading['depth'], children }]
        : content
  }
}

/** Snapshot only the selected DOM. cloneContents omits the common ancestor, so restore
 * formatting above it (e.g. a drag wholly inside one bold word, code block, or list item). */
export function selectionToMarkdown(range: Range): string {
  let fragment: Node = range.cloneContents()
  const commonAncestor = range.commonAncestorContainer
  let ancestor = commonAncestor.nodeType === Node.ELEMENT_NODE ? commonAncestor as Element : commonAncestor.parentElement
  while (ancestor && !ancestor.classList.contains('chat-markdown') && ancestor !== ancestor.ownerDocument.body) {
    if (ancestor.matches(ignored)) return ''
    if (formattingTags.test(ancestor.tagName)) {
      const wrapper = ancestor.cloneNode(false) as HTMLElement
      wrapper.appendChild(fragment)
      fragment = wrapper
    }
    ancestor = ancestor.parentElement
  }
  const content = fragment.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? childrenOf(fragment) : readNode(fragment)
  return markdown.stringify({ type: 'root', children: asBlocks(content) }).trim()
}
