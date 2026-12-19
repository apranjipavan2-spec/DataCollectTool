import type { FormField } from '@/types/form'
import { labelCls, hintCls, numberInputCls, fieldHintCls, requiredCls } from './styles'

interface Props { field: FormField; value: string; onChange: (v: string) => void }

export default function NumberField({ field, value, onChange }: Props) {
  // An explicit digit-length limit always wins. Otherwise, a non-negative max
  // (e.g. a phone-number field built as min=5999999999/max=9999999999, the
  // common pre-existing pattern before the digit-limit field existed) implies
  // its own digit count — once that many digits are typed, no value could be
  // in range anyway, so cap there too instead of silently accepting overflow.
  const digitLength = field.digitLength ?? (field.max !== undefined && field.max >= 0 ? String(Math.trunc(field.max)).length : undefined)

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
      {field.digitLength !== undefined && (
        <div className={fieldHintCls}>{typedDigits} / {field.digitLength} digits</div>
      )}
    </div>
  )
}
