import { useState, useRef, useEffect, lazy, Suspense } from 'react'
import type { FormField } from '@/types/form'
import { labelCls, hintCls, captureButtonCls, fieldErrorCls, requiredCls } from './styles'
import EmojiIcon from '@/components/EmojiIcon'

const MiniMap = lazy(() => import('./MiniMap'))

interface GpsValue { lat: number; lng: number; accuracy: number }
interface Props { field: FormField; value: GpsValue | null; onChange: (v: GpsValue | null) => void }

export default function GpsField({ field, value, onChange }: Props) {
  const [loading, setLoading] = useState(false)
  const [watching, setWatching] = useState(false)
  const [error, setError] = useState('')
  const watchIdRef = useRef<number | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const valueRef = useRef(value)
  valueRef.current = value

  const stopWatch = () => {
    if (watchIdRef.current != null) {
      navigator.geolocation.clearWatch(watchIdRef.current)
      watchIdRef.current = null
    }
    setWatching(false)
  }

  useEffect(() => () => stopWatch(), [])

  const capture = () => {
    stopWatch()
    setLoading(true)
    setError('')
    watchIdRef.current = navigator.geolocation.watchPosition(
      pos => {
        setLoading(false)
        setWatching(true)
        const next = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: Math.round(pos.coords.accuracy),
        }
        // Weak signal is still recorded as an approximate fix; a later,
        // more accurate fix during the survey overwrites it — never discarded.
        const current = valueRef.current
        if (!current || next.accuracy <= current.accuracy) {
          onChangeRef.current(next)
        }
      },
      err => {
        // No fix at all yet (e.g. permission denied) — only then surface an error.
        if (!valueRef.current) setError(err.message)
        setLoading(false)
        stopWatch()
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    )
  }

  return (
    <div>
      <label className={labelCls}>
        {field.label}
        {field.required && <span className={requiredCls}> *</span>}
      </label>
      {field.hint && <div className={hintCls}>{field.hint}</div>}

      <div className="flex gap-2">
        <button onClick={capture} disabled={loading || watching} className={captureButtonCls}>
          <span className="text-3xl"><EmojiIcon e="📍" /></span>
          <span>{loading ? 'Getting location…' : watching ? 'Improving accuracy…' : value ? 'Retake GPS' : 'Capture GPS'}</span>
        </button>
        {watching && (
          <button
            onClick={stopWatch}
            className="flex-shrink-0 text-xs px-2.5 py-1.5 rounded-lg border border-catalan-border text-catalan-text-secondary hover:bg-catalan-surface transition-colors"
            title="Stop improving accuracy and keep the current fix"
          >
            Stop
          </button>
        )}
      </div>

      {value && (
        <div className="flex items-center gap-2 mt-2">
          <div className="text-catalan-success text-sm flex-1">
            {value.lat.toFixed(6)}, {value.lng.toFixed(6)} · ±{value.accuracy}m
          </div>
          <button
            onClick={() => { stopWatch(); onChange(null) }}
            className="flex-shrink-0 text-xs px-2.5 py-1.5 rounded-lg border border-catalan-error/30 text-catalan-error hover:bg-catalan-error/10 transition-colors"
            title="Clear GPS"
          >
            × Clear
          </button>
        </div>
      )}
      {value && (
        <Suspense fallback={<div className="mt-2 h-[200px] bg-catalan-surface rounded-lg animate-pulse" />}>
          <MiniMap lat={value.lat} lng={value.lng} accuracy={value.accuracy} />
        </Suspense>
      )}
      {error && <div className={fieldErrorCls}>{error}</div>}
    </div>
  )
}
