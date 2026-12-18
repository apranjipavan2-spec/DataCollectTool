import { useState } from 'react'
import type { FormField } from '@/types/form'
import TextField          from '@/renderer/fields/TextField'
import NumberField        from '@/renderer/fields/NumberField'
import SingleChoiceField  from '@/renderer/fields/SingleChoiceField'
import MultipleChoiceField from '@/renderer/fields/MultipleChoiceField'
import DateTimeField      from '@/renderer/fields/DateTimeField'
import GpsField           from '@/renderer/fields/GpsField'
import PhotoField         from '@/renderer/fields/PhotoField'
import AudioField         from '@/renderer/fields/AudioField'
import BarcodeField       from '@/renderer/fields/BarcodeField'
import RatingField        from '@/renderer/fields/RatingField'
import NoteField          from '@/renderer/fields/NoteField'
import SignatureField     from '@/renderer/fields/SignatureField'

interface Props {
  field: FormField
  onClose: () => void
}

/** How the question currently being edited will actually look at fill time —
 * reuses the same per-type field components FormRenderer uses, with local
 * throwaway state. Not a full-form preview (no skip logic, no consent, no save). */
export default function FieldLivePreview({ field, onClose }: Props) {
  const [value, setValue] = useState<unknown>(
    field.type === 'multiple_choice' ? [] : field.type === 'gps' || field.type === 'photo' || field.type === 'audio' || field.type === 'signature' || field.type === 'rating' ? null : ''
  )

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="bg-catalan-bg rounded-2xl shadow-xl w-full max-w-lg max-h-[85vh] overflow-y-auto"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3 border-b border-catalan-border sticky top-0 bg-catalan-bg">
          <span className="text-sm font-medium text-catalan-textMuted">👁 How this looks when filling the form</span>
          <button onClick={onClose} className="text-catalan-textMuted hover:text-catalan-text text-lg leading-none" title="Close">✕</button>
        </div>
        <div className="p-6">
          {field.type === 'text' && <TextField field={field} value={value as string} onChange={setValue} />}
          {(field.type === 'number' || field.type === 'decimal') && <NumberField field={field} value={value as string} onChange={setValue} />}
          {field.type === 'single_choice' && <SingleChoiceField field={field} value={value as string} onChange={setValue} />}
          {field.type === 'multiple_choice' && <MultipleChoiceField field={field} value={value as string[]} onChange={setValue} />}
          {(field.type === 'date' || field.type === 'time') && <DateTimeField field={field} value={value as string} onChange={setValue} />}
          {field.type === 'gps' && <GpsField field={field} value={value as { lat: number; lng: number; accuracy: number } | null} onChange={setValue} />}
          {field.type === 'photo' && <PhotoField field={field} value={value as string | null} onChange={setValue} />}
          {field.type === 'audio' && <AudioField field={field} value={value as string | null} onChange={setValue} submissionId="preview" />}
          {field.type === 'barcode' && <BarcodeField field={field} value={value as string} onChange={setValue} />}
          {field.type === 'rating' && <RatingField field={field} value={value as number | null} onChange={setValue} />}
          {field.type === 'note' && <NoteField field={field} />}
          {field.type === 'signature' && <SignatureField field={field} value={value as string | null} onChange={setValue} />}
          {(field.type === 'repeat_group' || field.type === 'calculated') && (
            <div className="text-sm text-catalan-textMuted">
              {field.label || 'Untitled question'}
              <div className="mt-2 text-xs opacity-70">
                {field.type === 'calculated' ? 'Auto-calculated from other answers — preview not available here.' : 'Repeat groups are previewed inside the full form preview.'}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
