import { DEFAULT_PREFS, setPref, usePrefs, type Prefs } from './prefs'

type Option<K extends keyof Prefs> = { value: Prefs[K]; label: string }

function Segmented<K extends keyof Prefs>({
  name,
  label,
  hint,
  options,
}: {
  name: K
  label: string
  hint?: string
  options: Option<K>[]
}) {
  const prefs = usePrefs()
  return (
    <div className="osb-pref">
      <div className="osb-pref-text">
        <div className="osb-pref-label">{label}</div>
        {hint ? <div className="osb-pref-hint">{hint}</div> : null}
      </div>
      <div className="osb-seg osb-pref-seg" role="radiogroup" aria-label={label}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={prefs[name] === option.value}
            className={prefs[name] === option.value ? 'is-on' : ''}
            onClick={() => setPref(name, option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  )
}

/** Display and composer preferences, kept in this browser only. */
export function AppearanceSettings() {
  const prefs = usePrefs()
  const changed = (Object.keys(DEFAULT_PREFS) as (keyof Prefs)[]).some(
    (key) => prefs[key] !== DEFAULT_PREFS[key],
  )
  return (
    <div className="osb-prefs">
      <p className="osb-pref-note">Saved in this browser. Other devices keep their own choices.</p>
      <h3 className="osb-pref-group">Conversation</h3>
      <Segmented
        name="toolCalls"
        label="Tool calls"
        hint="Show the details of each tool call, or just its one-line summary."
        options={[
          { value: 'collapsed', label: 'Collapsed' },
          { value: 'expanded', label: 'Expanded' },
        ]}
      />
      <Segmented
        name="reasoning"
        label="Thinking"
        hint="The model's reasoning, when it shares it."
        options={[
          { value: 'hidden', label: 'Hidden' },
          { value: 'collapsed', label: 'Collapsed' },
          { value: 'expanded', label: 'Expanded' },
        ]}
      />
      <Segmented
        name="density"
        label="Density"
        options={[
          { value: 'compact', label: 'Compact' },
          { value: 'comfortable', label: 'Comfortable' },
        ]}
      />
      <Segmented
        name="sidePanel"
        label="Changes panel"
        hint="On wide screens, when you open a session."
        options={[
          { value: 'remember', label: 'Remember' },
          { value: 'open', label: 'Open' },
          { value: 'closed', label: 'Closed' },
        ]}
      />
      <h3 className="osb-pref-group">Composer</h3>
      <Segmented
        name="delivery"
        label="While a reply is running"
        hint="Steer adds your message to the running reply. Queue sends it after the reply ends. You can still switch per message."
        options={[
          { value: 'steer', label: 'Steer' },
          { value: 'queue', label: 'Queue' },
        ]}
      />
      <Segmented
        name="sendKey"
        label="Send with"
        options={[
          { value: 'enter', label: 'Enter' },
          { value: 'mod-enter', label: 'Ctrl+Enter' },
        ]}
      />
      {changed ? (
        <button
          type="button"
          className="osb-text-action osb-pref-reset"
          onClick={() => {
            for (const key of Object.keys(DEFAULT_PREFS) as (keyof Prefs)[])
              setPref(key, DEFAULT_PREFS[key] as never)
          }}
        >
          Reset to defaults
        </button>
      ) : null}
    </div>
  )
}
