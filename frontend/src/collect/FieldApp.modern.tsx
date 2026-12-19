import React, { useState, useEffect, useRef, useCallback, Suspense, lazy } from 'react'
import type { SubDetail } from '@/dashboard/Dashboard.modern'

// Code-split: the admin dashboard module is large (charts, analytics, admin-only
// panels) and must not bloat the enumerator PWA bundle just to reuse its one
// read-only detail popup — only fetched when "View" is actually clicked.
const SubmissionDetailModal = lazy(() =>
  import('@/dashboard/Dashboard.modern').then(m => ({ default: m.SubmissionDetailModal }))
)
import { useSearchParams } from 'react-router-dom'
import api, { getStoredUser } from '@/lib/api'
import { homeForRole } from '@/auth/RequireAuth'
import type { FormSchema } from '@/types/form'
import { getAllFieldsInOrder } from '@/lib/formUtils'
import FormRenderer, { type SubmissionDraft } from '@/renderer/FormRenderer'
import { getStorage } from '@/storage'
import { v4 as uuidv4 } from 'uuid'
import { compressImage } from '@/utils/imageCompress'
import { Button } from '@/components/ui'
import Sidebar from '@/components/Sidebar'
import { getNavItems } from '@/lib/navigation'
import BeneficiaryListScreen, { type RosterEntry } from './BeneficiaryListScreen'
import EmojiIcon from '@/components/EmojiIcon'
import { makeCapsule, capsuleFileBlob, downloadBlob, parseCapsuleFile, type Capsule } from './surveyCrypto'
import { buildQA } from './responseRecord'
import { refCodeFromId } from '@/lib/consentRefCode'

function _haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000
  const p1 = (lat1 * Math.PI) / 180, p2 = (lat2 * Math.PI) / 180
  const dp = ((lat2 - lat1) * Math.PI) / 180, dl = ((lng2 - lng1) * Math.PI) / 180
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

// ── Extract beneficiary name from data_json ────────────────────────────────
// Looks for the first text-like field whose key or label suggests a person's name.
const NAME_KEYS = ['name', 'full_name', 'respondent_name', 'beneficiary_name',
  'hh_name', 'hs_hh_name', 'ha_name', 'participant_name', 'patient_name',
  'farmer_name', 'student_name', 'head_name', 'contact_name']

