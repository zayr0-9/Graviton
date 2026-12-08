import React, { useMemo, useState } from 'react'

import { useFilteredModels } from '../../hooks/useQueries'
import { ExpandedModelView } from '../ExpandedModelView/ExpandedModelView'
import { ModelFilterUI } from '../ModelFilterUI/ModelFilterUI'
import { Select } from '../Select/Select'

type ModelSelectControlProps = {
  provider: string | null
  selectedModelName?: string
  onChange: (modelName: string) => void
  className?: string
  placeholder?: string
  size?: 'small' | 'medium' | 'large'
  blur?: 'low' | 'high'
  showFilters?: boolean
  footerContent?: React.ReactNode
  disabled?: boolean
  dropdownZIndex?: number
  dropdownWidthOffset?: number
}

export const ModelSelectControl: React.FC<ModelSelectControlProps> = ({
  provider,
  selectedModelName,
  onChange,
  className,
  placeholder = 'Select a model...',
  size = 'medium',
  blur = 'low',
  showFilters = false,
  footerContent,
  disabled = false,
  dropdownZIndex,
  dropdownWidthOffset,
}) => {
  const { filteredModels, filters, sortOptions, applyFilters, clearFilters, applySorting, refreshFavorites } =
    useFilteredModels(provider)

  // State for expanded model view modal
  const [expandedViewOpen, setExpandedViewOpen] = useState(false)

  const sortedFilteredModels = filteredModels

  const modelData = useMemo(
    () => Object.fromEntries(sortedFilteredModels.map(m => [m.name, m])),
    [sortedFilteredModels]
  )

  return (
    <>
      <Select
        value={selectedModelName || ''}
        dropdownZIndex={dropdownZIndex}
        dropdownWidthOffset={dropdownWidthOffset}
        modelProvider={provider}
        onChange={onChange}
        options={sortedFilteredModels.map(m => ({ value: m.name, label: m.displayName || m.name }))}
        placeholder={placeholder}
        blur={blur}
        disabled={disabled || sortedFilteredModels.length === 0}
        className={className}
        searchBarVisible={true}
        modelData={modelData}
        onFavoritesChange={refreshFavorites}
        filterUI={
          showFilters === false ? undefined : (
            <ModelFilterUI
              filters={filters}
              sortOptions={sortOptions}
              onFiltersChange={applyFilters}
              onSortChange={applySorting}
              onClearFilters={clearFilters}
            />
          )
        }
        modelSelect={true}
        footerContent={footerContent}
        size={size}
        showExpandButton={true}
        onExpandClick={() => setExpandedViewOpen(true)}
        totalOptionsCount={sortedFilteredModels.length}
      />

      <ExpandedModelView
        isOpen={expandedViewOpen}
        zIndex={dropdownZIndex}
        onClose={() => setExpandedViewOpen(false)}
        models={sortedFilteredModels}
        provider={provider}
        selectedModelName={selectedModelName}
        onSelect={model => { if (!disabled) onChange(model) }}
      />
    </>
  )
}
