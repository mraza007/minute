import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { check as checkForUpdate, type Update } from '@tauri-apps/plugin-updater'
import { relaunch } from '@tauri-apps/plugin-process'
import { getVersion } from '@tauri-apps/api/app'
import * as ipc from '../ipc/commands'
import { onAutoStopState, onMeetingPopupStart, onRecordingState, onSttStatus, onTranscriptSegment } from '../ipc/events'
import type {
  Appearance,
  NoteFont,
  AudioInputDevice,
  DeletedNoteUndo,
  Hardware,
  LibraryInfo,
  MeetingApp,
  MeetingPolicies,
  MeetingPolicy,
  MicrophonePermission,
  RecordingOrigin,
  NoteMarker,
  NoteMeta,
  NoteStorageStats,
  ObsidianExport,
  ObsidianPatch,
  ObsidianSettings,
  SpeakerMergeResult,
  SpeakerMergeUndo,
  StorageStats,
  SummaryStyle,
  SysAudioAvailability,
  VoiceProfile,
  TranscriptSegmentEvent,
} from '../ipc/types'
import type { SttStatus, View } from '../types'
import type { RecordingProcessingStage } from '../types'
import {
  INITIAL_CAPTURE_HEALTH_TRACKER,
  nextCaptureHealth,
  type CaptureHealth,
} from '../components/recordingDiagnostics'
import { formatBytes, formatMmSs, groupLiveSegments, modelDisplayName, notesToSidebarItems } from './adapters'
import { ASK_FOR_EVERY_APP } from '../ipc/meetingPolicy'
import { DEFAULT_OBSIDIAN_SETTINGS, latestObsidianSave } from './obsidian'
import { useToday } from './useToday'
import { useModelManager } from './useModelManager'
import { useNoteDetail } from './useNoteDetail'
import { useTauriEvent } from './useTauriEvent'

