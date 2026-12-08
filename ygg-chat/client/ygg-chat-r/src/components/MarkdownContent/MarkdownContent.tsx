import React from 'react'
import { type ExtraProps } from 'react-markdown'
import { AppMarkdown } from './AppMarkdown'
import rehypeHighlight from 'rehype-highlight'
import remarkGfm from 'remark-gfm'
import { SHARED_TEXT_MARKDOWN_CLASS } from '../ChatMessage/chatMessageShared'
import { MermaidDiagram, getMermaidSource, isMermaidCodeBlock, prepareMermaidMarkdown } from '../MermaidDiagram'
import { MarkdownTable } from './MarkdownTable'
import { MarkdownCodeBlock } from './MarkdownCodeBlock'
import { getMarkdownThemeVars, useCustomChatTheme, useHtmlDarkMode } from '../ThemeManager/themeConfig'

interface MarkdownContentProps {
  content: string
  fontSize?: number
  className?: string
  style?: React.CSSProperties
}

const MarkdownPre: React.FC<React.HTMLAttributes<HTMLPreElement> & ExtraProps> = ({ node: _node, children, ...props }) => {
  // ReactMarkdown's syntax-tree node is not a native DOM attribute.
  void _node
  const codeChild = React.Children.toArray(children).find(isMermaidCodeBlock)
  if (codeChild) return <MermaidDiagram chart={getMermaidSource(codeChild)} />
  return <MarkdownCodeBlock {...props}>{children}</MarkdownCodeBlock>
}

const MARKDOWN_COMPONENTS = { pre: MarkdownPre, table: MarkdownTable }

/**
 * Shared compact Markdown renderer for read-only app surfaces such as plans and conversation previews.
 * It deliberately does not enable raw HTML.
 */
export const MarkdownContent: React.FC<MarkdownContentProps> = ({ content, fontSize, className = '', style }) => {
  const { theme, enabled } = useCustomChatTheme()
  const isDarkMode = useHtmlDarkMode()
  const themeStyle = enabled ? getMarkdownThemeVars(theme, isDarkMode) : undefined
  const defaultFontSizeClass = fontSize === undefined
    ? '!text-[0.8125em] sm:!text-[0.8125em] xl:!text-[0.8125em] 2xl:!text-[0.8125em] 3xl:!text-[0.8125em]'
    : ''

  return (
    <div
      className={`${SHARED_TEXT_MARKDOWN_CLASS} !pb-0 ${defaultFontSizeClass} ${className}`}
      style={{ ...themeStyle, ...style, ...(fontSize === undefined ? {} : { fontSize }) }}
    >
      <AppMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: true }]]}
        components={MARKDOWN_COMPONENTS}
      >
        {prepareMermaidMarkdown(content)}
      </AppMarkdown>
    </div>
  )
}

export default MarkdownContent
