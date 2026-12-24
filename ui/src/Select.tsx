import { useMemo } from 'react'
import { Portal, Select as Chakra, createListCollection } from '@chakra-ui/react'

export type SelectOption = { value: string; label: string; description?: string }

/**
 * Chakra dropdown used instead of native <select> everywhere. Values are
 * strings; an empty string means "nothing chosen" and shows the placeholder.
 */
export function Select({
  value,
  options,
  onChange,
  label,
  placeholder,
  disabled,
  className,
  width,
}: {
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  /** Accessible name, since most dropdowns have no visible label. */
  label: string
  placeholder?: string
  disabled?: boolean
  className?: string
  width?: string
}) {
  const collection = useMemo(
    () =>
      createListCollection({
        items: options,
        itemToString: (o) => o.label,
        itemToValue: (o) => o.value,
      }),
    [options],
  )
  return (
    <Chakra.Root
      collection={collection}
      size="sm"
      width={width ?? 'auto'}
      className={['osb-select', className].filter(Boolean).join(' ')}
      value={value ? [value] : []}
      onValueChange={(e) => {
        const next = e.value[0]
        if (next !== undefined && next !== value) onChange(next)
      }}
      disabled={disabled}
      positioning={{ sameWidth: false, placement: 'bottom-start' }}
    >
      <Chakra.HiddenSelect aria-label={label} />
      <Chakra.Control>
        <Chakra.Trigger aria-label={label}>
          <Chakra.ValueText placeholder={placeholder ?? 'Choose…'} />
        </Chakra.Trigger>
        <Chakra.IndicatorGroup>
          <Chakra.Indicator />
        </Chakra.IndicatorGroup>
      </Chakra.Control>
      <Portal>
        <Chakra.Positioner>
          <Chakra.Content className="osb-select-content">
            {collection.items.map((item) => (
              <Chakra.Item item={item} key={item.value}>
                <span className="osb-select-item">
                  <Chakra.ItemText>{item.label}</Chakra.ItemText>
                  {item.description ? <small>{item.description}</small> : null}
                </span>
                <Chakra.ItemIndicator />
              </Chakra.Item>
            ))}
          </Chakra.Content>
        </Chakra.Positioner>
      </Portal>
    </Chakra.Root>
  )
}
