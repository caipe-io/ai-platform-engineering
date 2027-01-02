import React from 'react'
import { render, screen, within } from '@testing-library/react'

// ============================================================================
// Mocks
// ============================================================================

jest.mock('next/link', () => {
  // eslint-disable-next-line react/display-name
  return React.forwardRef(({ children, href, className, ...props }: unknown, ref: unknown) => (
    <a ref={ref} href={href} className={className} data-testid={props['data-testid'] || `link-${href}`} {...props}>
      {children}
    </a>
  ))
})

jest.mock('lucide-react', () => ({
  MessageSquare: (props: unknown) => <svg data-testid="icon-message-square" {...props} />,
  Bot: (props: unknown) => <svg data-testid="icon-bot" {...props} />,
  Server: (props: unknown) => <svg data-testid="icon-server" {...props} />,
  Zap: (props: unknown) => <svg data-testid="icon-zap" {...props} />,
  Workflow: (props: unknown) => <svg data-testid="icon-workflow" {...props} />,
  Database: (props: unknown) => <svg data-testid="icon-database" {...props} />,
  ArrowRight: (props: unknown) => <svg data-testid="icon-arrow-right" {...props} />,
}))

jest.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}))

jest.mock('@/lib/config', () => ({ config: { ragEnabled: true } }))

// ============================================================================
// Imports — after mocks
// ============================================================================

import { config } from '@/lib/config'
import { CapabilityCards } from '../CapabilityCards'

// ============================================================================
// Tests
// ============================================================================

describe('CapabilityCards', () => {
  describe('with RAG enabled', () => {
    beforeEach(() => {
      ;(config as { ragEnabled: boolean }).ragEnabled = true
    })

    it('links each card title and description to the matching destination', () => {
      render(<CapabilityCards />)
      const section = within(screen.getByTestId('capability-cards'))
      expect(section.getByRole('heading', { name: 'Start Here' })).toBeInTheDocument()
      const cards = [
        ['chat', 'Chat', /Ask agents questions, troubleshoot issues/, '/chat'],
        ['skills', 'Skills', /Discover reusable skills and templates/, '/skills'],
        ['agents', 'Agents', /Build AI agents with the models, skills, and tools/, '/dynamic-agents'],
        ['mcp-servers', 'Tools', /Connect agents to APIs, infrastructure/, '/dynamic-agents?tab=mcp-servers'],
        ['workflows', 'Workflows', /Automate repeatable, multi-step work/, '/workflows'],
        ['knowledge-bases', 'Knowledge Bases', /Search trusted organizational knowledge/, '/knowledge-bases/search'],
      ] as const

      expect(section.getAllByRole('link')).toHaveLength(cards.length)
      for (const [id, title, description, href] of cards) {
        const link = section.getByTestId(`capability-card-${id}`)
        expect(link).toHaveAttribute('href', href)
        expect(within(link).getByText(title)).toBeInTheDocument()
        expect(within(link).getByText(description)).toBeInTheDocument()
      }
    })
  })

  describe('with RAG disabled', () => {
    beforeEach(() => {
      ;(config as { ragEnabled: boolean }).ragEnabled = false
    })

    it('hides only Knowledge Bases when RAG is disabled', () => {
      render(<CapabilityCards />)
      expect(screen.getByTestId('capability-card-chat')).toBeInTheDocument()
      expect(screen.getByTestId('capability-card-agents')).toBeInTheDocument()
      expect(screen.getByTestId('capability-card-mcp-servers')).toBeInTheDocument()
      expect(screen.getByTestId('capability-card-skills')).toBeInTheDocument()
      expect(screen.getByTestId('capability-card-workflows')).toBeInTheDocument()
      expect(screen.queryByTestId('capability-card-knowledge-bases')).not.toBeInTheDocument()
      expect(screen.queryByText('Knowledge Bases')).not.toBeInTheDocument()
    })
  })
})
