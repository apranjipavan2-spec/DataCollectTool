import { useState, useEffect, useCallback, useRef } from 'react'
import Select from '@/components/Select'
import { Button } from '@/components/ui'
import api, { getStoredUser } from '@/lib/api'
import { getAllFieldsInOrder } from '@/lib/formUtils'
import type { FormSchema, FieldOption } from '@/types/form'

interface Form { id: string; title: string }

interface Category { value: string; count: number }

interface ColumnSummary {
  field: string
  label: string
  total_rows: number
  categories: Category[]
  other_count: number
  distinct_count: number
}

interface ColumnOption { key: string; label: string; group: 'Metadata' | 'Form Answers' }

type TableSize = 'sm' | 'md' | 'lg'

interface CustomTable {
  id: string
  formId: string
  formTitle: string
  field: string
  title: string
  size: TableSize
  summary: ColumnSummary | null
  /** Choice-field option codes -> their human label, so the table shows what
   * the respondent picked, not the raw stored code (e.g. "yes" not "opt_3"). */
  options?: FieldOption[]
  loading: boolean
  error: string
}

/** value stored in data_json -> the label a respondent actually saw for it. */
function categoryLabel(value: string, options?: FieldOption[]): string {
  if (!options?.length) return value
  return options.find(o => o.value === value)?.label ?? value
}

/** Metadata columns (status, enumerator_name, form_title) have no schema —
 * only a real question field on a specific form can have choice options. */
async function fetchFieldOptions(formId: string, field: string): Promise<FieldOption[] | undefined> {
  if (!formId) return undefined
  try {
    const { data } = await api.get(`/forms/${formId}`)
    const schema: FormSchema = data.json_schema
    const f = getAllFieldsInOrder(schema?.sections || []).find(f => f.name === field)
    return f?.options
  } catch { return undefined }
}

/** Only this subset is persisted — `summary` is always refetched live on
 * load, never cached, so counts can't go stale between visits. */
type SavedTable = Pick<CustomTable, 'id' | 'formId' | 'formTitle' | 'field' | 'title' | 'size'>

const META_COLUMNS: { key: string; label: string }[] = [
  { key: 'status', label: 'Status' },
  { key: 'enumerator_name', label: 'Enumerator' },
  { key: 'form_title', label: 'Form' },
]

// `wrapper` is a fixed width (not max-width) so cards flow side by side in a
// flex-wrap row, each taking only the space its size needs.
const SIZE_CLASSES: Record<TableSize, { wrapper: string; maxHeight: string; text: string }> = {
  sm: { wrapper: 'w-72', maxHeight: 'max-h-48', text: 'text-xs' },
  md: { wrapper: 'w-[28rem]', maxHeight: 'max-h-96', text: 'text-sm' },
  lg: { wrapper: 'w-full', maxHeight: 'max-h-[32rem]', text: 'text-sm' },
}

function storageKey(): string {
  const userId = getStoredUser()?.id || 'anon'
  return `fg_custom_tables_${userId}`
}

