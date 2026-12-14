import { useState, useEffect, useCallback } from 'react'
import Select from '@/components/Select'
import Button from '@/components/Button'
import api from '@/lib/api'
import { getAllFieldsInOrder } from '@/lib/formUtils'
import type { FormSchema } from '@/types/form'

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

interface CustomTable {
  id: string
  formId: string
  formTitle: string
  field: string
  summary: ColumnSummary | null
  loading: boolean
  error: string
}

const META_COLUMNS: { key: string; label: string }[] = [
  { key: 'status', label: 'Status' },
  { key: 'enumerator_name', label: 'Enumerator' },
  { key: 'form_title', label: 'Form' },
]

/** Realtime "pick a column, see unique values + counts" overview — backed by
 * GET /submissions/column-summary (always computed fresh, never cached). */
export default function CustomTablesTab({ forms }: { forms: Form[] }) {
  const [formId, setFormId] = useState('')
  const [fieldOptions, setFieldOptions] = useState<ColumnOption[]>(META_COLUMNS.map(c => ({ ...c, group: 'Metadata' as const })))
  const [selectedField, setSelectedField] = useState('status')
  const [schemaLoading, setSchemaLoading] = useState(false)
  const [tables, setTables] = useState<CustomTable[]>([])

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
      const { data } = await api.get<ColumnSummary>('/submissions/column-summary', { params })
      return { ...t, summary: data, loading: false, error: '' }
    } catch (e: any) {
      return { ...t, loading: false, error: e.response?.data?.detail || 'Failed to load summary' }
    }
  }, [])

  const addTable = async () => {
    if (!selectedField) return
    const form = forms.find(f => f.id === formId)
    const draft: CustomTable = {
      id: `${formId || 'all'}:${selectedField}:${Date.now()}`,
      formId,
      formTitle: form?.title || 'All forms',
      field: selectedField,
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

  return (
    <div className="space-y-6">
      <div className="bg-catalan-surface border border-catalan-border rounded-xl p-5">
        <div className="text-sm font-medium text-catalan-text mb-1">Build a quick summary table</div>
        <p className="text-xs text-catalan-textMuted mb-4">
          Pick a form and a column (metadata or a question from that form). Counts are computed live from all matching submissions — never from a cached snapshot.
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

      <div className="space-y-5">
        {tables.map(t => (
          <div key={t.id} className="bg-catalan-surface border border-catalan-border rounded-xl p-5">
            <div className="flex items-start justify-between gap-3 mb-3">
              <div>
                <div className="text-sm font-semibold text-catalan-text">
                  {t.summary?.label || t.field}
                </div>
                <div className="text-xs text-catalan-textMuted">{t.formTitle}</div>
              </div>
              <div className="flex gap-2">
                <Button variant="ghost" size="sm" onClick={() => refreshTable(t.id)} disabled={t.loading}>
                  ↻ Refresh
                </Button>
                <Button variant="ghost" size="sm" onClick={() => removeTable(t.id)}>
                  ✕
                </Button>
              </div>
            </div>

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
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-catalan-border">
                        <th className="text-left px-3 py-2 text-xs font-medium text-catalan-textMuted uppercase tracking-wider">Value</th>
                        <th className="text-right px-3 py-2 text-xs font-medium text-catalan-textMuted uppercase tracking-wider">Count</th>
                        <th className="text-right px-3 py-2 text-xs font-medium text-catalan-textMuted uppercase tracking-wider">%</th>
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
                              <td className="px-3 py-2 text-catalan-text">{c.value}</td>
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
        ))}
      </div>
    </div>
  )
}
