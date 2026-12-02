import type { Appearance, NoteFont } from '../../ipc/types'
import { Segmented, SettingsHeading } from './controls'

export interface AppearanceSectionProps {
  appearance: Appearance
  setAppearance: (appearance: Appearance) => void
  noteFont: NoteFont
  setNoteFont: (noteFont: NoteFont) => void
}

const APPEARANCE_OPTIONS: { value: Appearance; label: string }[] = [
  { value: 'modern', label: 'Modern' },
  { value: 'classic', label: 'Classic' },
]

const NOTE_FONT_OPTIONS: { value: NoteFont; label: string }[] = [
  { value: 'sans', label: 'Sans' },
  { value: 'serif', label: 'Serif' },
]

export function AppearanceSection({ appearance, setAppearance, noteFont, setNoteFont }: AppearanceSectionProps) {
  return (
    <div className="st-content">
      <SettingsHeading title="Appearance" />
      <div className="st-field">
        <h2 className="st-label">Theme</h2>
        <Segmented label="Theme" options={APPEARANCE_OPTIONS} value={appearance} onChange={setAppearance} />
        <p className="st-help">Modern is the white and blue look. Classic is the warm-paper look.</p>
      </div>
      <div className="st-field">
        <h2 className="st-label">Note font</h2>
        <Segmented label="Note font" options={NOTE_FONT_OPTIONS} value={noteFont} onChange={setNoteFont} />
        <p className="st-help">The font for the note title, summary, decisions, action items, and transcript.</p>
      </div>
    </div>
  )
}
