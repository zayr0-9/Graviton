import { useState } from 'react'
import { isSubagentExcluded, type SubagentExclusion, type SubagentProvider } from '../../../../../shared/hostSubagentPreferences'
import catalog from '../../../../../shared/providers.json'
import { useModels } from '../../hooks/useQueries'
import { Button } from '../Button/button'
import { Select } from '../Select/Select'
import { useSettingsSectionThemeColors } from './settingsSectionTheme'

const providers = catalog.providers
const providerOptions = Object.entries(providers).map(([value, { name }]) => ({ value, label: name }))

export function SubagentExclusions({ rules, onSave }: {
  rules: SubagentExclusion[]
  onSave: (rules: SubagentExclusion[]) => Promise<boolean>
}) {
  const colors = useSettingsSectionThemeColors()
  const [provider, setProvider] = useState<SubagentProvider | null>(null)
  const [selection, setSelection] = useState('')
  const [custom, setCustom] = useState('')
  const [saving, setSaving] = useState(false)
  const { data, isLoading, isError } = useModels(provider ? providers[provider].name : null)
  const model = selection === 'all' ? null : selection === 'custom' ? custom.trim() : selection.replace(/^id:/, '')
  const blocked = provider && isSubagentExcluded(rules, provider, model ?? undefined)
  const buttonStyle = colors ? { color: colors.buttonText, backgroundColor: colors.buttonBg, borderColor: colors.buttonBorder } : undefined
  const textStyle = { color: colors?.titleText }
  const claudeRestricted = rules.some(rule => rule.provider === 'claude')

  async function save(next: SubagentExclusion[]) {
    setSaving(true)
    try {
      if (await onSave(next)) {
        setSelection('')
        setCustom('')
      }
    } finally { setSaving(false) }
  }

  return (
    <section aria-labelledby='subagent-exclusions' className='flex flex-col gap-2 text-stone-800 dark:text-stone-200' style={textStyle}>
      <h3 id='subagent-exclusions' className='font-medium'>Provider and model exclusions</h3>
      <p className='text-sm'>Block a provider or a specific model in both selection modes. This does not change the main chat model.</p>
      <div className='flex flex-wrap items-center gap-2'>
        <Select placeholder='Choose provider' value={provider ?? ''} options={providerOptions} disabled={saving}
          className='min-w-40 max-w-full [&_button>span]:text-inherit' onChange={value => {
            setProvider(value as SubagentProvider)
            setSelection('')
            setCustom('')
          }} />
        <Select placeholder='Choose model or all models' value={selection} searchBarVisible disabled={!provider || saving}
          className='min-w-48 max-w-full flex-1 [&_button>span]:text-inherit' onChange={setSelection} options={[
            { value: 'all', label: 'All models on this provider' },
            ...(provider !== 'claude' ? [{ value: 'custom', label: 'Enter exact model ID' }] : []),
            ...(data?.models ?? []).map(entry => ({ value: `id:${entry.id}`, label: entry.displayName && entry.displayName !== entry.id
              ? `${entry.displayName} · ${entry.id}` : entry.id })),
          ]} />
        {selection === 'custom' && <input aria-label='Exact model ID' placeholder='Exact model ID' value={custom} maxLength={2048}
          disabled={saving} onChange={event => setCustom(event.target.value)}
          className='min-w-40 max-w-full flex-1 rounded-md border border-stone-400 bg-transparent px-3 py-2 text-sm' style={buttonStyle} />}
        <Button variant='outline2' size='small' className='border border-stone-300 dark:border-stone-600 focus-visible:ring-2 focus-visible:ring-current' style={buttonStyle} disabled={!provider || saving || !!blocked || model === '' || model === '*'}
          onClick={() => provider && void save([...rules, { provider, model }])}>
          {blocked ? 'Already blocked' : selection === 'all' ? 'Block provider' : 'Block model'}
        </Button>
      </div>
      {provider && (isLoading || isError) && <p className='text-sm' role='status'>
        {isLoading ? 'Loading models…' : 'Could not load the model list. You can still block the provider.'}
      </p>}
      {(provider === 'claude' || claudeRestricted) && <p className='text-sm'>
        Any Claude exclusion disables native workers and workflows because Claude chooses their models. Bridge jobs require an allowed exact model ID.
      </p>}
      {rules.length > 0 && <ul className='flex flex-col gap-1'>
        {rules.map((rule, index) => {
          const label = `${providers[rule.provider].name} · ${rule.model ?? 'All models'}`
          return <li key={`${rule.provider}:${rule.model ?? '*'}:${index}`} className='flex items-center justify-between gap-3 py-1 text-sm'>
            <span className='min-w-0 break-all'>{label}</span>
            <Button variant='outline2' size='small' className='border border-stone-300 dark:border-stone-600 focus-visible:ring-2 focus-visible:ring-current' style={buttonStyle} disabled={saving} aria-label={`Remove exclusion: ${label}`}
              onClick={() => void save(rules.filter((_, i) => i !== index))}>Remove</Button>
          </li>
        })}
      </ul>}
    </section>
  )
}