function extractBeneficiaryName(dataJson: Record<string, unknown> | null | undefined): string | null {
  if (!dataJson) return null
  for (const key of NAME_KEYS) {
    const val = dataJson[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  // Fallback: first value whose key contains 'name' and is a non-empty string
  for (const [k, v] of Object.entries(dataJson)) {
    if (k.toLowerCase().includes('name') && typeof v === 'string' && v.trim()) return v.trim()
  }
  return null
}

// ── Tile pre-cache helpers ─────────────────────────────────────────────────

function latLngToTile(lat: number, lng: number, zoom: number): [number, number] {
  const n = Math.pow(2, zoom)
  const x = Math.floor((lng + 180) / 360 * n)
  const latRad = lat * Math.PI / 180
  const y = Math.floor((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n)
  return [x, y]
}

function computeTileUrls(lat: number, lng: number, radiusKm: number, zoomLevels: number[]): string[] {
  // 1 degree lat ≈ 111km, 1 degree lng ≈ 111km * cos(lat)
  const deltaLat = radiusKm / 111
  const deltaLng = radiusKm / (111 * Math.cos(lat * Math.PI / 180))
  const urls: string[] = []

  for (const zoom of zoomLevels) {
    const [x1, y1] = latLngToTile(lat + deltaLat, lng - deltaLng, zoom)
    const [x2, y2] = latLngToTile(lat - deltaLat, lng + deltaLng, zoom)
    const maxTile = Math.pow(2, zoom) - 1
    for (let x = Math.max(0, x1); x <= Math.min(maxTile, x2); x++) {
      for (let y = Math.max(0, y1); y <= Math.min(maxTile, y2); y++) {
        urls.push(`https://tile.openstreetmap.org/${zoom}/${x}/${y}.png`)
      }
    }
  }
  return urls
}

// ── Types ──────────────────────────────────────────────────────────────────

type Screen = 'list' | 'drafts' | 'collecting' | 'submitted' | 'history' | 'editing' | 'backchecks'

interface BackcheckTask {
  original_submission_id: string
  form_title: string | null
  submitted_at: string | null
  backcheck_form_id: string
  backcheck_form_title: string
  data_json: Record<string, unknown> | null
}

interface FormMeta { id: string; title: string; version: number }
interface Schedule {
  id: string
  form_id: string
  form_title: string
  status: string
  due_date: string | null
  location: string | null
  location_id: string | null
  program_name: string | null
  start_date: string | null
  end_date: string | null
  target_count: number
  notes: string | null
  program_context: { scheme_name?: string; program_name: string; participant_type_name?: string } | null
  location_context: { district?: string; block?: string; village?: string } | null
}
interface HistorySubmission { id: string; form_title: string; status: string; server_received_at: string | null; submitted_at: string | null; beneficiary_name: string | null; respondent?: string | null; location: string | null; serial_no?: number | null; local_created_at?: string | null; data_json?: Record<string, unknown> }
interface LocationOption { id: string; district: string; block: string; village: string }

interface DraftEntry {
  id: string
  formId: string
  formTitle: string
  updatedAt: string
}

export default function FieldApp() {
  const [searchParams] = useSearchParams()
  const initialScreen = searchParams.get('screen') === 'history' ? 'history' : 'list'
  const [screen, setScreen] = useState<Screen>(initialScreen)
  const [lastRefCode, setLastRefCode] = useState('')
  const [forms, setForms] = useState<FormMeta[]>([])
  const [activeForm, setActiveForm] = useState<{ meta: FormMeta; schema: FormSchema } | null>(null)
  const [formsError, setFormsError] = useState('')
  const [outboxCount, setOutboxCount] = useState(0)
  const [downloadState, setDownloadState] = useState<'idle' | 'downloading' | 'done' | 'error'>('idle')  // backup-file phase for Submit & download
  const [uploadState, setUploadState] = useState<'idle' | 'uploading' | 'uploaded' | 'offline'>('idle')  // server-sync phase shown on the "Saved!" screen
  const [mediaQueueCount, setMediaQueueCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [syncMsg, setSyncMsg] = useState('')
  const [recoveryPubKey, setRecoveryPubKey] = useState<string | null>(null)
  const recoverInputRef = useRef<HTMLInputElement>(null)
  const [isOffline, setIsOffline] = useState(!navigator.onLine)
  const [schedules, setSchedules] = useState<Schedule[]>([])
  const [myStats, setMyStats] = useState<{ today: number; total: number } | null>(null)
  const [cachingTiles, setCachingTiles] = useState(false)
  const [tilesCacheMsg, setTilesCacheMsg] = useState('')
  const [drafts, setDrafts] = useState<DraftEntry[]>([])
  const [loadingDrafts, setLoadingDrafts] = useState(false)
  const [failedMediaCount, setFailedMediaCount] = useState(0)
  const [retryingMedia, setRetryingMedia] = useState(false)
  const [myHistory, setMyHistory] = useState<HistorySubmission[]>([])
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [detailSub, setDetailSub] = useState<SubDetail | null>(null)
  const [detailFormTitle, setDetailFormTitle] = useState('')
  const [detailLoading, setDetailLoading] = useState(false)
  const [lowStorage, setLowStorage] = useState(false)
  // iOS Safari (not installed to home screen) can evict IndexedDB/OPFS under
  // storage pressure — a real risk to unsynced offline submissions. Detect
  // once on mount; dismissible, remembered per-device so it doesn't nag.
  const [showIosWarning, setShowIosWarning] = useState(() => {
    if (typeof navigator === 'undefined') return false
    const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) && !(window as any).MSStream
    const isStandalone = window.matchMedia?.('(display-mode: standalone)').matches || (navigator as any).standalone === true
    const dismissed = localStorage.getItem('fg_ios_a2hs_dismissed') === 'true'
    return isIos && !isStandalone && !dismissed
  })
  const dismissIosWarning = () => {
    localStorage.setItem('fg_ios_a2hs_dismissed', 'true')
    setShowIosWarning(false)
  }
  const [resumingDraft, setResumingDraft] = useState<SubmissionDraft | null>(null)
  const [editingSubmission, setEditingSubmission] = useState<{ id: string; formId: string; dataJson: Record<string, unknown>; formTitle: string } | null>(null)
  const [editMsg, setEditMsg] = useState('')
  const [programContext, setProgramContext] = useState<null | {
    program_id: string; program_name: string; scheme_name: string; questionnaire_id: string;
    participant_type_name: string; location_id: string; location_district: string; location_block: string; location_village: string;
  }>(null)
  const [locations, setLocations] = useState<LocationOption[]>([])
  const [selectedLocationId, setSelectedLocationId] = useState('')
  const [assignedArm, setAssignedArm] = useState<string | null>(null)
  const [geofenceWarning, setGeofenceWarning] = useState(false)
  const [_rosterEntries, setRosterEntries] = useState<RosterEntry[]>([])
  const [showBeneficiaryList, setShowBeneficiaryList] = useState(false)
  const [rosterInitialValues, setRosterInitialValues] = useState<Record<string, unknown> | null>(null)
  const [backchecks, setBackchecks] = useState<BackcheckTask[]>([])
  const [backcheckLoading, setBackcheckLoading] = useState(false)
  const [activeBackcheck, setActiveBackcheck] = useState<BackcheckTask | null>(null)
  const syncRef = useRef<() => Promise<void>>()
  const requeueRetryRef = useRef(false)
  const loadFormsRef = useRef<() => Promise<void>>()
  const bgGpsWatchId = useRef<number | null>(null)
  const bestGpsRef = useRef<{ lat: number; lng: number; accuracy: number } | null>(null)
  const [gpsAccuracy, setGpsAccuracy] = useState<number | null>(null)
  const [activeFormHasGps, setActiveFormHasGps] = useState(false)
  // ── Sync to server ─────────────────────────────────────────
  // Single-flight: reconnect fires several triggers at once ('online' event,
  // service-worker sync, app load). Running them in parallel sent the same
  // outbox twice. Now one sync runs at a time (across tabs too, via Web Locks);
  // a trigger that arrives mid-sync schedules exactly one follow-up run, so a
  // request is never dropped.
  const syncInFlightRef = useRef<Promise<void> | null>(null)
  const syncAgainRef = useRef(false)
  const syncToServer = useCallback(async (): Promise<void> => {
    if (syncInFlightRef.current) { syncAgainRef.current = true; return syncInFlightRef.current }
    const run = async () => {
      do {
        syncAgainRef.current = false
        if (navigator.locks?.request) await navigator.locks.request('fg-sync', () => runSyncOnce())
        else await runSyncOnce()
      } while (syncAgainRef.current)
    }
    syncInFlightRef.current = run().finally(() => { syncInFlightRef.current = null })
    return syncInFlightRef.current
  }, [])

  const runSyncOnce = async () => {
    setSyncMsg('Syncing…')
    const store = await getStorage()
    const outbox = await store.getOutbox()
    const mediaCount = await store.getMediaQueueCount()
    // Nothing to send AND nothing to verify → skip. With sent interviews on the
    // phone we still run, so the "all sent?" check (Phase 3) happens.
    if (outbox.length === 0 && mediaCount === 0 && (await store.getSynced()).length === 0) { setSyncMsg(''); return }

    let textSynced = 0
    let notAccepted: string[] = []   // server refused (form not in this org) — kept in the outbox, retried next sync
    const idMap = new Map<string, string>()

    // Phase 1: Push text data
    if (outbox.length > 0) {
      try {
        const payload = outbox.map(s => {
          const dataClean: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(s.data)) {
            if (typeof v === 'string' && v.startsWith('data:image/')) {
              dataClean[k] = '__photo_pending__'
            } else if (typeof v === 'string' && v.startsWith('data:audio/')) {
              dataClean[k] = '__audio_pending__'
            } else {
              dataClean[k] = v
            }
          }
          let progCtx: Record<string, string | null> = {}
          try {
            const raw = localStorage.getItem(`fieldgovern_prog_ctx_${s.formId}`)
            if (raw) progCtx = JSON.parse(raw)
          } catch { }
          return {
            local_id: s.id, form_id: s.formId, form_version: s.formVersion,
            data_json: dataClean, gps_open: s.gpsOpen ?? null, gps_submit: s.gpsSubmit ?? null,
            local_created_at: s.createdAt,
            program_id: progCtx.program_id ?? null,
            participant_type_id: progCtx.participant_type_id ?? null,
            questionnaire_id: progCtx.questionnaire_id ?? null,
            location_id: progCtx.location_id ?? null,
          }
        })
        const { data } = await api.post('/sync/push', { submissions: payload })
        // Only an interview the server confirms it holds leaves the outbox.
        // Anything else (rejected, or missing from the reply) stays and is
        // retried — marking it synced would silently lose it.
        const results = data.results as Array<{ local_id: string; server_id?: string; status: string; reason?: string }>
        const saved = new Set<string>()
        for (const r of results) {
          if (!r.server_id || !['synced', 'duplicate', 'conflict_resolved'].includes(r.status)) continue
          idMap.set(r.local_id, r.server_id)
          await store.saveIdMapping(r.local_id, r.server_id)
          await store.markSynced(r.local_id)
          saved.add(r.local_id)
        }
        textSynced = saved.size
        notAccepted = outbox.filter(s => !saved.has(s.id)).map(s => s.id)
        setOutboxCount(notAccepted.length)
        setUploadState(notAccepted.length ? 'offline' : 'uploaded')
      } catch {
        setSyncMsg(navigator.onLine ? 'Sync failed — tap to retry' : 'Offline — will sync when connected')
        setUploadState('offline')   // no internet or server unreachable — still safe in the outbox
        return
      }
    }

    // Phase 2: Upload media
    const mediaQueue = await store.getMediaQueue()
    let mediaUploaded = 0
    let mediaFailed = 0

    for (const item of mediaQueue) {
      let serverId = idMap.get(item.submissionId)
      if (!serverId) {
        serverId = await store.getServerId(item.submissionId) ?? undefined
      }
      if (!serverId) {
        mediaFailed++
        continue
      }

      try {
        await store.updateMediaStatus(item.id, 'uploading')
        setSyncMsg(`Uploading photo ${mediaUploaded + 1}/${mediaQueue.length}…`)
        const blob = dataUriToBlob(item.dataUri)
        const formData = new FormData()
        formData.append('submission_id', serverId)
        formData.append('field_name', item.fieldName)
        formData.append('file_type', item.fileType)
        formData.append('file', blob, `${item.fieldName}.jpg`)
        await api.post('/sync/media', formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        })
        await store.deleteMediaItem(item.id)
        mediaUploaded++
      } catch {
        await store.updateMediaStatus(item.id, 'failed')
        mediaFailed++
      }
    }

    // Phase 3: "all sent?" check — ask the server which interviews this phone
    // marked as sent it has no record of, and put those back in the outbox.
    let confirmed: number | null = null
    let requeued = 0
    try {
      const sent = await store.getSynced()
      const missing: string[] = []
      for (let i = 0; i < sent.length; i += 5000) {
        const { data: v } = await api.post('/sync/verify', { local_ids: sent.slice(i, i + 5000).map(s => s.id) })
        missing.push(...(v.missing as string[]))
      }
      for (const id of missing) await store.markOutbox(id)
      requeued = missing.length
      confirmed = sent.length - missing.length
    } catch { /* offline or server busy — checked again on the next sync */ }

    const parts: string[] = []
    if (textSynced > 0) parts.push(`${textSynced} synced`)
    if (notAccepted.length > 0) parts.push(`${notAccepted.length} not accepted by server — kept on this phone, will retry`)
    if (requeued > 0) parts.push(`${requeued} not found on server — sending again`)
    else if (confirmed !== null && confirmed > 0) parts.push(`all ${confirmed} confirmed on server`)
    if (mediaUploaded > 0) parts.push(`${mediaUploaded} photo(s) uploaded`)
    if (mediaFailed > 0) parts.push(`${mediaFailed} photo(s) failed`)

    setFailedMediaCount(mediaFailed)
    const problem = notAccepted.length > 0 || requeued > 0 || mediaFailed > 0
    setSyncMsg(parts.length > 0 ? `${problem ? '⚠' : '✓'} ${parts.join(', ')}` : '')
    // Problems stay on screen until the next sync; good news clears after 4s.
    if (!problem) setTimeout(() => setSyncMsg(''), 4000)
    if (requeued > 0) {
      setOutboxCount(c => c + requeued)
      // One immediate re-send; if it fails again it's retried on the next trigger.
      if (!requeueRetryRef.current) { requeueRetryRef.current = true; syncAgainRef.current = true }
    } else {
      requeueRetryRef.current = false
    }
    if (textSynced > 0) {
      setMyStats(prev => prev ? { today: prev.today + textSynced, total: prev.total + textSynced } : null)
    }

    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'SYNC_COMPLETE' })
    }
  }

  useEffect(() => { syncRef.current = syncToServer }, [syncToServer])

  // Fetch the offline-backup public key once (null when the feature is disabled).
  useEffect(() => {
    api.get('/recovery/public-key')
      .then(r => setRecoveryPubKey(r.data.public_key ?? null))
      .catch(() => setRecoveryPubKey(null))
  }, [])

  // Export every unsynced submission as ONE encrypted .fgresp backup file. The
  // file can only be decrypted by the server, and survives clearing the app.
  const handleBackup = async () => {
    if (!recoveryPubKey) return
    try {
      const store = await getStorage()
      const outbox = await store.getOutbox()
      if (outbox.length === 0) { setSyncMsg('Nothing to back up'); setTimeout(() => setSyncMsg(''), 3000); return }
      const capsules: Capsule[] = []
      for (const s of outbox) {
        capsules.push(await makeCapsule(
          recoveryPubKey,
          { data_json: s.data, form_version: s.formVersion, gps_open: s.gpsOpen ?? null, gps_submit: s.gpsSubmit ?? null },
          { id: s.id, form_id: s.formId },
        ))
      }
      const stamp = new Date().toISOString().slice(0, 10)
      downloadBlob(capsuleFileBlob(capsules), `fieldgovern-backup-${stamp}-${capsules.length}.fgresp`)
      setSyncMsg(`✓ Saved encrypted backup of ${capsules.length} response(s)`)
      setTimeout(() => setSyncMsg(''), 4000)
    } catch (e) {
      console.error('[FieldApp] backup failed', e)
      setSyncMsg('Backup failed')
    }
  }

  // Recover submissions from uploaded .fgresp file(s): server decrypts + stores.
  const handleRecoverFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setSyncMsg('Recovering…')
    const capsules: Capsule[] = []
    for (const f of Array.from(files)) {
      try { capsules.push(...await parseCapsuleFile(f)) } catch { /* skip non-capsule file */ }
    }
    if (capsules.length === 0) { setSyncMsg('No valid backup files'); return }
    try {
      const { data } = await api.post('/submissions/recover', { capsules }, { timeout: 120000 })
      const dupes = data.total - data.saved
      setSyncMsg(`✓ Recovered ${data.saved}${dupes > 0 ? ` (${dupes} already had)` : ''}`)
      setTimeout(() => setSyncMsg(''), 5000)
      loadFormsRef.current?.()
    } catch (e: any) {
      setSyncMsg(e?.response?.data?.detail ?? 'Recovery failed')
    }
    if (recoverInputRef.current) recoverInputRef.current.value = ''
  }

  // ── Load drafts from local storage ─────────────────────────────────────
  const loadDrafts = useCallback(async () => {
    setLoadingDrafts(true)
    try {
      const store = await getStorage()
      const cached = await store.listFormCache()
      const allDrafts: DraftEntry[] = []
      const localIds = new Set<string>()
      for (const form of cached) {
        const subs = await store.listSubmissions(form.id, 'draft')
        for (const s of subs) {
          localIds.add(s.id)
          allDrafts.push({ id: s.id, formId: form.id, formTitle: form.title, updatedAt: s.updatedAt })
        }
      }

      // Cross-device recovery: pull server-backed drafts and hydrate any that
      // aren't on this device (e.g. phone lost/reinstalled). Best-effort — offline is fine.
      try {
        const { data: serverDrafts } = await api.get<Array<{
          local_id: string; form_id: string; form_version: number
          data_json: Record<string, unknown>; gps_open: unknown; gps_submit: unknown
          local_created_at: string | null; updated_at: string | null
        }>>('/submissions/drafts')
        for (const sd of serverDrafts) {
          if (localIds.has(sd.local_id)) continue
          const form = cached.find(f => f.id === sd.form_id)
          if (!form) continue   // form schema not cached on this device → can't resume yet
          const updatedAt = sd.updated_at ?? new Date().toISOString()
          await store.saveSubmission({
            id: sd.local_id, formId: sd.form_id, formVersion: sd.form_version,
            data: sd.data_json,
            gpsOpen: (sd.gps_open ?? undefined) as any, gpsSubmit: (sd.gps_submit ?? undefined) as any,
            status: 'draft', createdAt: sd.local_created_at ?? updatedAt, updatedAt,
          })
          localIds.add(sd.local_id)
          allDrafts.push({ id: sd.local_id, formId: sd.form_id, formTitle: form.title, updatedAt })
        }
      } catch { /* offline or no server drafts — show local only */ }

      allDrafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      setDrafts(allDrafts)
    } finally {
      setLoadingDrafts(false)
    }
  }, [])

  // ── Resume a draft ──────────────────────────────────────────────────────
  const resumeDraft = async (draft: DraftEntry) => {
    const store = await getStorage()
    const record = await store.getSubmission(draft.id)
    const cachedForm = await store.getFormCache(draft.formId)
    if (!record || !cachedForm) { setSyncMsg('Draft data not found'); return }
    const meta: FormMeta = { id: draft.formId, title: draft.formTitle, version: cachedForm.version }
    setActiveForm({ meta, schema: JSON.parse(cachedForm.schema) as FormSchema })
    // Restore saved draft values into FormRenderer
    setResumingDraft({
      id: record.id,
      formVersion: record.formVersion,
      values: record.data,
      gpsOpen: record.gpsOpen ?? null,
      gpsSubmit: null,
      status: 'draft',
      startedAt: record.createdAt,
    })
    setScreen('collecting')
  }

  // ── Delete a draft ──────────────────────────────────────────────────────
  const deleteDraft = async (id: string) => {
    const store = await getStorage()
    await store.deleteSubmission(id)
    api.delete(`/submissions/draft/${id}`).catch(() => {})  // best-effort server cleanup
    setDrafts(prev => prev.filter(d => d.id !== id))
  }

  // ── Retry failed media ──────────────────────────────────────────────────
  const retryFailedMedia = async () => {
    setRetryingMedia(true)
    const store = await getStorage()
    const queue = await store.getMediaQueue()
    for (const item of queue.filter(m => m.status === 'failed')) {
      await store.updateMediaStatus(item.id, 'pending')
    }
    setFailedMediaCount(0)
    setRetryingMedia(false)
    syncToServer()
  }

  const loadHistory = async () => {
    setLoadingHistory(true)
    setHistoryError('')
    // A load failure is usually a brief connectivity blip (app just opened,
    // waking from background, flaky mobile signal) — retry a couple of times
    // before surfacing a real error, so those blips don't need a manual retry.
    const attempts = 3
    for (let i = 0; i < attempts; i++) {
      try {
        const { data } = await api.get('/submissions/?page_size=50')
        setMyHistory(data.items ?? data.submissions ?? [])
        setLoadingHistory(false)
        return
      } catch {
        if (i < attempts - 1) await new Promise(r => setTimeout(r, 1000 * (i + 1)))
      }
    }
    // Previously swallowed silently into an empty list, which looked
    // identical to "you really have zero submissions" — showing a real
    // error (with a retry) instead of a false "no submissions yet".
    setHistoryError("Couldn't load your submissions — check your connection.")
    setLoadingHistory(false)
  }

  const openSubmissionDetail = async (s: HistorySubmission) => {
    setDetailFormTitle(s.form_title)
    setDetailLoading(true)
    try {
      const { data } = await api.get<SubDetail>(`/submissions/${s.id}`)
      setDetailSub(data)
    } catch {
      setSyncMsg('Failed to load submission detail')
      setTimeout(() => setSyncMsg(''), 4000)
    } finally {
      setDetailLoading(false)
    }
  }

  const openBackcheckForm = async (task: BackcheckTask) => {
    setSyncMsg('Loading back-check form…')
    try {
      const { data } = await api.get<{ json_schema: FormSchema }>(`/forms/${task.backcheck_form_id}`)
      const meta: FormMeta = { id: task.backcheck_form_id, title: task.backcheck_form_title, version: data.json_schema?.version ?? 1 }
      // Pre-fill context from original submission
      const initialValues: Record<string, unknown> = {
        _backcheck_for: task.original_submission_id,
        ...(task.data_json ?? {}),
      }
      setActiveForm({ meta, schema: data.json_schema })
      setRosterInitialValues(initialValues)
      setActiveBackcheck(task)
      setSyncMsg('')
      setScreen('collecting')
    } catch {
      setSyncMsg('Could not load back-check form')
      setTimeout(() => setSyncMsg(''), 3000)
    }
  }

  const openEdit = async (submission: HistorySubmission) => {
    try {
      setSyncMsg('Loading…')
      const { data } = await api.get(`/submissions/${submission.id}`)
      const formId = data.form_id
      let schema: FormSchema | null = null
      try {
        const r = await api.get<{ json_schema: FormSchema }>(`/forms/${formId}`)
        schema = r.data.json_schema
      } catch {
        const store = await getStorage()
        const cached = await store.getFormCache(formId)
        if (cached) schema = JSON.parse(cached.schema) as FormSchema
      }
      if (!schema) { setSyncMsg('Form schema not available'); return }
      const cachedForm = forms.find(f => f.id === formId)
      setEditingSubmission({
        id: submission.id,
        formId,
        dataJson: data.data_json ?? {},
        formTitle: cachedForm?.title ?? submission.form_title ?? 'Edit Submission',
      })
      setActiveForm({ meta: { id: formId, title: cachedForm?.title ?? 'Form', version: data.form_version ?? 1 }, schema })
      setSyncMsg('')
      setScreen('editing')
    } catch {
      setSyncMsg('Failed to load submission')
      setTimeout(() => setSyncMsg(''), 3000)
    }
  }

  const handleEditSubmit = async (draft: SubmissionDraft) => {
    if (!editingSubmission) return
    try {
      await api.patch(`/submissions/${editingSubmission.id}/data`, { data_json: draft.values })
      setMyHistory(prev => prev.map(s => s.id === editingSubmission.id ? { ...s, ...draft.values } : s))
      setEditMsg('✓ Changes saved')
      setScreen('history')
      setEditingSubmission(null)
      setActiveForm(null)
      setTimeout(() => setEditMsg(''), 3000)
    } catch {
      setEditMsg('Failed to save changes')
      setTimeout(() => setEditMsg(''), 4000)
    }
  }

  // Save & Exit while editing an existing submission: persist the partial edit
  // to the server (no validation — partial is allowed). Fires only on Save & Exit,
  // not on the 300ms autosave, so we don't PATCH on every keystroke.
  const handleEditSaveExit = (draft: SubmissionDraft) => {
    const target = editingSubmission
    if (!target) return
    api.patch(`/submissions/${target.id}/data`, { data_json: draft.values })
      .then(() => {
        setMyHistory(prev => prev.map(s => s.id === target.id ? { ...s, ...draft.values } : s))
        setEditMsg('✓ Changes saved')
        setTimeout(() => setEditMsg(''), 3000)
      })
      .catch(() => {
        setEditMsg('Could not save changes — check your connection and try again')
        setTimeout(() => setEditMsg(''), 5000)
      })
  }

  // Auto-sync on reconnect
  useEffect(() => {
    const goOnline = () => { setIsOffline(false); syncRef.current?.() }
    const goOffline = () => setIsOffline(true)
    window.addEventListener('online', goOnline)
    window.addEventListener('offline', goOffline)
    return () => { window.removeEventListener('online', goOnline); window.removeEventListener('offline', goOffline) }
  }, [])

  // Service Worker sync
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const onMsg = (e: MessageEvent) => { if (e.data?.type === 'TRIGGER_SYNC') syncRef.current?.() }
    navigator.serviceWorker.addEventListener('message', onMsg)
    return () => navigator.serviceWorker.removeEventListener('message', onMsg)
  }, [])

  // Load forms
  useEffect(() => {
    const loadForms = async () => {
      try {
        // Storage (OPFS/wa-sqlite) init can fail independently of the network —
        // e.g. a CSP that blocks WASM. Isolate it so a storage failure never
        // prevents the form list from loading from the server.
        let store: Awaited<ReturnType<typeof getStorage>> | null = null
        try {
          store = await getStorage()
          const outbox = await store.getOutbox()
          const pendingMedia = await store.getMediaQueueCount()
          const allMedia = await store.getMediaQueue()
          setOutboxCount(outbox.length)
          setMediaQueueCount(pendingMedia)
          const failedMedia = allMedia.filter(m => m.status === 'failed')
          setFailedMediaCount(failedMedia.length)
          // Auto-reset failed media to pending on every startup so they retry automatically
          if (failedMedia.length > 0 && navigator.onLine) {
            for (const item of failedMedia) await store.updateMediaStatus(item.id, 'pending')
            setFailedMediaCount(0)
          }
          // Also runs with an empty outbox so every app open re-checks that the
          // server really has everything this phone sent.
          if (navigator.onLine) syncToServer()

          // Storage quota warning
          try {
            const info = await store.getStorageInfo()
            const freeMB = (info.quotaBytes - info.usedBytes) / 1024 / 1024
            setLowStorage(freeMB < 200)
          } catch { }
        } catch {
          setFormsError('Offline storage is unavailable on this browser — submissions can still be made online, but won’t be saved for offline use.')
        }

        api.get('/schedules/').then(r => setSchedules(r.data)).catch(() => {})
        api.get('/programs/locations').then(r => setLocations(r.data)).catch(() => {})
        api.get('/submissions/my-backchecks').then(r => setBackchecks(r.data)).catch(() => {})
        if (initialScreen === 'history') loadHistory()

        // Enumerator stats
        api.get('/submissions/?page_size=200').then(r => {
          const items = r.data.items ?? r.data.submissions ?? []
          const today = new Date().toISOString().slice(0, 10)
          const todayCount = items.filter((s: HistorySubmission) => s.server_received_at?.slice(0, 10) === today).length
          setMyStats({ today: todayCount, total: r.data.total ?? items.length })
        }).catch(() => {})

        // Show cached forms immediately — but only if they belong to the current user.
        // Multiple users on the same device share IndexedDB; without this guard, forms
        // from a previous session flash on screen before the network response arrives.
        try {
          const currentUserId = getStoredUser()?.id ?? ''
          const lastUserId = localStorage.getItem('fg_last_form_cache_user') ?? ''
          if (store && currentUserId && currentUserId === lastUserId) {
            const cached = await store.listFormCache()
            if (cached.length > 0) {
              setForms(cached.map(c => ({ id: c.id, title: c.title, version: c.version })))
              setLoading(false)
            }
          } else if (store && currentUserId && currentUserId !== lastUserId) {
            // User changed — clear stale cache to prevent cross-user data appearing in UI
            const stale = await store.listFormCache()
            await Promise.all(stale.map(f => store.deleteFormCache(f.id)))
          }
        } catch { }

        // Refresh from server; cache schemas in background without blocking UI
        try {
          const { data } = await api.get<Array<{ id: string; title: string; version: number }> | { forms: Array<{ id: string; title: string; version: number }> }>('/forms/?status=active')
          // Tolerate both the bare-array and { forms: [...] } response shapes.
          const list = Array.isArray(data) ? data : (data?.forms ?? [])
          setForms(list)
          setFormsError('')
          const userId = getStoredUser()?.id ?? ''
          if (userId) localStorage.setItem('fg_last_form_cache_user', userId)
          if (store) {
            const s = store
            ;(async () => {
              await Promise.all(list.map(async f => {
                try {
                  const detail = await api.get<{ json_schema: FormSchema }>(`/forms/${f.id}`)
                  await s.saveFormCache({
                    id: f.id, title: f.title, version: f.version, status: 'active',
                    schema: JSON.stringify(detail.data.json_schema),
                    cachedAt: new Date().toISOString(),
                  })
                } catch { }
              }))
            })()
          }
        } catch (e) {
          // Don't fail silently — a swallowed error here looks identical to
          // "no forms" and hides auth/network problems from admins.
          const status = (e as { response?: { status?: number } })?.response?.status
          setFormsError(
            status === 401 ? 'Your session expired — please sign in again.'
            : status ? `Couldn't load forms (error ${status}). Pull to refresh.`
            : (navigator.onLine ? "Couldn't load forms. Pull to refresh."
                                : 'Offline — showing cached forms only.')
          )
        }
      } catch { } finally {
        setLoading(false)
        setRefreshing(false)
      }
    }
    loadFormsRef.current = loadForms
    loadForms()
  }, [syncToServer])

  const handleFormCardClick = async (meta: FormMeta) => {
    if (!isOffline) {
      try {
        const { data } = await api.get<RosterEntry[]>(`/roster/with-status?form_id=${meta.id}`)
        if (data.length > 0) {
          setRosterEntries(data)
          setActiveForm({ meta, schema: {} as FormSchema })
          setShowBeneficiaryList(true)
          setResumingDraft(null)
          return
        }
      } catch { }
    }
    openForm(meta)
  }

  const handleBeneficiarySelect = async (entry: RosterEntry) => {
    if (!activeForm) return
    const meta = activeForm.meta
    const initialValues: Record<string, unknown> = { _roster_id: entry.id }
    if (entry.name) {
      for (const key of ['name', 'full_name', 'respondent_name', 'beneficiary_name']) {
        initialValues[key] = entry.name
      }
    }
    if (entry.phone) initialValues['phone'] = entry.phone
    setShowBeneficiaryList(false)
    setRosterEntries([])
    openForm(meta, undefined, initialValues)
  }

  const handleRefreshForms = async () => {
    if (isOffline) { setSyncMsg('Cannot refresh — offline'); return }
    setRefreshing(true)
    setSyncMsg('')
    await loadFormsRef.current?.()
    setSyncMsg('✓ Forms updated')
    setTimeout(() => setSyncMsg(''), 3000)
  }

  // ── Offline tile pre-caching ───────────────────────────────────────────
  const handleCacheTiles = async () => {
    setCachingTiles(true)
    setTilesCacheMsg('Getting location…')
    try {
      const pos = await new Promise<GeolocationPosition>((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 10000, enableHighAccuracy: true })
      )
      const { latitude: lat, longitude: lng } = pos.coords
      setTilesCacheMsg('Caching map tiles…')

      const tilesToCache = computeTileUrls(lat, lng, 15, [12, 13, 14, 15])
      const cache = await caches.open('fieldgovern-map-tiles-v1')
      let done = 0

      // Batch in groups of 10 to avoid overwhelming the browser
      for (let i = 0; i < tilesToCache.length; i += 10) {
        const batch = tilesToCache.slice(i, i + 10)
        await Promise.allSettled(batch.map(url =>
          fetch(url, { mode: 'no-cors' }).then(resp => cache.put(url, resp)).catch(() => {})
        ))
        done += batch.length
        setTilesCacheMsg(`Caching tiles… ${done}/${tilesToCache.length}`)
      }

      setTilesCacheMsg(`✓ ${tilesToCache.length} tiles cached for offline use`)
      setTimeout(() => setTilesCacheMsg(''), 4000)
    } catch (err: any) {
      setTilesCacheMsg(err?.code === 1 ? 'Location permission denied' : 'Could not cache tiles')
      setTimeout(() => setTilesCacheMsg(''), 4000)
    } finally {
      setCachingTiles(false)
    }
  }

  const openForm = async (meta: FormMeta, schedCtx?: { programContext: Record<string, unknown>; locationContext?: Record<string, unknown>; locationId?: string }, initialValues?: Record<string, unknown>) => {
    let schema: FormSchema | null = null
    try {
      const { data } = await api.get<{ json_schema: FormSchema }>(`/forms/${meta.id}`)
      schema = data.json_schema
    } catch {
      const store = await getStorage()
      const cached = await store.getFormCache(meta.id)
      if (!cached) { setSyncMsg('Form not available offline'); return }
      schema = JSON.parse(cached.schema) as FormSchema
    }
    setActiveForm({ meta, schema })
    setAssignedArm(null)
    setGeofenceWarning(false)
    setRosterInitialValues(initialValues ?? null)

    // Single source of truth: does this form ask for GPS? Nothing touches
    // geolocation (geofence warning OR background watch) unless it does.
    const formHasGps = getAllFieldsInOrder(schema.sections).some(f => f.type === 'gps')
    setActiveFormHasGps(formHasGps)

    // Arm assignment
    const randCfg = schema.settings?.randomization
    if (randCfg?.enabled && (randCfg.arms?.length ?? 0) > 0) {
      const storageKey = `fieldgovern_arm_key_${meta.id}`
      let respondentKey = localStorage.getItem(storageKey)
      if (!respondentKey) {
        respondentKey = uuidv4()
        try { localStorage.setItem(storageKey, respondentKey) } catch { }
      }
      try {
        const { data } = await api.post<{ arm: string }>(`/forms/${meta.id}/assign-arm`, { respondent_key: respondentKey })
        setAssignedArm(data.arm)
      } catch { }
    }

    // Geofence check (client-side warning only) — only when the form has a GPS
    // question, so we never silently read location on a form that doesn't ask for it.
    const geoCfg = schema.settings?.geofence
    if (formHasGps && geoCfg?.enabled && geoCfg.lat != null && geoCfg.lng != null && geoCfg.radius_meters) {
      navigator.geolocation?.getCurrentPosition(pos => {
        const dist = _haversineM(geoCfg.lat!, geoCfg.lng!, pos.coords.latitude, pos.coords.longitude)
        if (dist > geoCfg.radius_meters!) setGeofenceWarning(true)
      }, () => {}, { enableHighAccuracy: true, timeout: 10000 })
    }

    if (schedCtx?.programContext) {
      const pc = schedCtx.programContext as {
        program_id?: string; program_name?: string; scheme_name?: string; questionnaire_id?: string
        participant_type_id?: string; participant_type_name?: string; location_id?: string
      }
      const lc = (schedCtx.locationContext ?? {}) as {
        location_id?: string; district?: string; block?: string; village?: string
      }
      const locId = schedCtx.locationId ?? pc.location_id ?? lc.location_id ?? ''
      setProgramContext({
        program_id: pc.program_id ?? '', program_name: pc.program_name ?? '', scheme_name: pc.scheme_name ?? '',
        questionnaire_id: pc.questionnaire_id ?? '', participant_type_name: pc.participant_type_name ?? '',
        location_id: locId, location_district: lc.district ?? '', location_block: lc.block ?? '', location_village: lc.village ?? '',
      })
      setSelectedLocationId(locId)
      try {
        localStorage.setItem(`fieldgovern_prog_ctx_${meta.id}`, JSON.stringify({
          program_id: pc.program_id, participant_type_id: pc.participant_type_id,
          questionnaire_id: pc.questionnaire_id, location_id: locId,
        }))
      } catch { }
    } else {
      setProgramContext(null); setSelectedLocationId('')
    }
    // Background GPS watch — only when the form has a GPS question. No GPS
    // question → we never start geolocation, so nothing is captured automatically.
    bestGpsRef.current = null
    setGpsAccuracy(null)
    if (bgGpsWatchId.current !== null) navigator.geolocation?.clearWatch(bgGpsWatchId.current)
    bgGpsWatchId.current = null
    if (formHasGps) {
      bgGpsWatchId.current = navigator.geolocation?.watchPosition(
        (pos) => {
          const { latitude: lat, longitude: lng, accuracy } = pos.coords
          if (!bestGpsRef.current || accuracy < bestGpsRef.current.accuracy) {
            bestGpsRef.current = { lat, lng, accuracy }
            setGpsAccuracy(accuracy)
          }
        },
        () => {},
        { enableHighAccuracy: true, maximumAge: 10000 }
      ) ?? null
    }

    setScreen('collecting')
  }

  const stopBgGps = () => {
    if (bgGpsWatchId.current !== null) {
      navigator.geolocation?.clearWatch(bgGpsWatchId.current)
      bgGpsWatchId.current = null
    }
    setGpsAccuracy(null)
  }

  const handleSave = async (draft: SubmissionDraft) => {
    const store = await getStorage()
    await store.saveSubmission({
      id: draft.id, formId: activeForm!.meta.id,
      formVersion: draft.formVersion, data: draft.values,
      gpsOpen: draft.gpsOpen ?? undefined, gpsSubmit: draft.gpsSubmit ?? undefined,
      status: draft.status as 'draft' | 'outbox',
      createdAt: draft.startedAt, updatedAt: new Date().toISOString(),
    })
  }

  // Most recently saved submission's answers for this form, used by FormRenderer
  // to warn on an identical resubmit. Fully local — works offline.
  const getLastSubmission = useCallback(async (): Promise<Record<string, unknown> | null> => {
    if (!activeForm) return null
    const store = await getStorage()
    const subs = await store.listSubmissions(activeForm.meta.id)
    if (subs.length === 0) return null
    const latest = subs.reduce((a, b) => (a.createdAt > b.createdAt ? a : b))
    return latest.data
  }, [activeForm])

  const handleSubmit = async (draft: SubmissionDraft) => {
    stopBgGps()
    if (bestGpsRef.current && !draft.gpsSubmit) {
      draft = { ...draft, gpsSubmit: bestGpsRef.current }
    }
    // Save text data to outbox immediately (fast — IndexedDB)
    await handleSave(draft)
    setOutboxCount(c => c + 1)
    setLastRefCode(refCodeFromId(draft.id))

    // Reflect the upload phase on the confirmation screen. Online → show the
    // uploading animation (syncToServer flips it to 'uploaded' / 'offline' below);
    // offline → say it's saved as a draft and will upload automatically later.
    setUploadState(navigator.onLine ? 'uploading' : 'offline')

    // Show confirmation screen right away — don't block on media compression
    setScreen('submitted')

    // Handle backcheck non-blocking
    if (activeBackcheck) {
      const bc = activeBackcheck
      setActiveBackcheck(null)
      api.post(`/submissions/${bc.original_submission_id}/complete-backcheck`)
        .then(() => setBackchecks(prev => prev.filter(b => b.original_submission_id !== bc.original_submission_id)))
        .catch(() => {})
    }

    // Background: compress photos, queue media, then sync
    ;(async () => {
      const store = await getStorage()
      for (const [fieldName, value] of Object.entries(draft.values)) {
        if (typeof value === 'string' && value.startsWith('data:image/')) {
          const { dataUri: compressed } = await compressImage(value)
          await store.saveMediaItem({
            id: uuidv4(), submissionId: draft.id, fieldName,
            fileType: 'photo', dataUri: compressed, status: 'pending',
            createdAt: new Date().toISOString(),
          })
        } else if (typeof value === 'string' && value.startsWith('data:audio/')) {
          await store.saveMediaItem({
            id: uuidv4(), submissionId: draft.id, fieldName,
            fileType: fieldName === '_audio_audit' ? 'audio_audit' : 'audio', dataUri: value, status: 'pending',
            createdAt: new Date().toISOString(),
          })
        }
      }
      if ('serviceWorker' in navigator) {
        try { const reg = await navigator.serviceWorker.ready; await reg.sync?.register('sync-submissions') } catch { }
      }
      syncToServer()
    })()
  }

  const storedUser = getStoredUser()
  const sidebarItems = getNavItems(storedUser?.role ?? '')

  // Shared layout wrapper with sidebar
  const WithSidebar = ({ children }: { children: React.ReactNode }) => (
    <div className="flex h-screen bg-catalan-bg overflow-hidden">
      <Sidebar items={sidebarItems} role={storedUser?.role} />
      <div className="flex-1 flex flex-col overflow-hidden min-w-0">{children}</div>
    </div>
  )

  // Shared sub-page wrapper
  const SubPage = ({ title, onBack, children }: { title: string; onBack: () => void; children: React.ReactNode }) => (
    <WithSidebar>
      <div className="bg-catalan-surface border-b border-catalan-border sticky top-0 z-10">
        <div className="px-4 sm:px-6 py-3 flex items-center gap-3">
          <button
            onClick={onBack}
            className="flex items-center justify-center w-9 h-9 rounded-lg bg-catalan-hover text-catalan-textMuted hover:text-catalan-primary hover:bg-catalan-primary/10 transition-all flex-shrink-0"
          >
            &larr;
          </button>
          <h1 className="text-lg font-bold text-catalan-text">{title}</h1>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto">
        <div className="px-4 sm:px-6 py-5">{children}</div>
      </div>
    </WithSidebar>
  )

  // Back-check queue screen
  if (screen === 'backchecks') {
    return (
      <SubPage title="Back-checks Assigned to Me" onBack={() => setScreen('list')}>
        <div className="flex justify-end mb-3">
          <button
            onClick={async () => {
              setBackcheckLoading(true)
              try { const { data } = await api.get('/submissions/my-backchecks'); setBackchecks(data) } catch { }
              finally { setBackcheckLoading(false) }
            }}
            disabled={backcheckLoading}
            className="text-xs px-3 py-1.5 rounded-lg border border-catalan-border text-catalan-textMuted hover:text-catalan-primary hover:border-catalan-primary/50 transition-colors disabled:opacity-40"
          >
            {backcheckLoading ? '⏳ Loading…' : '↺ Refresh'}
          </button>
        </div>

        {backcheckLoading ? (
          <div className="text-center py-12 text-catalan-textMuted text-sm">Loading…</div>
        ) : backchecks.length === 0 ? (
          <div className="text-center py-16">
            <div className="text-5xl mb-4"><EmojiIcon e="✅" /></div>
            <p className="text-catalan-textMuted font-semibold">No back-checks pending</p>
            <p className="text-catalan-textMuted text-sm mt-1">Your supervisor will assign back-checks here when needed.</p>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="text-xs text-catalan-textMuted bg-catalan-warning/10 border border-catalan-warning/30 rounded-lg px-3 py-2">
              <EmojiIcon e="⚠" /> Your supervisor flagged {backchecks.length} submission{backchecks.length !== 1 ? 's' : ''} for verification. Open each one, fill the back-check form, and submit.
            </div>
            {backchecks.map(task => {
              const keyFields = task.data_json
                ? Object.entries(task.data_json).filter(([k]) => !k.startsWith('_')).slice(0, 5)
                : []
              return (
                <div key={task.original_submission_id} className="bg-catalan-surface border border-catalan-border rounded-xl p-4 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-semibold text-catalan-text text-sm">{task.form_title ?? 'Survey Submission'}</div>
                      <div className="text-xs text-catalan-textMuted mt-0.5">
                        Submitted: {task.submitted_at ? new Date(task.submitted_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—'}
                      </div>
                    </div>
                    <span className="text-xs px-2 py-0.5 rounded-full bg-catalan-warning/15 text-catalan-warning font-medium flex-shrink-0">Back-check</span>
                  </div>
                  {keyFields.length > 0 && (
                    <div className="bg-catalan-bg rounded-lg p-3 text-xs space-y-1 border border-catalan-border">
                      <div className="text-catalan-textMuted font-medium mb-1.5 uppercase tracking-wide">Original answers (preview)</div>
                      {keyFields.map(([k, v]) => (
                        <div key={k} className="flex gap-2">
                          <span className="text-catalan-textMuted flex-shrink-0 min-w-0 truncate" style={{ maxWidth: '45%' }}>{k}:</span>
                          <span className="text-catalan-text truncate">{String(v)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="text-xs text-catalan-primary font-medium">
                    <EmojiIcon e="📋" /> Back-check form: {task.backcheck_form_title}
                  </div>
                  <button
                    onClick={() => openBackcheckForm(task)}
                    className="w-full text-sm px-4 py-2.5 rounded-lg bg-catalan-primary text-catalan-bg font-semibold hover:opacity-90 transition-opacity"
                  >
                    Open &amp; Fill Back-check →
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </SubPage>
    )
  }

  // History screen
  if (screen === 'history') {
    const statusColors: Record<string, string> = {
      approved: 'text-catalan-success bg-catalan-success/10',
      flagged:  'text-catalan-warning bg-catalan-warning/10',
      rejected: 'text-catalan-error bg-catalan-error/10',
      pending:  'text-catalan-info bg-catalan-info/10',
    }
    return (
      <SubPage title="My Submissions" onBack={() => setScreen('list')}>
        {editMsg && (
          <div className={`mb-4 text-sm px-4 py-2.5 rounded-lg ${editMsg.startsWith('✓') ? 'bg-catalan-success/10 text-catalan-success' : 'bg-catalan-warning/10 text-catalan-warning'}`}>
            {editMsg}
          </div>
        )}
        {loadingHistory ? (
          <div className="text-center py-12 text-catalan-textMuted text-sm">Loading…</div>
        ) : historyError ? (
          <div className="text-center py-16">
            <div className="text-5xl mb-4"><EmojiIcon e="⚠" /></div>
            <p className="text-catalan-textMuted mb-3">{historyError}</p>
            <Button onClick={loadHistory} size="sm">Retry</Button>
          </div>
        ) : myHistory.length === 0 ? (
          <div className="text-center py-16">
            <div className="text-5xl mb-4"><EmojiIcon e="📭" /></div>
            <p className="text-catalan-textMuted">No submissions yet.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {myHistory.map((s) => {
              // Prefer the server-resolved identifier (the form's own
              // is_identifier fields, joined — handles forms with several
              // identifiers, e.g. "household ID · respondent name"). The local
              // guess-a-name-field heuristic is only a last resort for forms
              // with no identifier fields configured at all.
              const beneficiary = s.respondent || extractBeneficiaryName(s.data_json)
              return (
              <div key={s.id} className="bg-catalan-surface border border-catalan-border rounded-xl p-4 flex flex-col gap-3">
                <div className="flex justify-between items-start gap-2">
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-catalan-text text-sm truncate">
                      {beneficiary ?? s.form_title ?? 'Unknown'}
                    </div>
                    <div className="text-xs text-catalan-textMuted mt-0.5 truncate">
                      {s.form_title && beneficiary ? s.form_title : null}
                    </div>
                    <div className="text-xs text-catalan-textMuted mt-0.5 flex items-center gap-2">
                      {s.serial_no && <span className="font-mono">#{s.serial_no}</span>}
                      <span>
                        {s.server_received_at
                          ? new Date(s.server_received_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })
                          : s.local_created_at?.slice(0, 10) ?? '—'}
                      </span>
                    </div>
                  </div>
                  <span className={`text-xs px-2 py-0.5 rounded-full flex-shrink-0 ${statusColors[s.status] ?? 'text-catalan-textMuted bg-catalan-hover'}`}>
                    {s.status ?? 'pending'}
                  </span>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => openSubmissionDetail(s)}
                    className="flex-1 text-xs px-3 py-2 rounded-lg border border-catalan-border text-catalan-textMuted hover:bg-catalan-hover transition-colors font-medium"
                  >
                    <EmojiIcon e="👁" /> View
                  </button>
                  <button
                    onClick={() => openEdit(s)}
                    className="flex-1 text-xs px-3 py-2 rounded-lg border border-catalan-primary/40 text-catalan-primary hover:bg-catalan-primary/10 transition-colors font-medium"
                  >
                    <EmojiIcon e="✏" /> Edit
                  </button>
                </div>
              </div>
            )})}
          </div>
        )}
        {detailLoading && (
          <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center text-white text-sm">Loading…</div>
        )}
        {detailSub && (
          <Suspense fallback={null}>
            <SubmissionDetailModal
              sub={detailSub}
              forms={[{ id: detailSub.form_id, title: detailFormTitle, version: Number(detailSub.form_version) || 1, status: 'active', updated_at: '' }]}
              isEnumerator
              onClose={() => setDetailSub(null)}
              onFlag={async () => {}}
            />
          </Suspense>
        )}
      </SubPage>
    )
  }

  // Drafts screen
  if (screen === 'drafts') {
    return (
      <SubPage title="Saved Drafts" onBack={() => setScreen('list')}>
        {loadingDrafts ? (
          <div className="text-center py-12 text-catalan-textMuted text-sm">Loading drafts…</div>
        ) : drafts.length === 0 ? (
          <div className="text-center py-16">
            <div className="text-5xl mb-4"><EmojiIcon e="📝" /></div>
            <p className="text-catalan-textMuted">No saved drafts.</p>
            <p className="text-catalan-textMuted text-sm mt-1">Start filling a form and save it as a draft to continue later.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {drafts.map(draft => (
              <div key={draft.id} className="bg-catalan-surface border border-catalan-border rounded-xl p-4 flex flex-col gap-3">
                <div className="flex-1 min-w-0">
                  <div className="font-medium text-catalan-text truncate">{draft.formTitle}</div>
                  <div className="text-xs text-catalan-textMuted mt-0.5">
                    Last edited {new Date(draft.updatedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => resumeDraft(draft)}
                    className="flex-1 text-xs px-3 py-2 rounded-lg border border-catalan-primary/40 text-catalan-primary hover:bg-catalan-primary/10 transition-colors font-medium"
                  >
                    Resume
                  </button>
                  <button
                    onClick={() => deleteDraft(draft.id)}
                    className="text-xs px-3 py-2 rounded-lg border border-catalan-error/30 text-catalan-error hover:bg-catalan-error/10 transition-colors"
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </SubPage>
    )
  }

  // Submitted confirmation screen
  if (screen === 'submitted') {
    return (
      <WithSidebar>
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="text-center max-w-sm w-full">
            <div className="text-6xl mb-6"><EmojiIcon e={uploadState === 'offline' ? '📥' : '✅'} /></div>
            <h2 className="text-2xl font-bold text-catalan-success mb-2">Saved!</h2>
            <p className="text-sm text-catalan-textMuted mb-3">Your response has been recorded.</p>

            {lastRefCode && (
              <div className="bg-catalan-hover border border-catalan-border rounded-lg px-3 py-2.5 mb-3 inline-block">
                <div className="text-[10px] text-catalan-textMuted uppercase tracking-wider mb-0.5">Reference code (keep this)</div>
                <div className="text-lg font-mono font-bold text-catalan-text tracking-wider">{lastRefCode}</div>
                <div className="text-[11px] text-catalan-textMuted mt-0.5">Give this to the respondent — needed to withdraw consent later</div>
              </div>
            )}

            {/* Server-upload status */}
            {uploadState === 'uploading' && (
              <div className="inline-flex items-center gap-2 text-xs text-catalan-info bg-catalan-info/10 border border-catalan-info/20 rounded-full px-3 py-1.5 mb-3">
                <span className="w-3.5 h-3.5 border-2 border-catalan-info/40 border-t-catalan-info rounded-full animate-spin" />
                <EmojiIcon e="📡" /> Uploading to server…
              </div>
            )}
            {uploadState === 'uploaded' && (
              <div className="inline-flex items-center gap-2 text-xs text-catalan-success bg-catalan-success/10 border border-catalan-success/20 rounded-full px-3 py-1.5 mb-3">
                <EmojiIcon e="✅" /> Uploaded to server
              </div>
            )}
            {uploadState === 'offline' && (
              <div className="text-xs text-catalan-warning bg-catalan-warning/10 border border-catalan-warning/20 rounded-lg px-3 py-2 mb-3 max-w-xs mx-auto">
                <div className="font-medium flex items-center justify-center gap-1.5">
                  <EmojiIcon e="📴" /> No internet — saved as a draft
                </div>
                <div className="mt-1 text-catalan-textMuted">
                  It will upload automatically when you’re back online. <EmojiIcon e="⏳" />
                  {recoveryPubKey && <> Tip: next time tap <span className="font-medium">💾 Submit &amp; download</span> to keep a backup file too.</>}
                </div>
              </div>
            )}
            {uploadState === 'idle' && (
              <div className="inline-flex items-center gap-2 text-xs text-catalan-info bg-catalan-info/10 border border-catalan-info/20 rounded-full px-3 py-1.5 mb-3">
                <span className="w-1.5 h-1.5 rounded-full bg-catalan-info animate-pulse" />
                Syncing to server in background…
              </div>
            )}
            {downloadState !== 'idle' && (
              <div className={`inline-flex items-center gap-2 text-xs rounded-full px-3 py-1.5 mb-8 ${
                downloadState === 'downloading' ? 'text-catalan-info bg-catalan-info/10 border border-catalan-info/20'
                : downloadState === 'done'      ? 'text-catalan-success bg-catalan-success/10 border border-catalan-success/20'
                : 'text-catalan-warning bg-catalan-warning/10 border border-catalan-warning/20'
              }`}>
                {downloadState === 'downloading' && <><span className="w-1.5 h-1.5 rounded-full bg-catalan-info animate-pulse" /> Submitted — downloading your backup file…</>}
                {downloadState === 'done'        && <><EmojiIcon e="💾" /> Backup file saved to this device</>}
                {downloadState === 'error'       && <><EmojiIcon e="⚠" /> Backup download failed — your response is still saved</>}
              </div>
            )}
            {downloadState === 'idle' && <div className="mb-8" />}
            <div className="flex gap-3 flex-col sm:flex-row">
              <Button onClick={() => setScreen('list')} size="lg">Submit Another Application</Button>
              <Button onClick={() => window.location.href = homeForRole(storedUser?.role ?? 'enumerator')} variant="secondary" size="lg">Go to Forms</Button>
            </div>
          </div>
        </div>
      </WithSidebar>
    )
  }

  // Edit existing submission screen
  if (screen === 'editing' && activeForm && editingSubmission) {
    const editDraft: SubmissionDraft = {
      id: editingSubmission.id,
      formVersion: activeForm.meta.version,
      values: editingSubmission.dataJson,
      gpsOpen: null,
      gpsSubmit: null,
      status: 'draft',
      startedAt: new Date().toISOString(),
    }
    return (
      <div className="h-[100dvh] flex flex-col">
        <FormRenderer
          schema={activeForm.schema}
          onSave={async () => {}}
          onSaveExit={handleEditSaveExit}
          onSubmit={handleEditSubmit}
          initialDraft={editDraft}
          onCancel={() => { setScreen('history'); setEditingSubmission(null); setActiveForm(null) }}
        />
      </div>
    )
  }

  // Beneficiary list screen
  if (showBeneficiaryList && activeForm) {
    return (
      <BeneficiaryListScreen
        formTitle={activeForm.meta.title}
        formId={activeForm.meta.id}
        userId={storedUser?.id ?? ''}
        onSelect={handleBeneficiarySelect}
        onBack={() => { setShowBeneficiaryList(false); setRosterEntries([]); setActiveForm(null) }}
      />
    )
  }

  // Form collection screen
  if (screen === 'collecting' && activeForm) {
    const clearProg = () => { setProgramContext(null); setSelectedLocationId(''); setAssignedArm(null); setGeofenceWarning(false); setRosterInitialValues(null) }
    return (
      <div className="flex flex-col h-[100dvh]">
        {assignedArm && (
          <div className="bg-catalan-primary text-catalan-bg px-4 py-2 text-xs font-medium shrink-0 z-50 flex items-center gap-2">
            <span><EmojiIcon e="📊" /> Arm: {assignedArm}</span>
          </div>
        )}
        {/* GPS accuracy indicator — only shown when the form captures GPS */}
        {activeFormHasGps && (
        <div className={`px-4 py-1.5 text-xs shrink-0 z-50 flex items-center gap-2 transition-colors ${
          gpsAccuracy === null
            ? 'bg-catalan-textMuted/10 text-catalan-textMuted'
            : gpsAccuracy <= 10 ? 'bg-catalan-success/10 text-catalan-success'
            : gpsAccuracy <= 30 ? 'bg-catalan-warning/10 text-catalan-warning'
            : 'bg-catalan-error/10 text-catalan-error'
        }`}>
          <span>{gpsAccuracy === null ? <><EmojiIcon e="📡" /> Acquiring GPS…</> : gpsAccuracy <= 10 ? <><EmojiIcon e="📍" /> GPS locked</> : gpsAccuracy <= 30 ? <><EmojiIcon e="📡" /> GPS: fair signal</> : <><EmojiIcon e="⚠" /> GPS: weak signal</>}</span>
          {gpsAccuracy !== null && <span className="font-medium">±{Math.round(gpsAccuracy)}m</span>}
          {gpsAccuracy !== null && gpsAccuracy > 30 && <span className="text-[10px] opacity-75">· Move to open sky for better accuracy</span>}
        </div>
        )}
        {geofenceWarning && (
          <div className="bg-catalan-warning/20 border-b border-catalan-warning/40 text-catalan-warning px-4 py-2 text-xs shrink-0 z-50 flex items-center gap-2">
            <span><EmojiIcon e="⚠" /> You are outside the designated survey area. Submissions will be flagged.</span>
          </div>
        )}
        {programContext && (
          <div className="bg-blue-700 text-white px-4 py-2 text-xs flex items-center gap-3 flex-wrap shrink-0 z-50">
            <span className="font-medium truncate">
              <EmojiIcon e="🗂" /> {programContext.scheme_name ? `${programContext.scheme_name} › ` : ''}{programContext.program_name}
              {programContext.participant_type_name ? ` · ${programContext.participant_type_name}` : ''}
            </span>
            {programContext.location_id ? (
              <span className="text-blue-200 truncate"><EmojiIcon e="📍" /> {[programContext.location_district, programContext.location_block, programContext.location_village].filter(Boolean).join(' › ')}</span>
            ) : (
              <select className="ml-auto text-blue-900 bg-white text-xs rounded px-2 py-0.5 border-0 max-w-[50vw] truncate"
                value={selectedLocationId}
                onChange={e => {
                  const lid = e.target.value
                  setSelectedLocationId(lid)
                  const loc = locations.find((l) => l.id === lid)
                  if (loc) setProgramContext(p => p ? { ...p, location_id: lid, location_district: loc.district, location_block: loc.block, location_village: loc.village } : p)
                  try {
                    const raw = localStorage.getItem(`fieldgovern_prog_ctx_${activeForm.meta.id}`)
                    const ctx = raw ? JSON.parse(raw) : {}
                    localStorage.setItem(`fieldgovern_prog_ctx_${activeForm.meta.id}`, JSON.stringify({ ...ctx, location_id: lid }))
                  } catch { }
                }}>
                <option value=""><EmojiIcon e="📍" /> Pick collection location…</option>
                {locations.map((l) => <option key={l.id} value={l.id}>{[l.district, l.block, l.village].filter(Boolean).join(' › ')}</option>)}
              </select>
            )}
          </div>
        )}
        <div className="flex-1 min-h-0">
          <FormRenderer
            schema={activeForm.schema}
            onSave={handleSave}
            onSaveExit={(draft) => {
              // Fire-and-forget server backup of the half-filled form. Never blocks
              // exit; failures (offline) are fine — the local draft is the source of truth.
              if (!activeForm) return
              api.put('/submissions/draft', {
                local_id: draft.id,
                form_id: activeForm.meta.id,
                form_version: draft.formVersion,
                data_json: draft.values,
                gps_open: draft.gpsOpen ?? null,
                gps_submit: draft.gpsSubmit ?? null,
                local_created_at: draft.startedAt,
              }).catch(() => {})
            }}
            onSubmit={async (draft) => { setDownloadState('idle'); await handleSubmit(draft); clearProg() }}
            formId={activeForm.meta.id}
            getLastSubmission={getLastSubmission}
            onSubmitAndDownload={recoveryPubKey && activeForm ? async (draft) => {
              // Submit FIRST — gets the response into the outbox and onto the
              // "Saved!" screen before the slower encrypt/download, so the
              // enumerator sees it's recorded and doesn't re-tap. Then save the
              // encrypted backup file (same id as the outbox record so a later
              // recovery dedups cleanly).
              setDownloadState('downloading')
              await handleSubmit(draft); clearProg()
              try {
                const cap = await makeCapsule(
                  recoveryPubKey,
                  {
                    data_json: draft.values,
                    qa: buildQA(activeForm.schema, draft.values),   // full question + answer detail
                    form_title: activeForm.meta.title,
                    form_version: draft.formVersion,
                    gps_open: draft.gpsOpen ?? null,
                    gps_submit: draft.gpsSubmit ?? null,
                    saved_at: new Date().toISOString(),
                  },
                  { id: draft.id, form_id: activeForm.meta.id },
                )
                const safe = (activeForm.meta.title || 'form').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
                downloadBlob(capsuleFileBlob([cap]), `${safe}-response-${draft.id.slice(0, 8)}.fgresp`)
                setDownloadState('done')
              } catch (e) { console.error('[FieldApp] submit+download backup failed', e); setDownloadState('error') }
            } : undefined}
            initialDraft={resumingDraft ?? (rosterInitialValues ? {
              id: uuidv4(),
              formVersion: activeForm.meta.version,
              values: rosterInitialValues,
              gpsOpen: null,
              gpsSubmit: null,
              status: 'draft',
              startedAt: new Date().toISOString(),
            } : undefined)}
            onCancel={() => { stopBgGps(); setScreen('list'); setActiveForm(null); setResumingDraft(null); setRosterInitialValues(null); clearProg() }}
          />
        </div>
      </div>
    )
  }

  // ── Main form list screen ────────────────────────────────────────────────
  return (
    <WithSidebar>
    <div className="flex-1 flex flex-col overflow-hidden min-w-0">

      {/* ── Top header ── */}
      <div className="bg-catalan-surface border-b border-catalan-border sticky top-0 z-10">
        <div className="w-full px-4 sm:px-6">
          {/* Row 1: logo + nav actions */}
          <div className="flex justify-between items-center py-3 gap-4">
            <div className="flex items-center gap-3">
              <div>
                <h1 className="text-lg font-bold text-catalan-text leading-tight">FieldGovern</h1>
                {myStats !== null && (
                  <p className="text-xs text-catalan-textMuted hidden sm:block">
                    {myStats.today} today · {myStats.total} total · {outboxCount} pending
                  </p>
                )}
              </div>
              {isOffline && (
                <span className="text-xs text-catalan-warning bg-catalan-warning/10 px-2 py-1 rounded-full font-medium hidden sm:inline">
                  <EmojiIcon e="📡" /> Offline
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {isOffline && (
                <span className="text-xs text-catalan-warning bg-catalan-warning/10 px-2 py-1 rounded-full font-medium sm:hidden">
                  <EmojiIcon e="📡" />
                </span>
              )}
              {/* Back-checks — always visible; badge shows count */}
              <button
                onClick={() => setScreen('backchecks')}
                className={`flex items-center gap-1.5 text-xs px-3 py-2 rounded-lg border transition-all font-medium ${
                  backchecks.length > 0
                    ? 'bg-catalan-warning/10 border-catalan-warning/40 text-catalan-warning hover:bg-catalan-warning/20'
                    : 'bg-catalan-hover border-catalan-border text-catalan-textMuted hover:text-catalan-primary hover:border-catalan-primary/50'
                }`}
                title="Back-check queue"
              >
                <span><EmojiIcon e="🔁" /></span>
                <span className="hidden sm:inline">Back-checks</span>
                {backchecks.length > 0 && (
                  <span className="bg-catalan-warning text-white text-[10px] font-bold rounded-full px-1.5 leading-4">{backchecks.length}</span>
                )}
              </button>
              <button
                onClick={() => { loadHistory(); setScreen('history') }}
                className="flex items-center gap-1.5 text-xs px-3 py-2 rounded-lg bg-catalan-hover border border-catalan-border text-catalan-textMuted hover:text-catalan-primary hover:border-catalan-primary/50 transition-all"
                title="My submissions"
              >
                <span><EmojiIcon e="📋" /></span>
                <span className="hidden sm:inline">History</span>
              </button>
              <button
                onClick={() => { loadDrafts(); setScreen('drafts') }}
                className="flex items-center gap-1.5 text-xs px-3 py-2 rounded-lg bg-catalan-hover border border-catalan-border text-catalan-textMuted hover:text-catalan-primary hover:border-catalan-primary/50 transition-all"
                title="Saved drafts"
              >
                <span><EmojiIcon e="📝" /></span>
                <span className="hidden sm:inline">Drafts</span>
                {drafts.length > 0 && (
                  <span className="bg-catalan-primary text-catalan-bg text-[10px] font-bold rounded-full px-1.5 leading-4">{drafts.length}</span>
                )}
              </button>
              <button
                onClick={handleRefreshForms}
                disabled={refreshing || isOffline}
                className="flex items-center gap-1.5 text-xs px-3 py-2 rounded-lg bg-catalan-hover border border-catalan-border text-catalan-textMuted hover:text-catalan-primary hover:border-catalan-primary/50 transition-all disabled:opacity-40"
                title="Refresh forms"
              >
                <span>{refreshing ? '⏳' : '↻'}</span>
                <span className="hidden sm:inline">Refresh</span>
              </button>
              {recoveryPubKey && (
                <>
                  <button
                    onClick={() => recoverInputRef.current?.click()}
                    className="flex items-center gap-1.5 text-xs px-3 py-2 rounded-lg bg-catalan-hover border border-catalan-border text-catalan-textMuted hover:text-catalan-primary hover:border-catalan-primary/50 transition-all"
                    title="Recover responses from a saved .fgresp backup file"
                  >
                    <span><EmojiIcon e="🛟" /></span>
                    <span className="hidden sm:inline">Recover</span>
                  </button>
                  <input ref={recoverInputRef} type="file" accept=".fgresp,application/octet-stream" multiple className="hidden"
                    onChange={e => handleRecoverFiles(e.target.files)} />
                </>
              )}
            </div>
          </div>

          {/* Row 2: sync status */}
          {(outboxCount > 0 || mediaQueueCount > 0 || failedMediaCount > 0 || syncMsg) && (
            <div className="flex gap-2 items-center flex-wrap pb-3">
              {(outboxCount > 0 || mediaQueueCount > 0) && (
                <button
                  onClick={syncToServer}
                  className="text-catalan-warning bg-catalan-warning/10 px-3 py-1 rounded-full border border-catalan-warning/30 hover:bg-catalan-warning/20 transition-colors text-xs font-medium"
                >
                  <EmojiIcon e="↑" /> Sync {outboxCount > 0 ? `${outboxCount}` : ''}{mediaQueueCount > 0 ? ` · ${mediaQueueCount} photos` : ''}
                </button>
              )}
              {failedMediaCount > 0 && (
                <button
                  onClick={retryFailedMedia}
                  disabled={retryingMedia}
                  className="text-catalan-error bg-catalan-error/10 px-3 py-1 rounded-full border border-catalan-error/30 hover:bg-catalan-error/20 transition-colors text-xs disabled:opacity-50"
                >
                  {retryingMedia ? '⏳' : `${failedMediaCount} failed`}
                </button>
              )}
              {recoveryPubKey && outboxCount > 0 && (
                <button
                  onClick={handleBackup}
                  className="text-catalan-primary bg-catalan-primary/10 px-3 py-1 rounded-full border border-catalan-primary/30 hover:bg-catalan-primary/20 transition-colors text-xs font-medium"
                  title="Save an encrypted backup file of unsynced responses to this device"
                >
                  <EmojiIcon e="💾" /> Backup
                </button>
              )}
              {syncMsg && <span className="text-catalan-info text-xs">{syncMsg}</span>}
            </div>
          )}
        </div>
      </div>

      {/* Low storage banner */}
      {lowStorage && (
        <div className="bg-catalan-warning/10 border-b border-catalan-warning/30 text-catalan-warning text-xs px-4 py-2.5 flex items-center gap-2">
          <div className="w-full w-full flex items-center gap-2">
            <span><EmojiIcon e="⚠" /></span>
            <span><strong>Low storage.</strong> Sync now and free space on your device.</span>
          </div>
        </div>
      )}

      {/* iOS Safari storage-eviction warning */}
      {showIosWarning && (
        <div className="bg-catalan-warning/10 border-b border-catalan-warning/30 text-catalan-warning text-xs px-4 py-2.5 flex items-center gap-2">
          <span><EmojiIcon e="⚠" /></span>
          <span className="flex-1"><strong>Add this app to your Home Screen</strong> — Safari can otherwise delete unsynced offline responses under storage pressure. Tap Share → Add to Home Screen, then open it from there.</span>
          <button onClick={dismissIosWarning} className="text-catalan-warning hover:opacity-70 flex-shrink-0 px-1">✕</button>
        </div>
      )}

      {/* ── Main content ── */}
      <div className="flex-1 overflow-y-auto">
        <div className="w-full px-4 sm:px-6 py-5">

          {/* Desktop 2-col: forms on left, sidebar on right */}
          <div className="lg:grid lg:grid-cols-[1fr_280px] lg:gap-6">

            {/* ── Left: Schedules + Forms ── */}
            <div>
              {/* Schedules */}
              {schedules.length > 0 && (
                <div className="mb-6">
                  <h2 className="text-xs font-semibold text-catalan-textMuted uppercase tracking-wider mb-3">Your Schedules</h2>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2 gap-3">
                    {schedules.filter(s => s.status === 'active' || s.status === 'upcoming').map((s) => {
                      const pc = s.program_context; const lc = s.location_context
                      const formMeta = forms.find(f => f.id === s.form_id) ?? { id: s.form_id, title: s.form_title, version: 1 }
                      return (
                        <div key={s.id} className="bg-catalan-surface border border-catalan-border rounded-xl p-4">
                          {pc && (
                            <div className="flex items-center gap-1.5 text-xs text-blue-600 bg-blue-50 rounded-lg px-2 py-1 mb-2 flex-wrap">
                              <span><EmojiIcon e="🗂" /> {pc.scheme_name ? `${pc.scheme_name} › ` : ''}{pc.program_name}</span>
                              {pc.participant_type_name && <span>· <EmojiIcon e="👤" /> {pc.participant_type_name}</span>}
                              {lc && <span>· <EmojiIcon e="📍" /> {[lc.district, lc.block, lc.village].filter(Boolean).join(' › ')}</span>}
                            </div>
                          )}
                          <div className="flex justify-between items-start gap-2">
                            <div className="flex-1 min-w-0">
                              <h3 className="font-semibold text-catalan-text text-sm mb-1 truncate">{s.form_title}</h3>
                              <p className="text-xs text-catalan-textMuted">
                                {s.location && <span>{s.location} · </span>}
                                {s.start_date} → {s.end_date}
                                {s.target_count > 0 && <span> · <EmojiIcon e="🎯" /> {s.target_count}</span>}
                              </p>
                              {s.notes && <p className="text-xs text-catalan-textMuted italic mt-1 truncate">{s.notes}</p>}
                            </div>
                            <div className="flex flex-col items-end gap-2">
                              <span className={`text-xs px-2 py-0.5 rounded-full flex-shrink-0 font-medium ${
                                s.status === 'active' ? 'bg-catalan-success/10 text-catalan-success' : 'bg-catalan-info/10 text-catalan-info'
                              }`}>{s.status}</span>
                              <button onClick={() => openForm(formMeta, pc ? { programContext: pc as Record<string, unknown>, locationContext: lc as Record<string, unknown> | undefined, locationId: s.location_id ?? undefined } : undefined)}
                                className="text-xs px-3 py-1 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors">
                                Collect →
                              </button>
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {/* Forms */}
              <div className="flex items-center justify-between mb-3">
                <h2 className="text-xs font-semibold text-catalan-textMuted uppercase tracking-wider">
                  {loading ? 'Loading forms…' : `Your Forms (${forms.length})`}
                </h2>
              </div>

              {loading && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {[1,2,3,4].map(i => (
                    <div key={i} className="h-20 bg-catalan-surface border border-catalan-border rounded-xl animate-pulse" />
                  ))}
                </div>
              )}

              {!loading && forms.length === 0 && (
                <div className="text-center py-16 bg-catalan-surface border border-catalan-border rounded-xl">
                  <div className="text-5xl mb-4"><EmojiIcon e="📋" /></div>
                  {formsError ? (
                    <p className="text-catalan-warning font-medium">{formsError}</p>
                  ) : (storedUser?.role === 'enumerator') ? (
                    <>
                      <p className="text-catalan-textMuted font-medium">No forms assigned yet</p>
                      <p className="text-catalan-textMuted text-sm mt-1">Your supervisor will assign forms to you.</p>
                    </>
                  ) : (
                    <>
                      <p className="text-catalan-textMuted font-medium">No active forms yet</p>
                      <p className="text-catalan-textMuted text-sm mt-1">Create and activate a form in Form Builder to start collecting.</p>
                    </>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {forms.map(f => (
                  <button
                    key={f.id}
                    onClick={() => handleFormCardClick(f)}
                    className="w-full p-4 bg-catalan-surface border border-catalan-border rounded-xl hover:border-catalan-primary hover:bg-catalan-primary/5 active:scale-[0.99] transition-all duration-150 text-left group"
                  >
                    <div className="flex justify-between items-center gap-3">
                      <div className="flex-1 min-w-0">
                        <div className="font-semibold text-catalan-text group-hover:text-catalan-primary transition-colors truncate text-sm">{f.title}</div>
                        <div className="text-xs text-catalan-textMuted mt-0.5">Version {f.version}</div>
                      </div>
                      <span className="text-catalan-primary text-lg group-hover:translate-x-1 transition-transform duration-200 flex-shrink-0">&rarr;</span>
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* ── Right sidebar (desktop) / Bottom section (mobile) ── */}
            <div className="mt-6 lg:mt-0 space-y-4">

              {/* Stats */}
              {myStats !== null && (
                <div className="bg-catalan-surface border border-catalan-border rounded-xl p-4">
                  <h3 className="text-xs font-semibold text-catalan-textMuted uppercase tracking-wider mb-3">Your Progress</h3>
                  <div className="grid grid-cols-3 lg:grid-cols-1 gap-3">
                    {[
                      { label: 'Today', value: myStats.today, color: 'text-catalan-primary' },
                      { label: 'All time', value: myStats.total, color: 'text-catalan-success' },
                      { label: 'Pending sync', value: outboxCount, color: 'text-catalan-warning' },
                    ].map(({ label, value, color }) => (
                      <div key={label} className="flex lg:flex-row flex-col lg:items-center lg:justify-between items-center text-center lg:text-left">
                        <span className="text-xs text-catalan-textMuted lg:order-1 order-2">{label}</span>
                        <span className={`text-2xl lg:text-xl font-bold ${color} lg:order-2 order-1`}>{value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Quick actions */}
              <div className="bg-catalan-surface border border-catalan-border rounded-xl p-4">
                <h3 className="text-xs font-semibold text-catalan-textMuted uppercase tracking-wider mb-3">Quick Actions</h3>
                <div className="space-y-2">
                  <button
                    onClick={() => { loadHistory(); setScreen('history') }}
                    className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg bg-catalan-hover hover:bg-catalan-primary/10 hover:text-catalan-primary text-catalan-text text-sm transition-colors text-left"
                  >
                    <span><EmojiIcon e="📋" /></span> My Submissions
                  </button>
                  <button
                    onClick={() => { loadDrafts(); setScreen('drafts') }}
                    className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg bg-catalan-hover hover:bg-catalan-primary/10 hover:text-catalan-primary text-catalan-text text-sm transition-colors text-left"
                  >
                    <span><EmojiIcon e="📝" /></span> Saved Drafts
                    {drafts.length > 0 && <span className="ml-auto bg-catalan-primary text-catalan-bg text-xs font-bold rounded-full px-2 py-0.5">{drafts.length}</span>}
                  </button>
                  <button
                    onClick={() => setScreen('backchecks')}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm transition-colors text-left ${
                      backchecks.length > 0
                        ? 'bg-catalan-warning/10 hover:bg-catalan-warning/20 text-catalan-warning font-medium'
                        : 'bg-catalan-hover hover:bg-catalan-primary/10 hover:text-catalan-primary text-catalan-text'
                    }`}
                  >
                    <span><EmojiIcon e="🔁" /></span> Back-checks
                    {backchecks.length > 0
                      ? <span className="ml-auto bg-catalan-warning text-white text-xs font-bold rounded-full px-2 py-0.5">{backchecks.length}</span>
                      : <span className="ml-auto text-xs text-catalan-textMuted">0</span>
                    }
                  </button>
                  <button
                    onClick={handleCacheTiles}
                    disabled={cachingTiles}
                    className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg bg-catalan-hover hover:bg-catalan-primary/10 hover:text-catalan-primary text-catalan-textMuted text-sm transition-colors text-left disabled:opacity-50"
                  >
                    <span><EmojiIcon e="🗺" /></span>
                    {cachingTiles ? 'Caching map…' : 'Cache map offline'}
                  </button>
                </div>
                {tilesCacheMsg && <p className="text-xs text-catalan-info mt-2 px-1">{tilesCacheMsg}</p>}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    </WithSidebar>
  )
}

function dataUriToBlob(dataUri: string): Blob {
  const [header, base64] = dataUri.split(',')
  const mime = header.match(/:(.*?);/)?.[1] ?? 'application/octet-stream'
  const bytes = atob(base64)
  const arr = new Uint8Array(bytes.length)
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i)
  return new Blob([arr], { type: mime })
}
