import React, { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react'
import { useLocation } from 'react-router-dom'

/** Ephemeral presentation targets only. The App-owned agents controller never moves. */
const AgentsHeaderContext = createContext<{
  titleBar: HTMLElement | null
  setTitleBar: (node: HTMLElement | null) => void
  launcher: HTMLElement | null
  notice: HTMLElement | null
  setLauncher: (node: HTMLElement | null) => void
  setNotice: (node: HTMLElement | null) => void
}>({ titleBar: null, setTitleBar: () => {}, launcher: null, notice: null, setLauncher: () => {}, setNotice: () => {} })

type PermissionPane = { visitKey: string; streamId: string }
const PermissionPanes = createContext<ReadonlyMap<symbol, PermissionPane>>(new Map())
const RegisterPermissionPane = createContext<(id: symbol, pane: PermissionPane | null) => void>(() => {})

/** Each mounted composer registers the exact stream whose decisions it can show. */
export function usePermissionPane(streamId: string | null | undefined) {
  const register = useContext(RegisterPermissionPane)
  const { key: visitKey } = useLocation()
  useLayoutEffect(() => {
    if (!streamId) return
    const id = Symbol()
    register(id, { visitKey, streamId })
    return () => register(id, null)
  }, [register, visitKey, streamId])
}

export const usePermissionPanes = () => useContext(PermissionPanes)

export function AgentsHeaderProvider({ children }: { children: React.ReactNode }) {
  const [titleBar, setTitleBar] = useState<HTMLElement | null>(null)
  const [launcher, setLauncher] = useState<HTMLElement | null>(null)
  const [notice, setNotice] = useState<HTMLElement | null>(null)
  const value = useMemo(() => ({ titleBar, setTitleBar, launcher, notice, setLauncher, setNotice }), [titleBar, launcher, notice])
  const [panes, setPanes] = useState<ReadonlyMap<symbol, PermissionPane>>(() => new Map())
  const register = useCallback((id: symbol, pane: PermissionPane | null) => {
    setPanes(previous => {
      const next = new Map(previous)
      if (pane) next.set(id, pane)
      else next.delete(id)
      return next
    })
  }, [])
  return <AgentsHeaderContext.Provider value={value}>
    <RegisterPermissionPane.Provider value={register}>
      <PermissionPanes.Provider value={panes}>{children}</PermissionPanes.Provider>
    </RegisterPermissionPane.Provider>
  </AgentsHeaderContext.Provider>
}
export const useAgentsHeader = () => useContext(AgentsHeaderContext)

export function AgentsHeaderSlots() {
  const { titleBar, setLauncher, setNotice } = useAgentsHeader()
  if (titleBar) return null
  return <>
    <span ref={setLauncher} className='quiet-agents-slot' />
    <div ref={setNotice} className='quiet-notice-slot' />
  </>
}

/** Layout follows pane width, never the runtime or pointer type. */
export function useCompactComposer(ref: React.RefObject<HTMLElement | null>) {
  const [compact, setCompact] = useState(false)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = () => setCompact(element.clientWidth > 0 && element.clientWidth < 768)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return compact
}