function loadSaved(): SavedTable[] {
  try {
    const raw = localStorage.getItem(storageKey())
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}

function saveTables(tables: CustomTable[]) {
  const toSave: SavedTable[] = tables.map(({ id, formId, formTitle, field, title, size }) =>
    ({ id, formId, formTitle, field, title, size }))
  try { localStorage.setItem(storageKey(), JSON.stringify(toSave)) } catch { /* storage unavailable/full — skip */ }
}

/** Realtime "pick a column, see unique values + counts" overview — backed by
 * GET /submissions/column-summary (always computed fresh, never cached).
 * Table definitions (form + column + title + size) persist to localStorage
 * so they survive switching tabs or reloading the page. */
export default function CustomTablesTab({ forms }: { forms: Form[] }) {
  const [formId, setFormId] = useState('')
  const [fieldOptions, setFieldOptions] = useState<ColumnOption[]>(META_COLUMNS.map(c => ({ ...c, group: 'Metadata' as const })))
  const [selectedField, setSelectedField] = useState('status')
  const [schemaLoading, setSchemaLoading] = useState(false)
  const [tables, setTables] = useState<CustomTable[]>([])
  const hydrated = useRef(false)

  // Load the selected form's schema to populate its question columns.
  useEffect(() => {
    if (!formId) {
      setFieldOptions(META_COLUMNS.map(c => ({ ...c, group: 'Metadata' as const })))
      return
    }
    setSchemaLoading(true)
    api.get(`/forms/${formId}`)
      .then(({ data }) => {
        const schema: FormSchema = data.json_schema
        const fields = getAllFieldsInOrder(schema?.sections || [])
          .filter(f => f.type !== 'note' && f.type !== 'repeat_group')
          .map(f => ({ key: f.name, label: f.label || f.name, group: 'Form Answers' as const }))
        setFieldOptions([...META_COLUMNS.map(c => ({ ...c, group: 'Metadata' as const })), ...fields])
      })
      .catch(() => {})
      .finally(() => setSchemaLoading(false))
  }, [formId])

  const runSummary = useCallback(async (t: CustomTable): Promise<CustomTable> => {
    try {
      const params: Record<string, string> = { field: t.field }
      if (t.formId) params.form_id = t.formId
      const [{ data }, options] = await Promise.all([
        api.get<ColumnSummary>('/submissions/column-summary', { params }),
        fetchFieldOptions(t.formId, t.field),
      ])
      return { ...t, summary: data, options, loading: false, error: '' }
    } catch (e: any) {
      return { ...t, loading: false, error: e.response?.data?.detail || 'Failed to load summary' }
    }
  }, [])

  // Restore saved tables on mount and re-run each one's summary live.
  useEffect(() => {
    const saved = loadSaved()
    if (saved.length === 0) { hydrated.current = true; return }
    const drafts: CustomTable[] = saved.map(s => ({ ...s, summary: null, loading: true, error: '' }))
    setTables(drafts)
    Promise.all(drafts.map(runSummary)).then(resolved => {
      setTables(resolved)
      hydrated.current = true
    })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Persist definitions (not summaries) whenever the table list or its
  // titles/sizes change, skipping the first render before restore completes.
  useEffect(() => {
    if (!hydrated.current) return
    saveTables(tables)
  }, [tables])

  const addTable = async () => {
    if (!selectedField) return
    const form = forms.find(f => f.id === formId)
    const opt = fieldOptions.find(f => f.key === selectedField)
    const draft: CustomTable = {
      id: `${formId || 'all'}:${selectedField}:${Date.now()}`,
      formId,
      formTitle: form?.title || 'All forms',
      field: selectedField,
      title: opt?.label || selectedField,
      size: 'md',
      summary: null,
      loading: true,
      error: '',
    }
    setTables(prev => [draft, ...prev])
    const resolved = await runSummary(draft)
    setTables(prev => prev.map(t => t.id === draft.id ? resolved : t))
  }

  const refreshTable = async (id: string) => {
    setTables(prev => prev.map(t => t.id === id ? { ...t, loading: true, error: '' } : t))
    const target = tables.find(t => t.id === id)
    if (!target) return
    const resolved = await runSummary({ ...target, loading: true })
    setTables(prev => prev.map(t => t.id === id ? resolved : t))
  }

  const removeTable = (id: string) => setTables(prev => prev.filter(t => t.id !== id))
  const renameTable = (id: string, title: string) => setTables(prev => prev.map(t => t.id === id ? { ...t, title } : t))
  const resizeTable = (id: string, size: TableSize) => setTables(prev => prev.map(t => t.id === id ? { ...t, size } : t))

  return (
    <div className="space-y-6">
      <div className="bg-catalan-surface border border-catalan-border rounded-xl p-5">
        <div className="text-sm font-medium text-catalan-text mb-1">Build a quick summary table</div>
        <p className="text-xs text-catalan-textMuted mb-4">
          Pick a form and a column (metadata or a question from that form). Counts are computed live from all matching submissions — never from a cached snapshot. Tables you add are saved automatically and reappear next time you open this tab.
        </p>
        <div className="flex gap-3 items-end flex-wrap">
          <div>
            <label className="text-xs text-catalan-textMuted block mb-1">Form</label>
            <Select
              value={formId}
              onChange={e => { setFormId(e.target.value); setSelectedField('status') }}
              className="bg-catalan-hover border border-catalan-border rounded-lg px-3 py-2 text-sm text-catalan-text focus:outline-none focus:border-catalan-primary min-w-[200px]"
            >
              <option value="">All forms (metadata only)</option>
              {forms.map(f => <option key={f.id} value={f.id}>{f.title}</option>)}
            </Select>
          </div>
          <div>
            <label className="text-xs text-catalan-textMuted block mb-1">Column</label>
            <Select
              value={selectedField}
              onChange={e => setSelectedField(e.target.value)}
              disabled={schemaLoading}
              className="bg-catalan-hover border border-catalan-border rounded-lg px-3 py-2 text-sm text-catalan-text focus:outline-none focus:border-catalan-primary min-w-[220px]"
            >
              <optgroup label="Metadata">
                {fieldOptions.filter(f => f.group === 'Metadata').map(f => (
                  <option key={f.key} value={f.key}>{f.label}</option>
                ))}
              </optgroup>
              {fieldOptions.some(f => f.group === 'Form Answers') && (
                <optgroup label="Form Answers">
                  {fieldOptions.filter(f => f.group === 'Form Answers').map(f => (
                    <option key={f.key} value={f.key}>{f.label}</option>
                  ))}
                </optgroup>
              )}
            </Select>
          </div>
          <Button variant="primary" size="sm" onClick={addTable} disabled={schemaLoading || !selectedField}>
            + Add table
          </Button>
        </div>
      </div>

      {tables.length === 0 && (
        <div className="text-center py-12 text-sm text-catalan-textMuted">
          No custom tables yet — pick a column above and click "Add table".
        </div>
      )}

      <div className="flex flex-wrap items-start gap-5">
        {tables.map(t => {
          const sz = SIZE_CLASSES[t.size]
          return (
            <div key={t.id} className={`bg-catalan-surface border border-catalan-border rounded-xl p-5 flex-shrink-0 max-w-full ${sz.wrapper}`}>
              <div className="flex items-start justify-between gap-3 mb-3">
                <input
                  value={t.title}
                  onChange={e => renameTable(t.id, e.target.value)}
                  placeholder={t.summary?.label || t.field}
                  className="text-sm font-semibold text-catalan-text bg-transparent border-b border-transparent hover:border-catalan-border focus:border-catalan-primary outline-none flex-1 min-w-0"
                />
                <div className="flex gap-1 items-center flex-shrink-0">
                  {(['sm', 'md', 'lg'] as const).map(s => (
                    <button
                      key={s}
                      onClick={() => resizeTable(t.id, s)}
                      title={s === 'sm' ? 'Small' : s === 'md' ? 'Medium' : 'Large'}
                      className={`w-6 h-6 rounded text-[10px] font-bold uppercase flex items-center justify-center transition-colors ${
                        t.size === s ? 'bg-catalan-primary text-white' : 'text-catalan-textMuted hover:bg-catalan-hover'
                      }`}
                    >
                      {s === 'sm' ? 'S' : s === 'md' ? 'M' : 'L'}
                    </button>
                  ))}
                  <Button variant="ghost" size="sm" onClick={() => refreshTable(t.id)} disabled={t.loading}>
                    ↻
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => removeTable(t.id)}>
                    ✕
                  </Button>
                </div>
              </div>
              <div className="text-xs text-catalan-textMuted mb-2">{t.formTitle}</div>

              {t.loading ? (
                <div className="text-sm text-catalan-textMuted py-6 text-center">Loading…</div>
              ) : t.error ? (
                <div className="text-sm text-catalan-error py-4 text-center">{t.error}</div>
              ) : t.summary && (
                <>
                  <div className="flex gap-4 text-xs text-catalan-textMuted mb-3">
                    <span><span className="font-semibold text-catalan-text">{t.summary.total_rows.toLocaleString()}</span> submissions</span>
                    <span><span className="font-semibold text-catalan-text">{t.summary.distinct_count.toLocaleString()}</span> unique values</span>
                  </div>
                  <div className={`overflow-auto ${sz.maxHeight}`}>
                    <table className={`w-full ${sz.text}`}>
                      <thead>
                        <tr className="border-b border-catalan-border">
                          <th className="text-left px-3 py-2 text-xs font-medium text-catalan-textMuted uppercase tracking-wider sticky top-0 bg-catalan-surface">Value</th>
                          <th className="text-right px-3 py-2 text-xs font-medium text-catalan-textMuted uppercase tracking-wider sticky top-0 bg-catalan-surface">Count</th>
                          <th className="text-right px-3 py-2 text-xs font-medium text-catalan-textMuted uppercase tracking-wider sticky top-0 bg-catalan-surface">%</th>
                        </tr>
                      </thead>
                      <tbody>
                        {t.summary.categories.length === 0 && t.summary.other_count === 0 ? (
                          <tr><td colSpan={3} className="text-center py-6 text-catalan-textMuted text-sm">No data</td></tr>
                        ) : (
                          t.summary.categories.map(c => {
                            const pct = t.summary!.total_rows > 0 ? Math.round((c.count / t.summary!.total_rows) * 1000) / 10 : 0
                            return (
                              <tr key={c.value} className="border-b border-catalan-border hover:bg-catalan-hover">
                                <td className="px-3 py-2 text-catalan-text">{categoryLabel(c.value, t.options)}</td>
                                <td className="px-3 py-2 text-right font-semibold text-catalan-primary">{c.count.toLocaleString()}</td>
                                <td className="px-3 py-2 text-right text-catalan-textMuted">{pct}%</td>
                              </tr>
                            )
                          })
                        )}
                        {t.summary.other_count > 0 && (
                          <tr className="border-b border-catalan-border text-catalan-textMuted">
                            <td className="px-3 py-2 italic">Other ({t.summary.distinct_count - t.summary.categories.length} more values)</td>
                            <td className="px-3 py-2 text-right font-semibold">{t.summary.other_count.toLocaleString()}</td>
                            <td className="px-3 py-2 text-right">
                              {t.summary.total_rows > 0 ? Math.round((t.summary.other_count / t.summary.total_rows) * 1000) / 10 : 0}%
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
