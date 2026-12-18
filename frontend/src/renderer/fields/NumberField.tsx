import type { FormField } from '@/types/form'
import { labelCls, hintCls, numberInputCls, fieldHintCls, requiredCls } from './styles'

interface Props { field: FormField; value: string; onChange: (v: string) => void }

export default function NumberField({ field, value, onChange }: Props) {
  const digitLength = field.digitLength

  const handleChange = (raw: string) => {
    if (!digitLength) { onChange(raw); return }
    // Hard cap: once `digitLength` digits have been typed, further digits are dropped —
    // the field simply won't accept more, no error shown yet (that only happens on Next).
    let digitCount = 0
    let cut = raw.length
    for (let i = 0; i < raw.length; i++) {
      if (/[0-9]/.test(raw[i])) {
        digitCount++
        if (digitCount === digitLength) { cut = i + 1; break }
      }
    }
    onChange(raw.slice(0, cut))
  }

  const typedDigits = digitLength ? String(value ?? '').replace(/[^0-9]/g, '').length : 0

  return (
    <div>
      <label className={labelCls}>
        {field.label}
        {field.required && <span className={requiredCls}> *</span>}
      </label>
      {field.hint && <div className={hintCls}>{field.hint}</div>}
      <input
        className={numberInputCls}
        type="number"
        inputMode="numeric"
        min={field.min}
        max={field.max}
        value={value ?? ''}
        onChange={e => handleChange(e.target.value)}
        placeholder="0"
      />
      {(field.min !== undefined || field.max !== undefined) && (
        <div className={fieldHintCls}>
          {field.min !== undefined && `Min: ${field.min}`}
          {field.min !== undefined && field.max !== undefined && ' · '}
          {field.max !== undefined && `Max: ${field.max}`}
        </div>
      )}
      {digitLength !== undefined && (
        <div className={fieldHintCls}>{typedDigits} / {digitLength} digits</div>
      )}
    </div>
  )
}