// `SummaryEventState`/`SummaryStatus` moved to `useNoteDetail.ts` (Stage 4
// Task 5's extraction of this hook's note-detail slice) — re-exported here
// unchanged so existing imports (`NoteView` imports `SummaryStatus` from
// this module) don't have to churn.
export type { SummaryEventState, SummaryStatus } from './useNoteDetail'

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Merges a single-note command payload into the notes list. Only
 * `list_notes` computes `hasSummary` (issue #18) — single-note commands
 * (pin, rename, markers, speaker merges) omit it, so the previous value
 * carries over instead of collapsing to `undefined`.
 */
function mergeNoteUpdate(current: NoteMeta, updated: NoteMeta): NoteMeta {
  return { ...updated, hasSummary: updated.hasSummary ?? current.hasSummary }
}

const LAST_ERROR_TIMEOUT_MS = 5000

const MANUAL_ORIGIN: RecordingOrigin = { kind: 'manual' }

export interface ProcessingFailure {
  stage: 'saving' | 'preparing'
  message: string
}

export function useAppState() {
  const [view, setView] = useState<View>('loading')
  const [loaded, setLoaded] = useState(false)
  const [notes, setNotes] = useState<NoteMeta[]>([])
  const [hardware, setHardware] = useState<Hardware | null>(null)
  const [storage, setStorage] = useState<StorageStats | null>(null)
  const [libraryInfo, setLibraryInfo] = useState<LibraryInfo | null>(null)
  /** True while a `move_library` call is in flight — Settings disables the Change… button on it. */
  const [movingLibrary, setMovingLibrary] = useState(false)
  const [selectedNoteStorage, setSelectedNoteStorage] = useState<NoteStorageStats | null>(null)
  const [deletedNoteUndo, setDeletedNoteUndo] = useState<DeletedNoteUndo[] | null>(null)
  const [libraryNotice, setLibraryNotice] = useState<string | null>(null)
  const [lastError, setLastErrorState] = useState<string | null>(null)

  // The selected note's id, or `null` for none: an empty library, or an
  // explicit deselect (the sidebar's "All notes", issue #24), which renders
  // the pick-a-note state. An id, not a list index: the list reorders under
  // an open note whenever a refresh brings in a live recording.
  const [selectedId, setSelectedId] = useState<string | null>(null)

  // Recording slice — entirely backend-event-driven (no local interval
  // timer): `activeNoteId` is what every recording/segment event handler
  // below filters incoming payloads against, so a stray event belonging to
  // a previous (already-stopped) recording can never leak into the live
  // view. See `startRec`/`togglePause`/`stopRec` further down.
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null)
  const [liveSegmentsRaw, setLiveSegmentsRaw] = useState<TranscriptSegmentEvent[]>([])
  const [recElapsed, setRecElapsed] = useState(0)
  const [paused, setPaused] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [processingStage, setProcessingStage] = useState<RecordingProcessingStage>('idle')
  const [processingFailure, setProcessingFailure] = useState<ProcessingFailure | null>(null)
  // The note the last recording became. Its page shows what is still running on it.
  const [lastRecordedNoteId, setLastRecordedNoteId] = useState<string | null>(null)
  const [recordingPreflightOpen, setRecordingPreflightOpen] = useState(false)
  const [preflightMicrophoneDevices, setPreflightMicrophoneDevices] = useState<AudioInputDevice[]>([])
  const [selectedPreflightMicrophoneId, setSelectedPreflightMicrophoneId] = useState<string | null>(null)
  const [preflightMicrophoneLoading, setPreflightMicrophoneLoading] = useState(false)
  const [preflightMicrophonePermission, setPreflightMicrophonePermission] =
    useState<MicrophonePermission>('unknown')
  const [requestingMicrophonePermission, setRequestingMicrophonePermission] = useState(false)
  /** Whether one device enumeration has succeeded. A cold refresh (false)
   * shows the sheet's blocking loading state; a warm one refreshes behind
   * the stale device list — see refreshPreflightMicrophones. */
  const preflightMicrophonesLoadedRef = useRef(false)
  /** Monotonic id of the newest refreshPreflightMicrophones call. Warm
   * refreshes run behind an interactive sheet, so overlapping calls are
   * routine (reopen while one is in flight); only the newest call may write
   * its result, or a slow stale response would overwrite fresher state. */
  const preflightRefreshSeqRef = useRef(0)
  const [recordingStarting, setRecordingStarting] = useState(false)
  // Stage 5 Task 5: the *active* recording's real system-audio state, from
  // `recording-state`'s `systemAudioActive` field — distinct from
  // `tCaptureSystemAudio` (the pre-recording *setting*, below) since
  // `start_recording` can honor, degrade, or ignore that setting depending
  // on live permission/version gating (see that command's docs); this is
  // always the backend-confirmed truth for whichever recording is active
  // right now, reset alongside the rest of the recording-lifecycle fields
  // in `startRec`/`stopRec`.
  const [systemAudioActive, setSystemAudioActive] = useState(false)
  const [microphoneName, setMicrophoneName] = useState('Default microphone')
  // Issue #46: why the current recording started. The backend confirms it on every `recording-state` event.
  const [recOrigin, setRecOrigin] = useState<RecordingOrigin>(MANUAL_ORIGIN)
  const [recordingTitle, setRecordingTitle] = useState('New recording')
  const [recordingMarkers, setRecordingMarkers] = useState<NoteMarker[]>([])
  const [sttStatus, setSttStatus] = useState<SttStatus>('idle')
  const [sttError, setSttError] = useState<string | null>(null)
  // The note id the most recent onSttStatus event was actually about —
  // NoteView matches it against the selected note's id to show a
  // "Finalizing transcript…" pill for the stretch (if any) between a note
  // being marked stopped and its transcript actually finishing. `stopRec`
  // clears this (and `sttStatus`/`sttError`) once `stop_recording` itself
  // resolves — see its docs for why that's the correct, safe moment.
  const [sttStatusNoteId, setSttStatusNoteId] = useState<string | null>(null)
  const [captureHealth, setCaptureHealth] = useState<CaptureHealth>('checking')
  const captureHealthTracker = useRef(INITIAL_CAPTURE_HEALTH_TRACKER)
  // Guards `togglePause` against re-entrant double-calls (e.g. a fast
  // double-click) firing a second pause/resume IPC call before the first
  // one has resolved — see `togglePause`'s docs.
  const pauseInFlight = useRef(false)
  const recordingStartInFlight = useRef(false)

  // Settings-backed storage/privacy toggle — seeded from `get_settings` in
  // the initial load effect below; `toggleDel` further down flips this
  // optimistically and persists through `set_settings`. There used to be a
  // second one (`tEnc`/`toggleEnc`, "Encrypt note library") — Stage 4 Task 3
  // removed it as a fake capability (the app never implemented at-rest
  // encryption of its own); Settings.tsx now shows a passive FileVault line
  // in its place instead of a toggle.
  const [tDel, setTDel] = useState(true)

  // Settings-backed "compress audio after N days" picker (issue #16) —
  // same optimistic-set-then-persist shape as `tLlmContextTokens`/
  // `setLlmContextTokens` further down (a picker, not a toggle, with the
  // same `null` = off / `0` = clear-the-override wire convention). Seeded
  // from `get_settings` in the initial load effect below.
  const [tCompressAudioAfterDays, setTCompressAudioAfterDays] = useState<number | null>(null)

  // Settings-backed meeting-detection toggle (Stage 5 Task 3) — same
  // optimistic-flip-then-persist shape as `tDel`/`toggleDel` just above.
  // Seeded from `get_settings` in the initial load effect below; also set
  // (once, at most) by `completeOnboarding` if the onboarding opt-in row was
  // checked — see that callback's docs.
  const [tMeetingDetection, setTMeetingDetection] = useState(false)

  // Settings-backed "capture system audio" default (Stage 5 Task 5) — same
  // optimistic-flip-then-persist shape as `tMeetingDetection`/
  // `toggleMeetingDetection` above. `sysAudioAvailability` is the read-only
  // permission/version state (`sys_audio_status`, seeded in the initial
  // load effect below and refreshed by `requestSysAudioPermission`) that
  // gates whether the toggle can actually be turned on at all — see
  // `SettingsView`'s own handling of the two together.
  const [tCaptureSystemAudio, setTCaptureSystemAudio] = useState(false)
  const [sysAudioAvailability, setSysAudioAvailability] = useState<SysAudioAvailability>('unsupported')

  // Settings-backed summary behavior (style + context-window override) —
  // same optimistic-set-then-persist shape as the toggles above, but these
  // are pickers rather than booleans. Seeded from `get_settings` in the
  // initial load effect below.
  const [tSummaryStyle, setTSummaryStyle] = useState<SummaryStyle>('standard')
  const [tLlmContextTokens, setTLlmContextTokens] = useState<number | null>(null)
  const [tSummaryInstructions, setTSummaryInstructions] = useState('')
  const [tAppearance, setTAppearance] = useState<Appearance>('modern')
  const [tNoteFont, setTNoteFont] = useState<NoteFont>('sans')

  // Settings-backed "detect speakers" toggle (issue #6's speaker half) —
  // same optimistic-flip-then-persist shape as the toggles above, plus one
  // extra behavior on enable: kicking off the paired diarization-model
  // downloads (see `toggleDetectSpeakers` below).
  const [tDetectSpeakers, setTDetectSpeakers] = useState(false)

  // Auto-stop (issue #9): the settings toggle (on by default, like
  // autoUpdateCheck) and the live countdown from `auto-stop-state` events —
  // `null` = no countdown pending, a number = seconds until the backend
  // stops the recording on its own.
  const [tAutoStopRecording, setTAutoStopRecording] = useState(true)
  const [tSpeakerProfiles, setTSpeakerProfiles] = useState(false)
  const [tAutoApplySpeakerNames, setTAutoApplySpeakerNames] = useState(true)
  const [tObsidian, setTObsidian] = useState<ObsidianSettings>(DEFAULT_OBSIDIAN_SETTINGS)
  const [obsidianSavingId, setObsidianSavingId] = useState<string | null>(null)
  const [tMeetingPolicies, setTMeetingPolicies] = useState<MeetingPolicies>(ASK_FOR_EVERY_APP)
  const [autoStopSeconds, setAutoStopSeconds] = useState<number | null>(null)
  /** Issue #42: seconds of the current quiet run, from `recording-state` — the pre-arm "Quiet for M:SS" feedback. */
  const [quietSecs, setQuietSecs] = useState(0)

  // Auto-update (issue #4). `tAutoUpdateCheck` starts `null` (= "settings
  // not loaded yet") so the periodic-check effect below never fires a
  // network request before knowing whether the user disabled it — it only
  // runs on an explicit `true`. `updateRef` holds the plugin's Update
  // handle (the thing that can download/install); `updateAvailable` is the
  // render-facing projection of it.
  const [tAutoUpdateCheck, setTAutoUpdateCheck] = useState<boolean | null>(null)
  const [appVersion, setAppVersion] = useState('')
  const [updateAvailable, setUpdateAvailable] = useState<{ version: string; canInstall: boolean } | null>(null)
  const [updateInstalling, setUpdateInstalling] = useState(false)
  const [updateCheckStatus, setUpdateCheckStatus] = useState<'idle' | 'checking' | 'upToDate' | 'error'>('idle')
  const updateRef = useRef<Update | null>(null)

  // --- ⌘K search palette + sidebar filter ---------------------------------
  //
  // `searchOpen` gates SearchPalette's mount in App.tsx. `pendingSeek` is a
  // one-shot "open this note, then seek to this position once its audio is
  // ready" request (see `requestSeek`'s docs below) — deliberately separate
  // from `selectedNoteId` because note *selection* is synchronous (an id
  // in the already-loaded `notes` list) while a note's `audioPath`
  // only becomes known once its `get_note` fetch resolves; NoteView applies
  // the pending seek itself once that's ready, via `clearPendingSeek`. Two
  // effects further down (once `selectedNoteId`/`view` are in scope)
  // invalidate a still-unapplied `pendingSeek` the instant it's no longer
  // for "the note currently on screen, still in the notes view" — without
  // that, a transcript hit whose target note the user wanders away from
  // before it's ever applied would stay armed and go off as a surprise
  // seek+autoplay whenever that note is later reselected normally.
  const [searchOpen, setSearchOpen] = useState(false)
  const [pendingSeek, setPendingSeek] = useState<{ noteId: string; seconds: number } | null>(null)

  const errorTimeout = useRef<ReturnType<typeof setTimeout>>(undefined)

  // Stable identity (only refs/setState in its closure) — required so that
  // startRec/togglePause/stopRec below, which all list it as a dependency,
  // can themselves have stable identities across renders (see their
  // `useCallback`s' docs for why that matters to RecordingView's memo).
  const reportError = useCallback((err: unknown) => {
    clearTimeout(errorTimeout.current)
    setLastErrorState(messageOf(err))
    errorTimeout.current = setTimeout(() => setLastErrorState(null), LAST_ERROR_TIMEOUT_MS)
  }, [])

  useEffect(() => () => clearTimeout(errorTimeout.current), [])

  const selectedNoteMeta = useMemo(
    () => (selectedId === null ? null : (notes.find(note => note.id === selectedId) ?? null)),
    [notes, selectedId],
  )
  const selectedNoteId = selectedNoteMeta?.id ?? null
  // What a callback that resolves later reads, so it acts on the list and
  // the selection as they are then, not as they were when it started.
  const notesRef = useRef(notes)
  notesRef.current = notes
  const selectedNoteIdRef = useRef(selectedNoteId)
  selectedNoteIdRef.current = selectedNoteId

  useEffect(() => {
    let cancelled = false
    if (!selectedNoteId) {
      setSelectedNoteStorage(null)
      return
    }
    ipc.noteStorageStats(selectedNoteId)
      .then(stats => {
        if (!cancelled) setSelectedNoteStorage(stats)
      })
      .catch(error => {
        if (!cancelled) reportError(error)
      })
    return () => {
      cancelled = true
    }
  }, [reportError, selectedNoteId])

  /**
   * The selected note's transcript/summary/markdown/audio-path (LRU-cached),
   * summarization lifecycle, and ask-your-notes session state — see
   * `useNoteDetail`'s own docs for why this extraction exists and why
   * `selectedNoteId`/`reportError`/`refreshNotes` are threaded in rather
   * than this hook reaching for shared context.
   */
  const refreshNotes = useCallback(() => {
    ipc.listNotes().then(setNotes).catch(reportError)
  }, [reportError])

  /**
   * Saved voice profiles (issue #22), for Settings' management list.
   * Loaded lazily by `refreshVoiceProfiles` (startup, plus after any
   * rename or delete that can change the list) — a listing failure is
   * only ever a missing convenience, so it logs rather than surfacing.
   */
  const [voiceProfiles, setVoiceProfiles] = useState<VoiceProfile[]>([])
  const refreshVoiceProfiles = useCallback(() => {
    ipc
      .listVoiceProfiles()
      .then(setVoiceProfiles)
      .catch(err => console.warn('voice profile listing failed:', err))
  }, [])

  const deleteVoiceProfile = useCallback(
    (name: string) => {
      ipc
        .deleteVoiceProfile(name)
        .then(() => refreshVoiceProfiles())
        .catch(reportError)
    },
    [refreshVoiceProfiles, reportError],
  )

  const noteDetail = useNoteDetail({ selectedNoteId, reportError, refreshNotes })
  const { invalidateNoteCache, reloadNote, pruneNoteDetail } = noteDetail

  /**
   * Applies a list that no longer holds some notes. A selected note that is
   * still there stays selected. One that is gone hands the selection to the
   * note now at its old position (the next note), or the last one.
   */
  const applyNotesAfterRemoval = useCallback((freshNotes: NoteMeta[]) => {
    const selected = selectedNoteIdRef.current
    const oldIndex = notesRef.current.findIndex(note => note.id === selected)
    setNotes(freshNotes)
    if (selected === null || freshNotes.some(note => note.id === selected)) return
    setSelectedId(freshNotes[Math.min(Math.max(oldIndex, 0), freshNotes.length - 1)]?.id ?? null)
  }, [])

  // Invalidates a still-pending seek the instant it's no longer for the
  // note currently on screen — covers every way the selection can change
  // (`selectNoteById`, the search palette's own `requestSeek`,
  // `stopRec`/`deleteNote`'s adjustments, ...) from one place, rather
  // than threading a "clear pendingSeek if it doesn't match" check through
  // each of those individually. `requestSeek` itself is not a special case
  // here: it sets the selection and `pendingSeek` together in the same synchronous
  // call, so by the time this effect runs after that render, `selectedNoteId`
  // already equals the fresh `pendingSeek.noteId` and nothing is cleared.
  // The functional update returns `prev` itself (same reference) when
  // nothing needs to change, which is a documented React bail-out — safe to
  // run on every `selectedNoteId` change without an extra re-render when
  // there's nothing to invalidate.
  useEffect(() => {
    setPendingSeek(prev => (prev && prev.noteId !== selectedNoteId ? null : prev))
  }, [selectedNoteId])

  // Invalidates a still-pending seek the instant the user navigates away
  // from the notes view entirely (Settings, or back to a live recording) —
  // even if the target note's `sel` never actually changes underneath it
  // (NoteView, and the effect that applies `pendingSeek`, aren't mounted at
  // all outside the notes view — see App.tsx). Without this, going to
  // Settings and back to Notes on the very note a stale `pendingSeek`
  // targets would apply it the moment NoteView remounts, even though the
  // user never touched search again.
  useEffect(() => {
    if (view !== 'notes') setPendingSeek(null)
  }, [view])

  /**
   * Selects a note: what the sidebar rows, the ⌘K search palette, and
   * `requestSeek` below use. A no-op for the selection if `id` isn't in the
   * current list. Also navigates to the notes view: every caller is a "show
   * me this note" gesture, and without this a note picked from the sidebar
   * (or a search hit) while Settings is open would change the selection
   * invisibly behind the Settings pane.
   */
  const selectNoteById = useCallback((id: string) => {
    if (notesRef.current.some(note => note.id === id)) setSelectedId(id)
    setView('notes')
  }, [])

  const openSearch = useCallback(() => setSearchOpen(true), [])
  const closeSearch = useCallback(() => setSearchOpen(false), [])

  /**
   * ⌘K palette "open this transcript hit" action: selects the hit's note
   * (by id — see `selectNoteById`) and records the timestamp to seek to
   * once that note's audio is actually loaded — see `pendingSeek`'s docs
   * above.
   */
  const requestSeek = useCallback(
    (noteId: string, seconds: number) => {
      selectNoteById(noteId)
      setPendingSeek({ noteId, seconds })
    },
    [selectNoteById],
  )

  /**
   * Clears `pendingSeek` once NoteView has actually applied it — the *only*
   * path that fires this is a successful apply (matching note, audio
   * ready); NoteView never calls it for a mismatch, since there's nothing
   * to signal in that case. A pending seek that never gets applied at all
   * (the target note is abandoned before its audio loads, or the user
   * leaves the notes view) is invalidated separately, by the two effects
   * above `selectedNoteId`/`view` react to — not by this function.
   * `useCallback` with no deps — a permanently stable identity so it can be
   * handed to NoteView without defeating memoization.
   */
  const clearPendingSeek = useCallback(() => setPendingSeek(null), [])

  /**
   * Thin passthrough to `ipc.searchNotes` — exposed here (rather than
   * SearchPalette calling `ipc/commands` directly) so every backend call in
   * the app funnels through this hook, and so SearchPalette can be tested
   * with a plain injected function instead of mocking the IPC bridge.
   * `useCallback` with no deps — permanently stable.
   */
  const searchNotes = useCallback((query: string) => ipc.searchNotes(query), [])

  /**
   * Header pencil → inline-edit commit: renames on disk, refreshes the notes
   * list, and (if still selected) reloads this note's transcript with its
   * fresh title.
   */
  const renameNote = useCallback(
    (id: string, title: string) => {
      ipc
        .renameNote(id, title)
        .then(() => ipc.listNotes())
        .then(freshNotes => {
          setNotes(freshNotes)
          reloadNote(id)
        })
        .catch(reportError)
    },
    [reloadNote, reportError],
  )

  const setNotePinned = useCallback(
    (id: string, pinned: boolean) => {
      ipc
        .setNotePinned(id, pinned)
        .then(updated => {
          setNotes(current => current.map(note => note.id === id ? mergeNoteUpdate(note, updated) : note))
          invalidateNoteCache(id)
        })
        .catch(reportError)
    },
    [invalidateNoteCache, reportError],
  )

  const addNoteMarker = useCallback(
    async (id: string, seconds: number, label: string) => {
      try {
        const updated = await ipc.addNoteMarker(id, seconds, label)
        setNotes(current => current.map(note => note.id === id ? mergeNoteUpdate(note, updated) : note))
        reloadNote(id)
      } catch (error) {
        reportError(error)
        throw error
      }
    },
    [reloadNote, reportError],
  )

  const updateNoteMarker = useCallback(
    async (id: string, index: number, label: string) => {
      try {
        const updated = await ipc.updateNoteMarker(id, index, label)
        setNotes(current => current.map(note => note.id === id ? mergeNoteUpdate(note, updated) : note))
        reloadNote(id)
      } catch (error) {
        reportError(error)
        throw error
      }
    },
    [reloadNote, reportError],
  )

  const deleteNoteMarker = useCallback(
    async (id: string, index: number) => {
      try {
        const updated = await ipc.deleteNoteMarker(id, index)
        setNotes(current => current.map(note => note.id === id ? mergeNoteUpdate(note, updated) : note))
        reloadNote(id)
      } catch (error) {
        reportError(error)
        throw error
      }
    },
    [reloadNote, reportError],
  )

  const renameSpeaker = useCallback(
    (id: string, from: string, to: string) => {
      ipc
        .renameSpeaker(id, from, to)
        .then(() => {
          reloadNote(id)
          // Issue #22: the rename may have saved/refined a voice profile
          // and answered a suggestion — refresh both views of that state.
          refreshNotes()
          refreshVoiceProfiles()
        })
        .catch(reportError)
    },
    [refreshNotes, refreshVoiceProfiles, reloadNote, reportError],
  )

  /**
   * Dismisses one "Looks like …?" name suggestion (issue #22). The backend
   * returns the updated meta; a full list refresh keeps `hasSummary` and
   * ordering authoritative, same as the rename path above.
   */
  const dismissSpeakerSuggestion = useCallback(
    (id: string, label: string) => {
      ipc
        .dismissSpeakerSuggestion(id, label)
        .then(() => refreshNotes())
        .catch(reportError)
    },
    [refreshNotes, reportError],
  )

  /** Runs one speaker reassignment and resolves to the undo token `undoSpeakerMerge` takes. */
  const reassignSpeaker = useCallback(
    async (id: string, run: () => Promise<SpeakerMergeResult>): Promise<SpeakerMergeUndo> => {
      try {
        const result = await run()
        setNotes(current => current.map(note => note.id === id ? mergeNoteUpdate(note, result.meta) : note))
        reloadNote(id)
        return result.undo
      } catch (error) {
        reportError(error)
        throw error
      }
    },
    [reloadNote, reportError],
  )

  const mergeSpeakers = useCallback(
    (id: string, from: string, into: string) => reassignSpeaker(id, () => ipc.mergeSpeakers(id, from, into)),
    [reassignSpeaker],
  )

  /** "Mark these turns as unknown" (issue #49). */
  const markSpeakerUnknown = useCallback(
    (id: string, speaker: string) => reassignSpeaker(id, () => ipc.markSpeakerUnknown(id, speaker)),
    [reassignSpeaker],
  )

  /** Gives the note's unknown turns to `to`, a speaker it has or a new name (issue #49). */
  const assignUnknownTurns = useCallback(
    (id: string, to: string) => reassignSpeaker(id, () => ipc.assignUnknownTurns(id, to)),
    [reassignSpeaker],
  )

  const undoSpeakerMerge = useCallback(
    async (id: string, undo: SpeakerMergeUndo) => {
      try {
        const result = await ipc.undoSpeakerMerge(id, undo)
        setNotes(current => current.map(note => note.id === id ? mergeNoteUpdate(note, result.meta) : note))
        reloadNote(id)
      } catch (error) {
        reportError(error)
        throw error
      }
    },
    [reloadNote, reportError],
  )

  /**
   * Deletes on disk, refreshes the notes list, and moves a selection that
   * was on the deleted note to the next one (see `applyNotesAfterRemoval`).
   */
  const deleteNote = useCallback(
    (id: string) => {
      ipc
        .deleteNote(id)
        .then(undo => {
          setDeletedNoteUndo([undo])
          setLibraryNotice(null)
          invalidateNoteCache(id)
          // The note is gone on disk — its summarization/ask lifecycle
          // state (`summaryStatus`/`summaryError`/`askStatusMap`/
          // `askHistoryMap`) would otherwise sit around in memory for the
          // rest of the session with nothing left to ever clear it.
          pruneNoteDetail(id)
          return ipc.listNotes()
        })
        .then(applyNotesAfterRemoval)
        .catch(reportError)
    },
    [applyNotesAfterRemoval, invalidateNoteCache, pruneNoteDetail, reportError],
  )

  const deleteNotes = useCallback(
    async (ids: string[]) => {
      try {
        const undo = await ipc.deleteNotes(ids)
        setDeletedNoteUndo(undo)
        setLibraryNotice(null)
        for (const id of ids) {
          invalidateNoteCache(id)
          pruneNoteDetail(id)
        }
        applyNotesAfterRemoval(await ipc.listNotes())
      } catch (error) {
        reportError(error)
        throw error
      }
    },
    [applyNotesAfterRemoval, invalidateNoteCache, pruneNoteDetail, reportError],
  )

  const undoDeletedNotes = useCallback(async () => {
    if (!deletedNoteUndo) return
    try {
      const restored = await ipc.restoreNotes(deletedNoteUndo)
      const freshNotes = await ipc.listNotes()
      setNotes(freshNotes)
      const restoredId = restored[0]?.id
      if (restoredId) setSelectedId(freshNotes.some(note => note.id === restoredId) ? restoredId : (freshNotes[0]?.id ?? null))
      setDeletedNoteUndo(null)
      setLibraryNotice(`${restored.length === 1 ? 'Note' : `${restored.length} notes`} restored.`)
    } catch (error) {
      reportError(error)
      throw error
    }
  }, [deletedNoteUndo, reportError])

  const exportNotes = useCallback(async (ids: string[]) => {
    try {
      await ipc.exportNotes(ids)
      setLibraryNotice(`${ids.length === 1 ? 'Note' : `${ids.length} notes`} exported to Finder.`)
    } catch (error) {
      reportError(error)
      throw error
    }
  }, [reportError])

  const exportDiagnostics = useCallback(async () => {
    try {
      await ipc.exportDiagnostics()
      setLibraryNotice('Privacy-safe diagnostics exported to Finder.')
    } catch (error) {
      reportError(error)
      throw error
    }
  }, [reportError])

  /**
   * Settings → Storage "Change…": presents the native folder picker (the
   * dialog plugin), then asks the backend to move the whole library there.
   * The backend rejects a move while a recording is active or when the
   * destination already contains a `notes` folder — those surface through
   * the normal error banner. A cancelled picker is a plain no-op.
   */
  const changeLibraryFolder = useCallback(async () => {
    if (movingLibrary) return
    try {
      const { open } = await import('@tauri-apps/plugin-dialog')
      // Starting at the current library folder lets the picker double as
      // "show me where it lives now" before choosing somewhere else.
      const picked = await open({
        directory: true,
        multiple: false,
        title: 'Choose a folder for your Minute library',
        defaultPath: libraryInfo?.path,
      })
      if (typeof picked !== 'string') return
      setMovingLibrary(true)
      const info = await ipc.moveLibrary(picked)
      setLibraryInfo(info)
      setStorage(await ipc.storageStats())
      setLibraryNotice('Library moved. Your notes now live in the new folder.')
    } catch (error) {
      reportError(error)
    } finally {
      setMovingLibrary(false)
    }
  }, [movingLibrary, libraryInfo, reportError])

  const deleteSelectedNoteAudio = useCallback(async () => {
    const id = selectedNoteId
    if (!id) return
    try {
      const updated = await ipc.deleteNoteAudio(id)
      setNotes(current => current.map(note => note.id === updated.id ? mergeNoteUpdate(note, updated) : note))
      reloadNote(id)
      const stats = await ipc.noteStorageStats(id)
      if (selectedNoteIdRef.current === id) setSelectedNoteStorage(stats)
      setLibraryNotice('Original audio removed. Transcript and notes were kept.')
    } catch (error) {
      reportError(error)
      throw error
    }
  }, [reloadNote, reportError, selectedNoteId])

  /**
   * Markdown card "Reveal in Finder" → reveals the note's audio.wav (or its
   * folder) in Finder. `useCallback` (deps: `reportError` only) — closes
   * over nothing else, so this has a permanently stable identity; passed
   * straight through to NoteView as `onReveal`.
   */
  const revealNote = useCallback(
    (id: string) => {
      ipc.revealNote(id).catch(reportError)
    },
    [reportError],
  )

  // Model catalog, downloads, and the transcription-model selection are
  // split into their own hook — see useModelManager.ts. It also re-gates
  // `view` back to 'onboarding' if the last installed STT model gets
  // deleted, and reassigns `sttModel` off a now-uninstalled pick.
  const modelManager = useModelManager({ view, setView, loaded })

  // Initial load: models, notes, hardware, recommendation, and storage stats
  // all come from the backend in one shot. Until this resolves, `view`
  // stays 'loading' — App.tsx renders nothing but a spinner for that state.
  useEffect(() => {
    let cancelled = false
    Promise.all([
      ipc.listModels(),
      ipc.listNotes(),
      ipc.hardwareInfo(),
      ipc.recommendedModels(),
      ipc.storageStats(),
      ipc.getSettings(),
      ipc.sysAudioStatus(),
      ipc.libraryInfo(),
    ])
      .then(
        ([loadedModels, loadedNotes, loadedHardware, loadedRecommendation, loadedStorage, loadedSettings, loadedSysAudioStatus, loadedLibraryInfo]) => {
          if (cancelled) return
          modelManager.applyInitialLoad(loadedModels, loadedRecommendation, loadedSettings)
          setNotes(loadedNotes)
          setSelectedId(loadedNotes[0]?.id ?? null)
          setHardware(loadedHardware)
          setStorage(loadedStorage)
          // Same defensive `?? null` as sys-audio below: a harness that
          // doesn't stub `library_info` resolves it to `null`.
          setLibraryInfo(loadedLibraryInfo ?? null)
          setTDel(loadedSettings.deleteAudioAfter30d)
          // Defensive `??` — a harness whose `get_settings` stub predates
          // this field resolves it to `undefined`.
          setTCompressAudioAfterDays(loadedSettings.compressAudioAfterDays ?? null)
          setTMeetingDetection(loadedSettings.meetingDetection)
          setTCaptureSystemAudio(loadedSettings.captureSystemAudio)
          // Defensive `??` — a harness whose `get_settings` stub predates
          // these fields resolves them to `undefined`.
          setTSummaryStyle(loadedSettings.summaryStyle ?? 'standard')
          setTLlmContextTokens(loadedSettings.llmContextTokens ?? null)
          setTSummaryInstructions(loadedSettings.summaryInstructions ?? '')
          setTAppearance(loadedSettings.appearance ?? 'modern')
          setTNoteFont(loadedSettings.noteFont ?? 'sans')
          setTAutoUpdateCheck(loadedSettings.autoUpdateCheck ?? true)
          setTDetectSpeakers(loadedSettings.detectSpeakers ?? false)
          setTAutoStopRecording(loadedSettings.autoStopRecording ?? true)
          setTSpeakerProfiles(loadedSettings.speakerProfiles ?? false)
          setTAutoApplySpeakerNames(loadedSettings.autoApplySpeakerNames ?? true)
          setTObsidian({ ...DEFAULT_OBSIDIAN_SETTINGS, ...loadedSettings.obsidian })
          setTMeetingPolicies({ ...ASK_FOR_EVERY_APP, ...loadedSettings.meetingPolicies })
          // Defensive `?.` — a mock/harness that doesn't stub `sys_audio_status`
          // at all (e.g. a test fixture with only a `default: return null`
          // fallback) resolves this to `null`/`undefined` rather than a real
          // `SysAudioStatus`; falling back to `'unsupported'` is honest either
          // way (the toggle simply shows as unavailable) rather than crashing.
          setSysAudioAvailability(loadedSysAudioStatus?.availability ?? 'unsupported')
          const hasInstalledStt = loadedModels.some(m => m.kind === 'stt' && m.state === 'installed')
          setView(hasInstalledStt ? 'notes' : 'onboarding')
          setLoaded(true)
        },
      )
      .catch(err => {
        if (cancelled) return
        reportError(err)
        // Nothing usable came back — fall through to the (empty) notes
        // view rather than stranding the app on the loading spinner.
        setView('notes')
        setLoaded(true)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Subscribed unconditionally (not gated on `view === 'recording'`) so
  // there's no mount-timing race against `start_recording`'s response —
  // every handler below filters on `activeNoteId` instead. useTauriEvent
  // refreshes its callback closure on every render, so referencing
  // `activeNoteId` directly here always sees its latest value without a
  // manual ref.
  useTauriEvent(
    onRecordingState,
    payload => {
      if (payload.noteId !== activeNoteId) return
      if (payload.state === 'stopped') {
        setAutoStopSeconds(null)
        // A stop this frontend didn't initiate — the auto-stop countdown
        // expiring (issue #9). Run the same post-stop transition the Stop
        // button drives, so the view doesn't stay stuck on a recording
        // that no longer exists. `stopping` gates out the ordinary case
        // where our own `stopRec` call produced this event.
        if (!stopping) {
          setStopping(true)
          setProcessingFailure(null)
          finishStop(payload.noteId)
        }
        return
      }
      setRecElapsed(payload.elapsed)
      setPaused(payload.state === 'paused')
      setSystemAudioActive(payload.systemAudioActive)
      setMicrophoneName(payload.microphoneName || 'Default microphone')
      setRecOrigin(payload.origin ?? MANUAL_ORIGIN)
      setQuietSecs(payload.quietSecs ?? 0)
      const nextHealth = nextCaptureHealth(captureHealthTracker.current, payload)
      captureHealthTracker.current = nextHealth.tracker
      setCaptureHealth(nextHealth.health)
    },
    [],
  )

  // Auto-stop countdown (issue #9) — `pending` keeps the banner's seconds
  // fresh, `cancelled` (audio came back, "Keep recording", pause) clears it.
  useTauriEvent(
    onAutoStopState,
    payload => {
      if (payload.noteId !== activeNoteId) return
      setAutoStopSeconds(payload.state === 'pending' ? payload.secondsRemaining : null)
    },
    [],
  )

  useTauriEvent(
    onTranscriptSegment,
    payload => {
      if (payload.noteId !== activeNoteId) return
      setLiveSegmentsRaw(prev => [...prev, payload])
    },
    [],
  )

  useTauriEvent(
    onSttStatus,
    payload => {
      if (payload.noteId !== activeNoteId) return
      setSttStatus(payload.state)
      setSttError(payload.error)
      setSttStatusNoteId(payload.noteId)
      if (payload.state === 'finalizing') {
        setProcessingStage(stage => stage === 'saving' ? 'finalizing' : stage)
      }
    },
    [],
  )

  const today = useToday()
  const sidebarNotes = useMemo(() => notesToSidebarItems(notes, today), [notes, today])

  const statsLine = useMemo(() => {
    const totalBytes = storage ? storage.modelsBytes + storage.audioBytes + storage.notesBytes : 0
    return `${notes.length} notes · ${formatBytes(totalBytes)}`
  }, [notes, storage])

  const liveSegments = useMemo(() => groupLiveSegments(liveSegmentsRaw), [liveSegmentsRaw])

  const sttModelDisplayName = useMemo(
    () => modelDisplayName(modelManager.models, modelManager.sttModel),
    [modelManager.models, modelManager.sttModel],
  )

  const llmModelDisplayName = useMemo(
    () => modelDisplayName(modelManager.models, modelManager.llmModel ?? ''),
    [modelManager.models, modelManager.llmModel],
  )

  /** Whether the currently selected summary model is actually installed — what the Summary section's empty state (a "Generate summary" button vs. a "download a model" prompt) branches on. */
  const llmInstalled = useMemo(
    () => modelManager.llmModel !== null && modelManager.models.some(m => m.kind === 'llm' && m.id === modelManager.llmModel && m.state === 'installed'),
    [modelManager.models, modelManager.llmModel],
  )

  /** Refreshes selectable inputs without opening a stream. The previous
   * selection survives when it is still connected; otherwise we fall back
   * to the current macOS default, then the first enumerated input.
   *
   * Only a cold refresh — no successful enumeration to show yet — flips the
   * sheet into its loading state. Later opens keep the previous device list
   * (and an enabled Start button) on screen while the re-check runs in the
   * background; before this, every reopen disabled Start for the length of
   * a device-enumeration IPC round trip and silently ate clicks (issue #23). */
  const refreshPreflightMicrophones = useCallback(() => {
    const seq = ++preflightRefreshSeqRef.current
    const superseded = () => seq !== preflightRefreshSeqRef.current
    const cold = !preflightMicrophonesLoadedRef.current
    if (cold) setPreflightMicrophoneLoading(true)
    return ipc
      .audioInputStatus()
      .then(status => {
        if (superseded()) return
        preflightMicrophonesLoadedRef.current = true
        const devices = status?.devices ?? []
        setPreflightMicrophonePermission(status?.permission ?? 'unknown')
        setPreflightMicrophoneDevices(devices)
        setSelectedPreflightMicrophoneId(previous =>
          devices.some(device => device.id === previous)
            ? previous
            : status?.defaultDeviceId ?? devices[0]?.id ?? null,
        )
      })
      .catch(error => {
        if (superseded()) return
        // The stale list is gone too, so the next refresh is cold again.
        preflightMicrophonesLoadedRef.current = false
        setPreflightMicrophonePermission('unknown')
        setPreflightMicrophoneDevices([])
        reportError(error)
      })
      .finally(() => {
        // A superseded cold call leaves the loading state to the newer call.
        if (cold && !superseded()) setPreflightMicrophoneLoading(false)
      })
  }, [reportError])

  /** Requests access only after the user explicitly chooses the preflight
   * action. This keeps the macOS permission prompt contextual and lets the
   * same sheet explain a denial without attempting a broken recording. */
  const requestMicrophonePermission = useCallback(() => {
    if (requestingMicrophonePermission) return
    setRequestingMicrophonePermission(true)
    void ipc
      .requestMicrophonePermission()
      .then(permission => {
        setPreflightMicrophonePermission(permission)
        return refreshPreflightMicrophones()
      })
      .catch(reportError)
      .finally(() => setRequestingMicrophonePermission(false))
  }, [refreshPreflightMicrophones, reportError, requestingMicrophonePermission])

  /** Opens the preparation sheet immediately, then refreshes the real
   * microphones without blocking that entrance. Devices can change while
   * Minute is open, so this check happens per opening rather than only once
   * during app boot. */
  const openRecordingPreflight = useCallback(() => {
    setRecordingPreflightOpen(true)
    void refreshPreflightMicrophones()
  }, [refreshPreflightMicrophones])

  const closeRecordingPreflight = useCallback(() => {
    if (recordingStartInFlight.current) return
    setRecordingPreflightOpen(false)
  }, [])

  /**
   * Starts a new recording with the currently selected STT model.
   * The preflight's system-audio choice is passed explicitly, so clicking
   * Start immediately after flipping the persisted setting cannot race the
   * backend's settings read. A ref closes the sub-render gap where two
   * rapid clicks could otherwise issue two start commands.
   */
  const beginRecording = useCallback((origin: RecordingOrigin, title: string | null = null) => {
    if (recordingStartInFlight.current) return
    recordingStartInFlight.current = true
    setRecordingStarting(true)
    const includeSystemAudio = tCaptureSystemAudio && sysAudioAvailability === 'ready'
    const selectedMicrophone = preflightMicrophoneDevices.find(
      device => device.id === selectedPreflightMicrophoneId,
    )
    ipc
      .startRecording(
        modelManager.sttModel,
        includeSystemAudio,
        selectedPreflightMicrophoneId,
        origin,
        title,
      )
      .then(noteId => {
        setActiveNoteId(noteId)
        setLiveSegmentsRaw([])
        setRecElapsed(0)
        setQuietSecs(0)
        setPaused(false)
        setSttStatus('idle')
        setSttError(null)
        setSttStatusNoteId(null)
        captureHealthTracker.current = INITIAL_CAPTURE_HEALTH_TRACKER
        setCaptureHealth('checking')
        setProcessingStage('idle')
        setProcessingFailure(null)
        // The very first `recording-state` event (emitted synchronously by
        // `start_recording` itself before this call even resolves) reconciles
        // this to the real, backend-confirmed value almost immediately —
        // `false` here is just the safe starting point for the instant
        // between "we have a note id" and that event arriving.
        setSystemAudioActive(false)
        setMicrophoneName(selectedMicrophone?.name ?? 'Default microphone')
        setRecOrigin(origin)
        setRecordingTitle(title ?? 'New recording')
        setRecordingMarkers([])
        setRecordingPreflightOpen(false)
        // A recording the user did not ask for must not take the window
        // away from what they are doing (an unsaved draft in Settings, a
        // note they are reading). The sidebar shows the way to it.
        if (origin.kind !== 'automatic') setView('recording')
      })
      .catch(error => {
        reportError(error)
        if (recordingPreflightOpen) void refreshPreflightMicrophones()
      })
      .finally(() => {
        recordingStartInFlight.current = false
        setRecordingStarting(false)
      })
  }, [
    modelManager.sttModel,
    preflightMicrophoneDevices,
    recordingPreflightOpen,
    refreshPreflightMicrophones,
    reportError,
    selectedPreflightMicrophoneId,
    sysAudioAvailability,
    tCaptureSystemAudio,
  ])

  const startRec = useCallback(
    (title: string | null = null) => beginRecording(MANUAL_ORIGIN, title),
    [beginRecording],
  )

  /**
   * The meeting-popup's "Start recording" click (`popup::popup_start`'s
   * `meeting-popup-start` event) — see that command's docs (src-tauri/src/
   * popup.rs) for why the backend deliberately doesn't call
   * `start_recording` itself and emits this plain event instead: `startRec`
   * above is the *only* place the main window's `view` actually navigates
   * to `'recording'` (it's driven by `ipc.startRecording(...)`'s own
   * `.then`, not by listening for a `recording-state` event — that event
   * only ever updates an already-showing recording view's elapsed/paused
   * fields), so reusing it here — rather than duplicating a second,
   * lower-level recording-start path — is both the least code and the only
   * way this actually navigates anywhere.
   *
   * Mirrors `useModelManager`'s own `hasInstalledStt` re-gate check (same
   * `models.some(...)` shape) to decide whether there's actually a
   * transcription model to record with: `start_recording` itself has no
   * such guard (it happily records with no live transcript if the model
   * isn't installed — see `audio::spawn_stt_worker_if_model_installed`), so
   * this is the one place that check needs to be re-applied before calling
   * `startRec` from the popup path specifically. If none is installed, this
   * sends the user to onboarding with an honest message instead of quietly
   * starting an untranscribed recording.
   *
   * Two guards before any of that: `activeNoteId !== null` (Minute is
   * already recording) is a silent no-op rather than calling `startRec` —
   * `start_recording` would just reject with "a recording is already in
   * progress" server-side, which would only ever surface here as a
   * confusing toast for something the user didn't ask for from this event
   * in the first place; `DetectorCore` already suppresses showing a *new*
   * prompt while Minute is recording, so in practice this guards a rare
   * edge case (e.g. a recording started some other way while an
   * already-shown popup from just before it started is still up) rather
   * than the expected path. `view === 'onboarding'` is also a silent no-op
   * — meeting detection has no live detector thread (and Task 3 hasn't yet
   * added an onboarding-time opt-in row) while onboarding is showing today,
   * so this isn't reachable yet either, but guarding it now means it won't
   * fight the onboarding flow the moment Task 3 makes it reachable.
   */
  useTauriEvent(
    onMeetingPopupStart,
    payload => {
      if (activeNoteId !== null || view === 'onboarding') return
      const hasInstalledStt = modelManager.models.some(m => m.kind === 'stt' && m.state === 'installed')
      if (hasInstalledStt) {
        beginRecording(payload?.origin ?? MANUAL_ORIGIN)
      } else {
        setView('onboarding')
        reportError('Install a transcription model in onboarding before Minute can start recording.')
      }
    },
    // Subscribed once. A re-subscribe leaves a gap in which a start is lost,
    // and the handler already reads the latest state on every event.
    [],
  )

  /**
   * Flips `paused` optimistically, then asks the backend to actually
   * pause/resume. The next `recording-state` tick (at most ~1s away, or
   * immediate — `pause_recording`/`resume_recording` themselves emit one
   * synchronously) reconciles it either way, so a failed call just needs to
   * be reported, not manually rolled back. Re-entrant calls (a fast
   * double-click) while the previous pause/resume call is still in flight
   * are ignored outright via `pauseInFlight` — without this, a rapid
   * double-call would fire pause_recording *and* resume_recording back to
   * back with no ordering guarantee between their responses.
   *
   * `useCallback` (deps: `paused`, `reportError`) — RecordingView is
   * `React.memo`'d and receives this directly as a prop; without a stable
   * identity across renders that don't change `paused` itself, a plain
   * function literal here would be recreated on every `useAppState` render
   * (e.g. the 1Hz `recording-state` tick touching unrelated state) and
   * defeat that memo every time.
   */
  const togglePause = useCallback(() => {
    if (pauseInFlight.current) return
    pauseInFlight.current = true
    const nextPaused = !paused
    setPaused(nextPaused)
    const action = nextPaused ? ipc.pauseRecording() : ipc.resumeRecording()
    action.catch(reportError).finally(() => {
      pauseInFlight.current = false
    })
  }, [paused, reportError])

  /** Persists the active note's working title through the same rename command
   * used by finalized notes. The promise lets the inline editor show a real
   * saving state and keep the old title if the write fails. */
  const renameActiveRecording = useCallback(
    async (title: string) => {
      if (activeNoteId === null) throw new Error('no active recording')
      try {
        const updated = await ipc.renameNote(activeNoteId, title)
        setRecordingTitle(updated.title)
      } catch (error) {
        reportError(error)
        throw error
      }
    },
    [activeNoteId, reportError],
  )

  const addRecordingMarker = useCallback(
    async (label: string) => {
      if (activeNoteId === null) throw new Error('no active recording')
      try {
        const updated = await ipc.addNoteMarker(activeNoteId, recElapsed, label)
        setRecordingMarkers(updated.markers ?? [])
      } catch (error) {
        reportError(error)
        throw error
      }
    },
    [activeNoteId, recElapsed, reportError],
  )

  /**
   * Stops the active recording: sets `stopping` (RecordingView disables its
   * controls off this) until the backend finishes finalizing, then
   * refreshes the note list + storage stats, selects the newly finalized
   * note, and returns to the notes view. `sttStatus`/`sttError`/
   * `sttStatusNoteId` are reset to idle *after* `stop_recording` resolves
   * (not before, and not left alone) — safe because the backend's
   * `stop_recording` command joins the stt worker thread before returning,
   * so the transcript is already complete and no further stt-status event
   * for this note will ever arrive; resetting here is what actually clears
   * a "Finalizing transcript…" pill NoteView would otherwise show forever
   * (nothing else ever moves `sttStatus` off `'finalizing'`).
   *
   * The `listNotes`/`storageStats` refresh is handled as its own inner
   * `.catch` + `.finally` — separate from `stop_recording`'s own outer
   * `.catch` below — precisely so that if `stop_recording` itself
   * *succeeds* but this follow-up refresh rejects (backend hiccup reading
   * the list back), the view still finishes leaving 'recording': `notes`/
   * `storage` stay whatever they were before (stale, but present — no
   * point discarding a known-good list for a failed refetch), the error is
   * still reported, and every recording-lifecycle field still gets reset.
   * Without this split, that refresh's rejection would fall through to the
   * *outer* `.catch` (which only handles `stop_recording` itself failing)
   * and leave the view stuck on 'recording' forever despite the recording
   * having actually stopped successfully on the backend.
   *
   * `useCallback` (deps: `reportError` only — everything else referenced
   * is either a stable setter or read fresh off the async results, not off
   * render-time state) for the same stable-identity-for-RecordingView's-
   * memo reason as `togglePause`.
   */
  /**
   * The post-stop transition, shared by the Stop button's `stopRec` below
   * and the backend-initiated stop path (the auto-stop countdown expiring —
   * see the `recording-state` listener's `'stopped'` branch): refresh the
   * notes/storage lists, select the finalized note, and reset every piece
   * of live-recording state back to idle.
   */
  const finishStop = useCallback((stoppedNoteId: string) => {
    setProcessingStage('preparing')
    setLastRecordedNoteId(stoppedNoteId)
    // Returned so callers that must not release their own in-flight guards
    // early (restartWithSystemAudio's failure path) can chain on the full
    // transition, not just its kickoff.
    return Promise.all([ipc.listNotes(), ipc.storageStats()])
      .then(([freshNotes, freshStorage]) => {
        setNotes(freshNotes)
        setStorage(freshStorage)
        invalidateNoteCache(stoppedNoteId)
        setSelectedId(freshNotes.some(n => n.id === stoppedNoteId) ? stoppedNoteId : (freshNotes[0]?.id ?? null))
      })
      .catch(error => {
        setProcessingFailure({ stage: 'preparing', message: messageOf(error) })
        reportError(error)
      })
      .finally(() => {
        setView('notes')
        setActiveNoteId(null)
        setLiveSegmentsRaw([])
        setSttStatus('idle')
        setSttError(null)
        setSttStatusNoteId(null)
        setSystemAudioActive(false)
        setMicrophoneName('Default microphone')
        setRecordingTitle('New recording')
        setRecordingMarkers([])
        captureHealthTracker.current = INITIAL_CAPTURE_HEALTH_TRACKER
        setCaptureHealth('checking')
        setProcessingStage('idle')
        setStopping(false)
      })
  }, [reportError, invalidateNoteCache])

  const stopRec = useCallback(() => {
    setProcessingFailure(null)
    setStopping(true)
    setAutoStopSeconds(null)
    setProcessingStage('saving')
    ipc
      .stopRecording()
      .then(newNote => finishStop(newNote.id))
      .catch(err => {
        setStopping(false)
        setProcessingStage('idle')
        setProcessingFailure({ stage: 'saving', message: messageOf(err) })
        reportError(err)
      })
  }, [reportError, finishStop])

  /** "Keep recording" on the auto-stop banner — suppresses auto-stop for the rest of this recording; the backend confirms with a `cancelled` event. */
  const keepRecording = useCallback(() => {
    setAutoStopSeconds(null)
    ipc.dismissAutoStop().catch(reportError)
  }, [reportError])

  /**
   * Issue #26: audio sources are fixed once a recording starts (the writer
   * thread, echo-cancelled mic backend, and system-audio session are all
   * chosen inside `Recorder::start` — see src-tauri/src/audio.rs), so
   * "turn on system audio now" is really stop-and-restart: finalize the
   * current recording exactly like Stop & transcribe, then immediately
   * start a fresh one with system audio forced on. The meeting ends up as
   * two notes — RecordingView's confirm step says so before this runs.
   *
   * Failure shapes: a failed *stop* leaves the recording running and
   * surfaces like any Stop failure; a failed *restart* after a successful
   * stop lands on the notes view with the finalized note selected, exactly
   * where a plain Stop would have gone.
   */
  const restartWithSystemAudio = useCallback(() => {
    if (recordingStartInFlight.current) return
    recordingStartInFlight.current = true
    setProcessingFailure(null)
    setAutoStopSeconds(null)
    setStopping(true)
    setProcessingStage('saving')
    ipc
      .stopRecording()
      .then(stopped => {
        invalidateNoteCache(stopped.id)
        // finishStop's list/storage refresh, without its navigation away
        // from the recording view.
        Promise.all([ipc.listNotes(), ipc.storageStats()])
          .then(([freshNotes, freshStorage]) => {
            setNotes(freshNotes)
            setStorage(freshStorage)
          })
          .catch(reportError)
        return ipc
          .startRecording(modelManager.sttModel, true, selectedPreflightMicrophoneId, recOrigin, recordingTitle)
          .then(noteId => {
            setActiveNoteId(noteId)
            setLiveSegmentsRaw([])
            setRecElapsed(0)
            setQuietSecs(0)
            setPaused(false)
            setSttStatus('idle')
            setSttError(null)
            setSttStatusNoteId(null)
            captureHealthTracker.current = INITIAL_CAPTURE_HEALTH_TRACKER
            setCaptureHealth('checking')
            setProcessingStage('idle')
            // Reconciled by the first `recording-state` event — same safe
            // starting point as `startRec`'s.
            setSystemAudioActive(false)
            setRecOrigin(recOrigin)
            setRecordingMarkers([])
            setView('recording')
          })
          .catch(error => {
            reportError(error)
            // Returned so the outer `.finally` below can't release
            // `stopping`/`recordingStartInFlight` while the notes-view
            // transition is still in flight — that gap briefly re-enabled
            // Stop/Restart against a recording that no longer exists.
            return finishStop(stopped.id)
          })
      })
      .catch(error => {
        setProcessingStage('idle')
        setProcessingFailure({ stage: 'saving', message: messageOf(error) })
        reportError(error)
      })
      .finally(() => {
        recordingStartInFlight.current = false
        setStopping(false)
      })
  }, [finishStop, invalidateNoteCache, modelManager.sttModel, recOrigin, recordingTitle, reportError, selectedPreflightMicrophoneId])

  const retryProcessingFailure = useCallback(() => {
    if (processingFailure?.stage === 'saving') {
      stopRec()
      return
    }
    if (processingFailure?.stage !== 'preparing') return
    Promise.all([ipc.listNotes(), ipc.storageStats()])
      .then(([freshNotes, freshStorage]) => {
        setNotes(freshNotes)
        setStorage(freshStorage)
        setProcessingFailure(null)
      })
      .catch(reportError)
  }, [processingFailure, reportError, stopRec])

  const dismissProcessingFailure = useCallback(() => setProcessingFailure(null), [])

  // `useCallback` (stable identity, no deps beyond the setter) — passed
  // straight through to the memoized Sidebar/TitleBar as `onGoNotes`/
  // `onGoSettings`/`onReturnToRecording`; a fresh arrow here every render
  // would defeat those memos exactly like an unstable `startRec`/
  // `togglePause`/`stopRec` would defeat RecordingView's.
  // "All notes" also *deselects* (issue #24): before, it only switched
  // views, so from the notes view it visibly did nothing — the detail pane
  // just kept showing whatever note was already open.
  const goNotes = useCallback(() => {
    setView('notes')
    setSelectedId(null)
  }, [])
  // Settings' "Back to notes": the notes view as the user left it, with the
  // note they came from still open.
  const backToNotes = useCallback(() => setView('notes'), [])
  const goSettings = useCallback(() => setView('settings'), [])
  // The REC pill's "return to recording" action — navigating to Settings or
  // the notes list mid-recording is legitimate (goNotes/goSettings above
  // stay unguarded), so this is the persistent way back to the live view.
  const goRecording = useCallback(() => setView('recording'), [])

  const toggleDel = useCallback(() => {
    setTDel(next => {
      const flipped = !next
      ipc.setSettings({ deleteAudioAfter30d: flipped }).catch(reportError)
      return flipped
    })
  }, [reportError])

  /**
   * Settings screen's "Offer to record when a meeting starts" toggle —
   * identical optimistic-flip-then-persist shape as `toggleDel` above.
   * `set_settings` (lib.rs) live-applies this: it starts/stops the backend
   * detector thread synchronously off the very same call, so flipping this
   * on/off here takes effect immediately, not just on next launch.
   */
  const toggleMeetingDetection = useCallback(() => {
    setTMeetingDetection(next => {
      const flipped = !next
      ipc.setSettings({ meetingDetection: flipped }).catch(reportError)
      return flipped
    })
  }, [reportError])

  /**
   * Settings screen's "Capture system audio" toggle — identical optimistic-
   * flip-then-persist shape as `toggleMeetingDetection` above.
   * `SettingsView` is responsible for only ever wiring this to a click when
   * `sysAudioAvailability === 'ready'` (see that component's docs) — this
   * callback itself has no guard, same as `toggleDel`/`toggleMeetingDetection`
   * not guarding their own preconditions either; the backend
   * (`start_recording`) is the actual, final gate regardless of what's
   * persisted here (see `Settings.captureSystemAudio`'s docs).
   */
  const toggleCaptureSystemAudio = useCallback(() => {
    setTCaptureSystemAudio(next => {
      const flipped = !next
      ipc.setSettings({ captureSystemAudio: flipped }).catch(reportError)
      return flipped
    })
  }, [reportError])

  /**
   * Settings screen's "Detect speakers" toggle — optimistic-flip-then-
   * persist like the toggles above, with one addition: turning it *on* also
   * starts downloading whichever of the two diarization models isn't
   * installed yet (they're a pair — segmentation + voice embeddings, ~34 MB
   * total — and the backend's post-recording trigger stays a silent no-op
   * until both are on disk). Progress surfaces through the same
   * `downloads` map every other model download uses; turning the toggle
   * off never deletes the models (Settings' model rows own deletion).
   */
  const toggleDetectSpeakers = useCallback(() => {
    const flipped = !tDetectSpeakers
    setTDetectSpeakers(flipped)
    ipc.setSettings({ detectSpeakers: flipped }).catch(reportError)
    if (flipped) {
      for (const model of modelManager.models) {
        if (model.kind === 'diarization' && model.state === 'notInstalled') {
          modelManager.downloadModel(model.id)
        }
      }
    }
    // modelManager is a fresh object every render; depend on the two
    // stable-enough pieces actually used.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tDetectSpeakers, reportError, modelManager.models, modelManager.downloadModel])

  /**
   * Settings screen's "Auto-stop" toggle (issue #9) — same optimistic-
   * flip-then-persist shape as the toggles above. The recording ticker
   * reads the live setting every second, so flipping this mid-recording
   * takes effect immediately.
   */
  const toggleAutoStopRecording = useCallback(() => {
    setTAutoStopRecording(previous => {
      const flipped = !previous
      ipc.setSettings({ autoStopRecording: flipped }).catch(reportError)
      return flipped
    })
  }, [reportError])

  /**
   * Settings screen's "Remember named speakers" toggle (issue #22) — same
   * optimistic-flip-then-persist shape as the toggles above. Turning it
   * off keeps existing profiles on disk (the per-profile delete buttons
   * own removal); it only stops new saves and new suggestions.
   */
  const toggleSpeakerProfiles = useCallback(() => {
    setTSpeakerProfiles(previous => {
      const flipped = !previous
      ipc.setSettings({ speakerProfiles: flipped }).catch(reportError)
      return flipped
    })
  }, [reportError])

  /**
   * Settings screen's "Insert matched names automatically" toggle (issue
   * #32) — same optimistic-flip-then-persist shape. Off means confident
   * matches fall back to suggestion chips; nothing touches the transcript
   * on its own.
   */
  const toggleAutoApplySpeakerNames = useCallback(() => {
    setTAutoApplySpeakerNames(previous => {
      const flipped = !previous
      ipc.setSettings({ autoApplySpeakerNames: flipped }).catch(reportError)
      return flipped
    })
  }, [reportError])

  /**
   * Saves a partial Obsidian settings change (issue #47). The backend
   * rejects a vault path that is missing or not a folder, so this resolves
   * with that message (and leaves the shown settings alone) instead of
   * raising the global error banner. Resolves `null` on success.
   */
  const saveObsidianSettings = useCallback(async (patch: ObsidianPatch): Promise<string | null> => {
    try {
      const updated = await ipc.setSettings({ obsidian: patch })
      setTObsidian({ ...DEFAULT_OBSIDIAN_SETTINGS, ...updated.obsidian })
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }, [])

  /** Resolves `null` when `path` is an existing folder, else the reason. */
  const checkObsidianVault = useCallback(async (path: string): Promise<string | null> => {
    try {
      await ipc.checkObsidianVault(path)
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }, [])

  /** Changes one app's meeting policy: shown at once, saved in the background, and reset to the saved value if the save fails. */
  const setMeetingPolicy = useCallback((app: MeetingApp, policy: MeetingPolicy) => {
    setTMeetingPolicies(current => ({ ...current, [app]: policy }))
    ipc.setSettings({ meetingPolicy: { app, policy } })
      .then(updated => setTMeetingPolicies({ ...ASK_FOR_EVERY_APP, ...updated.meetingPolicies }))
      .catch(error => {
        reportError(error)
        ipc.getSettings()
          .then(saved => setTMeetingPolicies({ ...ASK_FOR_EVERY_APP, ...saved.meetingPolicies }))
          .catch(reportError)
      })
  }, [reportError])

  /** Opens the folder picker for the Obsidian vault. Resolves `null` when the picker is cancelled, and rejects when the picker cannot open; the Integrations section shows that under the Vault field. */
  const chooseObsidianVault = useCallback(async (): Promise<string | null> => {
    const { open } = await import('@tauri-apps/plugin-dialog')
    const picked = await open({
      directory: true,
      multiple: false,
      title: 'Choose your Obsidian vault',
      defaultPath: tObsidian.vaultPath || undefined,
    })
    return typeof picked === 'string' ? picked : null
  }, [tObsidian.vaultPath])

  const obsidianLastSave = useMemo(() => latestObsidianSave(notes), [notes])

  /**
   * "Save to Obsidian again" for one note. The export status lives in the
   * note's meta, so on return the cached detail and the list are refreshed
   * to show the new path or error. A failed save arrives as `error` on the
   * resolved status; only an IPC failure goes to the error banner.
   */
  const saveNoteToObsidian = useCallback(
    async (id: string): Promise<ObsidianExport | null> => {
      setObsidianSavingId(id)
      try {
        const status = await ipc.saveNoteToObsidian(id)
        reloadNote(id)
        refreshNotes()
        return status
      } catch (err) {
        reportError(err)
        return null
      } finally {
        setObsidianSavingId(current => (current === id ? null : current))
      }
    },
    [refreshNotes, reloadNote, reportError],
  )

  // Issue #22: load the saved profiles once at startup so Settings has
  // them ready; rename/delete refresh the list as they go.
  useEffect(() => {
    refreshVoiceProfiles()
  }, [refreshVoiceProfiles])

  /**
   * Settings screen's "Summary style" picker — same optimistic-set-then-
   * persist shape as the toggles above. Takes effect on the next
   * summarization (manual or auto); already-generated summaries are
   * untouched until regenerated.
   */
  const setSummaryStyle = useCallback(
    (style: SummaryStyle) => {
      setTSummaryStyle(style)
      ipc.setSettings({ summaryStyle: style }).catch(reportError)
    },
    [reportError],
  )

  const setAppearance = useCallback(
    (appearance: Appearance) => {
      setTAppearance(appearance)
      ipc.setSettings({ appearance }).catch(reportError)
    },
    [reportError],
  )

  const setNoteFont = useCallback(
    (noteFont: NoteFont) => {
      setTNoteFont(noteFont)
      ipc.setSettings({ noteFont }).catch(reportError)
    },
    [reportError],
  )

  /**
   * Settings screen's "Context window" picker. `null` means automatic
   * (RAM-tiered, the default) — sent over the wire as the `0` sentinel,
   * since an omitted patch field means "leave unchanged" (see
   * `SettingsPatch.llmContextTokens`'s docs).
   */
  const setLlmContextTokens = useCallback(
    (tokens: number | null) => {
      setTLlmContextTokens(tokens)
      ipc.setSettings({ llmContextTokens: tokens ?? 0 }).catch(reportError)
    },
    [reportError],
  )

  /**
   * Settings screen's "Compress audio to AAC after" picker (issue #16).
   * `null` means off (the default) — sent over the wire as the `0`
   * sentinel, same convention as `setLlmContextTokens` above (see
   * `SettingsPatch.compressAudioAfterDays`'s docs).
   */
  const setCompressAudioAfterDays = useCallback(
    (days: number | null) => {
      setTCompressAudioAfterDays(days)
      ipc.setSettings({ compressAudioAfterDays: days ?? 0 }).catch(reportError)
    },
    [reportError],
  )

  /**
   * Settings screen's "Custom instructions" text — committed by the view's
   * explicit Save button (not per keystroke; a textarea would otherwise
   * write settings.json on every character). Empty string clears — see
   * `SettingsPatch.summaryInstructions`'s docs.
   */
  const setSummaryInstructions = useCallback(
    (text: string) => {
      setTSummaryInstructions(text)
      ipc.setSettings({ summaryInstructions: text }).catch(reportError)
    },
    [reportError],
  )

  /**
   * Settings screen's "Check for updates automatically" toggle — same
   * optimistic-flip-then-persist shape as the other toggles. Flipping it
   * off also cancels the periodic check via the effect below.
   */
  const toggleAutoUpdateCheck = useCallback(() => {
    setTAutoUpdateCheck(previous => {
      const flipped = !(previous ?? true)
      ipc.setSettings({ autoUpdateCheck: flipped }).catch(reportError)
      return flipped
    })
  }, [reportError])

  /**
   * One update check against the GitHub `latest.json` manifest. Quiet by
   * design on the automatic path: a failed check (offline is a completely
   * normal state for this app) logs and shows nothing. `manual` drives the
   * Settings "Check now" button's status line instead.
   */
  const runUpdateCheck = useCallback(async (manual: boolean) => {
    if (manual) setUpdateCheckStatus('checking')
    try {
      const update = await checkForUpdate()
      if (update) {
        updateRef.current = update
        // Issue #59: the updater can't replace a bundle on a read-only volume.
        // If the check itself fails, let the updater try as before.
        const readOnly = await ipc.appLocationReadOnly().catch(() => false)
        setUpdateAvailable({ version: update.version, canInstall: !readOnly })
        if (manual) setUpdateCheckStatus('idle')
      } else if (manual) {
        setUpdateCheckStatus('upToDate')
      }
    } catch (error) {
      console.warn('update check failed', error)
      if (manual) setUpdateCheckStatus('error')
    }
  }, [])

  const checkForUpdatesNow = useCallback(() => void runUpdateCheck(true), [runUpdateCheck])

  /**
   * The "Restart to update" action: downloads the update, verifies its
   * signature against the public key baked into the app, swaps the bundle,
   * and relaunches. Nothing happens without this explicit click.
   */
  const installUpdate = useCallback(async () => {
    const update = updateRef.current
    if (!update || updateInstalling) return
    setUpdateInstalling(true)
    try {
      await update.downloadAndInstall()
      await relaunch()
    } catch (error) {
      setUpdateInstalling(false)
      reportError(error)
    }
  }, [updateInstalling, reportError])

  // Automatic checks: once at startup (as soon as settings confirm they're
  // allowed) and every 6 hours after — an app that stays open across many
  // meetings shouldn't need a relaunch to hear about a fix. Strictly gated
  // on `true`: `null` means settings haven't loaded yet.
  useEffect(() => {
    if (tAutoUpdateCheck !== true) return
    void runUpdateCheck(false)
    const interval = setInterval(() => void runUpdateCheck(false), 6 * 60 * 60 * 1000)
    return () => clearInterval(interval)
  }, [tAutoUpdateCheck, runUpdateCheck])

  // The running app's own version, for Settings → Updates' "Minute x.y.z"
  // line. A harness without the app plugin mocked just leaves it '' (the
  // view renders an em dash).
  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => {})
  }, [])

  /**
   * Settings screen's "Grant permission…" affordance for system audio:
   * triggers the Screen Recording consent prompt (a no-op re-check, not a
   * re-prompt, if already decided — see `requestSysAudioPermission`'s own
   * backend docs) and updates `sysAudioAvailability` with the resulting
   * state. `useCallback` with no deps (only touches a stable setter and
   * `reportError`, itself stable) — permanently stable identity.
   */
  const requestSysAudioPermission = useCallback(() => {
    ipc
      .requestSysAudioPermission()
      .then(status => setSysAudioAvailability(status.availability))
      .catch(reportError)
  }, [reportError])

  /**
   * Persists the recommended pair as the user's explicit selections for
   * whichever of the two actually finished installing during onboarding
   * (the STT one always did, by construction — "Open Minute" is
   * disabled otherwise; the LLM one is optional) — `modelManager.sttModel`/
   * `llmModel` are already set to these in-memory (via the re-gate effect
   * reacting to the download completing), but that reassignment doesn't
   * itself write through to settings.json, so this call is what actually
   * persists the pick once the user commits to it.
   *
   * `useCallback` (deps: `modelManager.recommendation`, `modelManager.models`,
   * `modelManager.setSttModel`, `modelManager.setLlmModel`) — the latter two
   * are themselves permanently stable (see useModelManager), so this only
   * gets a fresh identity when the recommendation or model catalog actually
   * changes.
   */
  const { recommendation: modelRecommendation, models: modelCatalog, setSttModel: setSttModelOnComplete, setLlmModel: setLlmModelOnComplete } = modelManager

  /**
   * "Open Minute" — persists whichever of the recommended STT/LLM
   * pair actually finished installing (unchanged from before), and now also
   * `meetingDetectionOptIn`: the onboarding opt-in row's checked state (see
   * `OnboardingView`'s `onStart` prop). Only actually calls `set_settings`
   * when the row was checked — `settings.meetingDetection` already defaults
   * to `false` (see `settings.rs`'s `Default` impl), so leaving the row
   * unchecked is a genuine no-op rather than a redundant write of a value
   * that's already correct; this keeps "unchecked changes nothing" an
   * honest, literal claim, not just a UI one. Chosen over writing it
   * together with the model selections in one batched patch because
   * `setSttModelOnComplete`/`setLlmModelOnComplete` above already each fire
   * their own independent `set_settings` call (see `useModelManager`) —
   * there's no existing "single onboarding-completion write" to join, so a
   * third small, independent patch call matches the established pattern
   * rather than introducing a new one.
   */
  const completeOnboarding = useCallback(
    (meetingDetectionOptIn: boolean) => {
      const rec = modelRecommendation
      if (rec) {
        const sttInstalled = modelCatalog.find(m => m.kind === 'stt' && m.id === rec.stt && m.state === 'installed')
        if (sttInstalled) setSttModelOnComplete(sttInstalled.id)
        const llmInstalledEntry = modelCatalog.find(m => m.kind === 'llm' && m.id === rec.llm && m.state === 'installed')
        if (llmInstalledEntry) setLlmModelOnComplete(llmInstalledEntry.id)
      }
      if (meetingDetectionOptIn) {
        setTMeetingDetection(true)
        ipc.setSettings({ meetingDetection: true }).catch(reportError)
      }
      setView('notes')
    },
    [modelRecommendation, modelCatalog, setSttModelOnComplete, setLlmModelOnComplete, reportError],
  )

  return {
    view,
    // Derived from backend truth (a recording is active iff the backend
    // gave us a note id for it via `start_recording` and we haven't seen
    // `stop_recording` resolve yet) rather than `view === 'recording'` —
    // `view` is just which screen is on-screen right now and legitimately
    // moves to 'notes'/'settings' while a recording keeps running in the
    // background (see `goNotes`/`goSettings`/`goRecording` below); this is
    // what TitleBar's REC pill vs "New recording" button switch on, so it
    // stays correct regardless of which view the user is currently looking
    // at.
    isRecording: activeNoteId !== null,
    models: modelManager.models,
    downloads: modelManager.downloads,
    notes,
    hardware,
    recommendation: modelManager.recommendation,
    storage,
    libraryInfo,
    movingLibrary,
    changeLibraryFolder,
    selectedNoteStorage,
    deletedNoteUndo,
    libraryNotice,
    dismissLibraryNotice: () => setLibraryNotice(null),
    dismissDeletedNoteUndo: () => setDeletedNoteUndo(null),
    lastError: lastError ?? modelManager.lastError,
    sttModel: modelManager.sttModel,
    sttModelDisplayName,
    llmModel: modelManager.llmModel,
    llmModelDisplayName,
    llmInstalled,
    recElapsed,
    paused,
    stopping,
    processingStage,
    processingFailure,
    lastRecordedNoteId,
    sttStatus,
    sttError,
    sttStatusNoteId,
    liveSegments,
    // `useNoteDetail`'s slice — handed through by name (not a blanket
    // `...noteDetail` spread) so this hook's return shape stays exactly what
    // it was before that extraction, plus the new ask-your-notes fields
    // (`askHistory`/`askStatus`/`askQuestion`/`llmBusy`) it now also owns —
    // `reloadNote`/`invalidateNoteCache`/`pruneNoteDetail` are
    // `useNoteDetail`'s own internal seam (used above by `renameNote`/
    // `deleteNote`/`stopRec`), not part of this hook's public surface.
    selectedTranscript: noteDetail.selectedTranscript,
    selectedMeta: noteDetail.selectedMeta,
    selectedSummary: noteDetail.selectedSummary,
    selectedMarkdown: noteDetail.selectedMarkdown,
    selectedAudioPath: noteDetail.selectedAudioPath,
    summaryStatus: noteDetail.summaryStatus,
    summaryError: noteDetail.summaryError,
    summaryQueuedAt: noteDetail.summaryQueuedAt,
    summaryStartsNext: noteDetail.summaryStartsNext,
    summarizeNow: noteDetail.summarizeNow,
    diarStatus: noteDetail.diarStatus,
    diarError: noteDetail.diarError,
    detectSpeakers: noteDetail.detectSpeakers,
    transcriptLoading: noteDetail.transcriptLoading,
    regenerateSummary: noteDetail.regenerateSummary,
    cancelSummary: noteDetail.cancelSummary,
    toggleActionItem: noteDetail.toggleActionItem,
    askHistory: noteDetail.askHistory,
    askStatus: noteDetail.askStatus,
    askQuestion: noteDetail.askQuestion,
    llmBusy: noteDetail.llmBusy,
    tDel,
    tCompressAudioAfterDays,
    setCompressAudioAfterDays,
    tMeetingDetection,
    toggleMeetingDetection,
    tCaptureSystemAudio,
    toggleCaptureSystemAudio,
    tSummaryStyle,
    setSummaryStyle,
    tAppearance,
    setAppearance,
    tNoteFont,
    setNoteFont,
    tLlmContextTokens,
    setLlmContextTokens,
    tSummaryInstructions,
    setSummaryInstructions,
    tDetectSpeakers,
    toggleDetectSpeakers,
    tAutoStopRecording,
    toggleAutoStopRecording,
    autoStopSeconds,
    quietSecs,
    keepRecording,
    restartWithSystemAudio,
    appVersion,
    tAutoUpdateCheck: tAutoUpdateCheck ?? true,
    toggleAutoUpdateCheck,
    updateAvailable,
    updateInstalling,
    updateCheckStatus,
    checkForUpdatesNow,
    installUpdate,
    sysAudioAvailability,
    requestSysAudioPermission,
    recordingPreflightOpen,
    preflightMicrophoneDevices,
    selectedPreflightMicrophoneId,
    preflightMicrophoneLoading,
    preflightMicrophonePermission,
    requestingMicrophonePermission,
    requestMicrophonePermission,
    selectPreflightMicrophone: setSelectedPreflightMicrophoneId,
    recordingStarting,
    systemAudioActive,
    microphoneName,
    recOrigin,
    recordingTitle,
    recordingMarkers,
    captureHealth,
    sidebarNotes,
    statsLine,
    searchOpen,
    openSearch,
    closeSearch,
    pendingSeek,
    requestSeek,
    clearPendingSeek,
    selectNoteById,
    searchNotes,
    selectedNoteId,
    selectedNoteMeta,
    recTime: formatMmSs(recElapsed),
    goNotes,
    backToNotes,
    goSettings,
    goRecording,
    openRecordingPreflight,
    closeRecordingPreflight,
    startRec,
    stopRec,
    retryProcessingFailure,
    dismissProcessingFailure,
    togglePause,
    renameActiveRecording,
    addRecordingMarker,
    setSttModel: modelManager.setSttModel,
    setLlmModel: modelManager.setLlmModel,
    toggleDel,
    downloadModel: modelManager.downloadModel,
    cancelDownload: modelManager.cancelDownload,
    deleteModel: modelManager.deleteModel,
    huggingFace: modelManager.huggingFace,
    completeOnboarding,
    renameNote,
    setNotePinned,
    addNoteMarker,
    updateNoteMarker,
    deleteNoteMarker,
    renameSpeaker,
    dismissSpeakerSuggestion,
    voiceProfiles,
    refreshVoiceProfiles,
    deleteVoiceProfile,
    tSpeakerProfiles,
    toggleSpeakerProfiles,
    tAutoApplySpeakerNames,
    toggleAutoApplySpeakerNames,
    tObsidian,
    saveObsidianSettings,
    checkObsidianVault,
    chooseObsidianVault,
    obsidianLastSave,
    tMeetingPolicies,
    setMeetingPolicy,
    saveNoteToObsidian,
    obsidianSavingId,
    selectedObsidian: noteDetail.selectedMeta?.obsidian ?? null,
    mergeSpeakers,
    markSpeakerUnknown,
    assignUnknownTurns,
    undoSpeakerMerge,
    deleteNote,
    deleteNotes,
    undoDeletedNotes,
    exportNotes,
    exportDiagnostics,
    deleteSelectedNoteAudio,
    revealNote,
    reportError,
  }
}

export type AppState = ReturnType<typeof useAppState>
