import type { Appearance } from '../../ipc/types'
import { Segmented, SettingsHeading } from './controls'

export interface AppearanceSectionProps {
  appearance: Appearance
  setAppearance: (appearance: Appearance) => void
}

const APPEARANCE_OPTIONS: { value: Appearance; label: string }[] = [
  { value: 'modern', label: 'Modern' },
  { value: 'classic', label: 'Classic' },
]

export function AppearanceSection({ appearance, setAppearance }: AppearanceSectionProps) {
  return (
    <div className="st-content">
      <SettingsHeading title="Appearance" />
      <div className="st-field">
        <h2 className="st-label">Theme</h2>
        <Segmented label="Theme" options={APPEARANCE_OPTIONS} value={appearance} onChange={setAppearance} />
        <p className="st-help">
          Modern is the white and blue Inter look. Classic restores the warm-paper palette with Instrument Sans
          chrome and Charter serif document type.
        </p>
      </div>
    </div>
  )
}
