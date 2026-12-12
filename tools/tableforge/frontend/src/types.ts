export interface ColumnInfo {
  name: string;
  label?: string; // human-readable form-field label (FieldGovern schema), display-only — never used as the data key
  type: 'numeric' | 'text' | 'date' | 'boolean' | 'multi_choice';
  sample_values: string[];
  stats: {
    min?: number | null;
    max?: number | null;
    mean?: number | null;
    nulls: number;
    unique: number;
    is_multi_choice?: boolean;
    unique_responses?: number;
    total_responses?: number;
  };
}

export interface DatasetMeta {
  dataset_id: string;
  filename: string;
  sheets: string[];
  row_count: number;
  columns: ColumnInfo[];
  preview: Record<string, any>[];
}

export interface ValueField {
  field: string;
  agg: string;           // Summarize by: sum, count, average, min, max, median, std, var, count_distinct, first, last
  show_as?: string;       // Show values as: normal, pct_grand, pct_row, pct_col, pct_parent_row, pct_parent_col, running_total, rank_asc, rank_desc, index, pct_point_change, z_score, percentile_rank, cagr
  decimals?: number;      // Decimal places (0-6)
  combo_show_as?: string; // If set, shows "value (show_as%)" combination e.g. "1500 (25.3%)"
  combo_decimals?: number; // Decimal places for the combo's parenthetical % (defaults to `decimals`)
  combo_pct_sign?: boolean; // Whether the combo's parenthetical shows a trailing % sign (default true)
  label?: string;
  number_format?: NumberFormat;
  // Statistical display options
  show_stars?: boolean;       // Significance stars (*,**,***)
  star_thresholds?: number[]; // p-value thresholds e.g. [0.05, 0.01, 0.001]
  show_se?: boolean;          // Show standard error in parentheses
  show_ci?: boolean;          // Show confidence interval [lower, upper]
  ci_level?: number;          // 0.90, 0.95, 0.99
  show_mean_sd?: boolean;     // Show as "mean ± SD"
  show_n?: boolean;           // Show sample size
  missing_indicator?: string; // Custom missing data symbol e.g. "—", "n/a", "."
  change_arrows?: boolean;    // Show ▲/▼ arrows for positive/negative change
  suppress_below_n?: number;  // Replace cell with "*" when N (effective if weighted) < threshold (DHS-style low-base suppression)
}

export interface NumberFormat {
  style: 'number' | 'currency' | 'percent';
  decimals: number;
  separator: boolean;
  prefix: string;
  suffix: string;
  currency_symbol: string;
}

export interface ConditionalFormat {
  id: string;
  type: 'color_scale' | 'data_bar' | 'icon_set' | 'rule';
  applies_to: string;  // value field name
  // color scale
  min_color?: string;
  mid_color?: string;
  max_color?: string;
  use_mid?: boolean;
  display_style?: 'fill' | 'stripe';  // 'fill' = full-cell background + auto contrast text; 'stripe' (default) = thin left-edge color indicator, text untouched
  stripe_width?: number;              // px width of the left-edge indicator when display_style is 'stripe'; default 4
  // data bar
  bar_color?: string;
  // icon set
  icon_set?: 'arrows' | 'traffic' | 'rating' | 'flags';
  // rule-based
  rule_condition?: 'gt' | 'lt' | 'gte' | 'lte' | 'eq' | 'neq' | 'between' | 'top_n' | 'bottom_n';
  rule_value?: number;
  rule_value2?: number;
  rule_color?: string;
  rule_bold?: boolean;
  rule_operator?: string;
  rule_bg?: string;
}

export interface SortKey {
  field: string;
  order: 'asc' | 'desc';
}

export interface HeaderFormat {
  field: string;
  font?: string;
  size?: number;
  bold?: boolean;
  italic?: boolean;
  color?: string;
  backgroundColor?: string;
}

export interface DateFormat {
  field: string;
  format: string;  // e.g., 'YYYY-MM-DD', 'DD/MM/YYYY', 'MMM YYYY', 'Q[Q] YYYY'
}

export interface ComparisonConfig {
  date_column: string;
  value_column: string;
  group_by: string[];
  comparisons: string[];
  moving_avg_n: number;
}

export interface ManualColumnDef {
  id: string;
  label: string;
  input_type: 'text' | 'number' | 'dropdown';
  options?: string[];              // dropdown choices
  values: Record<string, string>;  // keyed by row-key = String(row[0])
}

export interface MergeConfig {
  source_a: string;  // table id
  source_b: string;  // table id
  label_a?: string;  // group-header text shown above Table A's columns (defaults to source table's name)
  label_b?: string;  // group-header text shown above Table B's columns (defaults to source table's name)
}

export interface TableConfig {
  id: string;
  name: string;
  rows: string[];
  columns: string[];
  values: ValueField[];
  filters: Record<string, string[]>;
  manual_columns?: ManualColumnDef[];
  merge_config?: MergeConfig;
  grand_total: boolean;
  grand_total_rows?: boolean;
  grand_total_columns?: boolean;
  grand_total_combined?: boolean;
  grand_total_agg?: 'auto' | 'sum' | 'average';
  subtotals: boolean;
  subtotals_position?: 'top' | 'bottom';
  subtotal_pct_base?: 'subtotal' | 'grand_total';
  missing_data: string;
  title: string;
  subtitle: string;
  comparisonConfig?: ComparisonConfig;
  sort_by?: string;
  sort_order?: string;
  multi_sort?: SortKey[];
  custom_sort_orders?: Record<string, string[]>;  // field -> ordered categories
  // Batch 2/3: date groupings, blank suppress
  date_groupings?: Record<string, string>;  // column -> 'year'|'quarter'|'month'|'week'|'day'
  blank_suppress?: boolean;
  // Batch 4: formatting
  serial_number?: boolean;
  serial_number_mode?: 'continuous' | 'per_group';
  footnote?: string;
  theme?: string;
  border_preset?: string;
  zebra?: boolean;
  zebra_color?: string;
  title_bold?: boolean;
  title_italic?: boolean;
  title_size?: number;
  title_align?: string;
  title_color?: string;
  header_renames?: Record<string, string>;
  header_formats?: HeaderFormat[];
  date_formats?: DateFormat[];
  row_height?: number;
  column_widths?: Record<string, number>;
  // Conditional formatting
  conditional_formats?: ConditionalFormat[];
  auto_conditional_format?: boolean;  // default red/yellow/green color scale on every numeric value column; default true (unset = on)
  auto_conditional_format_style?: 'fill' | 'stripe';  // default 'stripe'
  auto_conditional_format_width?: number;             // px width of the left-edge indicator in 'stripe' style; default 4
  // Auto table numbering
  auto_number?: boolean;
  table_number_prefix?: string;
  table_number?: string;
  // Advanced formatting
  frozen_first_col?: boolean;
  frozen_header?: boolean;          // sticky header row
  header_word_wrap?: boolean;
  zoom_level?: number;  // 50, 75, 100, 125, 150, 200
  // Phase-2 table customisation
  merge_row_labels?: boolean;       // collapse consecutive identical row labels
  sparkline_columns?: string[];     // value fields to render as inline mini-bars
  pinned_row_keys?: string[];       // first-column values pinned to top of table
  page_break_before?: boolean;      // force Word page break before this table
  auto_footnote_markers?: boolean;  // auto-attach footnote markers to suppressed/flagged cells
  // Footnotes system
  footnotes?: { marker: string; text: string }[];
  footnote_style?: 'numeric' | 'alpha' | 'symbol' | 'custom';  // 1,2,3 / a,b,c / *,†,‡ / custom
  _autoTitle?: boolean;  // true = auto-generate title from config; false = user manually edited
  _aiRenamed?: boolean;  // true once an AI rename has applied; drives "skip already-renamed" in batch rename
  _statResult?: boolean; // true = result was injected from a stat test, skip pivot tabulation
  _statResultData?: { headers: string[]; rows: any[][] }; // persisted stat result, rehydrated into results map on project load
  _statConfig?: {
    statType: string;
    columns: string[];
    alpha: number;
    analysisFilters: Record<string, string[]>;
    useProjectFilter: boolean;
    columnsMeta?: Array<{ name: string; type: string; role?: string }>;
    datasetId?: string;
    computedAt?: string;
  };
  // Recipe for a table promoted from the Auto-Analyze battery (single result
  // or combined via combineResults) — stores the EXACT specs that were run
  // (kind + per-outcome params) so reload can replay them via /rerun-specs
  // instead of re-planning, which could pick a different test if the
  // underlying data changed shape. See combineResults.ts for the row-union
  // logic shared between promote-time and reload-time.
  _batteryConfig?: {
    kind: string;
    correction: string;
    specs: Array<{ outcome: string | null; params: Record<string, any>; label: string }>;
    datasetId?: string;
    computedAt?: string;
  };
  bg_color?: string;           // Values area background color
  header_bg_color?: string;    // Header row background color
  header_text_color?: string;  // Header text color
  row_bg_color?: string;       // Row label cells background color
  total_bg_color?: string;     // Grand total row background color
  // Chart configuration
  chartConfig?: {
    type?: string;
    xField?: string;
    yFields?: string[];
    palette?: string;
    showGrid?: boolean;
    showLabels?: boolean;
    showLegend?: boolean;
    // Pre-built stat chart (heatmap / box / bar from statistical tests).
    // When set, InlineChartPreview renders <Chart kind=... data=... /> directly
    // instead of building the chart from tabulated rows via ChartCanvas.
    statChart?: { kind: 'bar' | 'box' | 'heatmap' | 'stackedBar'; data: any; title?: string; height?: number };
    [key: string]: any;
  };
  _lastValueConfig?: Partial<ValueField>;
  // Cell alignment
  cell_align?: 'left' | 'center' | 'right';         // Values area alignment
  header_align?: 'left' | 'center' | 'right';       // Header row alignment
  row_label_align?: 'left' | 'center' | 'right';    // Row labels alignment
  hide_subgroup?: boolean;
  // Pin/star: surface frequently used tables at top of strip
  pinned?: boolean;
  // Table chains: this table's input is the result of another table
  source_table_id?: string;
  // NET rows (Q/SPSS convention): aggregated rows summing member categories
  net_rows?: NetRow[];
  // Section assignment for nav grouping
  section_id?: string;
}

export interface TableSection {
  id: string;
  name: string;
  color?: string;
  collapsed?: boolean;
  order: number;
}

export interface NumberingConfig {
  style: 'arabic' | 'decimal' | 'alpha' | 'roman';
  scope: 'continuous' | 'per_section';
  prefix?: string;
  suffix?: string;
}

export interface NetRow {
  label: string;             // e.g. "Agree" → renders as "NET Agree"
  members: string[];         // e.g. ["Strongly Agree", "Agree"]
  position?: 'after_last_member' | 'before_first_member' | 'end';
}

export interface ColumnGroup {
  label: string;
  colspan: number;
  colstart: number;
}

export interface TableResult {
  headers: string[];
  rows: any[][];
  row_count: number;
  col_count: number;
  column_groups?: {
    top: ColumnGroup[];
    bottom: string[];
    has_multi_level: boolean;
  };
  multi_response_note?: string;
  original_respondents?: number;
  total_responses?: number;
  weighted?: boolean;
  weight_col?: string;
  suppress_count?: number;
  suppress_basis?: 'effective' | 'raw';
}

export type DropZoneType = 'rows' | 'columns' | 'values' | 'filters';

export interface MetricDef {
  name: string;
  metric_type: string;
  column_a?: string;
  column_b?: string;
  operator?: string;
  numerator?: string;
  denominator?: string;
  part?: string;
  whole?: string;
  current?: string;
  previous?: string;
  growth_type?: string;
  value_column?: string;
  weight_column?: string;
  // New types
  base_column?: string;
  base_value?: number;
  rank_column?: string;
  rank_order?: string;
  source_metric?: string;
  format_type?: string;
  decimal_places?: number;
}

export interface BinDef {
  name: string;
  source_column: string;
  bin_type: string;
  ranges?: { label: string; lower: number; upper: number }[];
  frequency?: string;
  mapping?: Record<string, string>;
  // New types
  num_bins?: number;
  percentiles?: number[];
  fiscal_start_month?: number;
  regex_patterns?: { pattern: string; label: string }[];
  group_map?: Record<string, string[]>;
}

export interface QualityReport {
  columns: {
    column: string;
    status: 'green' | 'yellow' | 'red';
    nulls: number;
    null_pct: number;
    unique: number;
    duplicates: number;
    issues: string[];
    // Enhanced
    outliers?: number;
    type_mismatch?: number;
  }[];
  duplicate_rows: number;
  total_rows: number;
}

// ── Survey Analysis Studio: metadata layer (Phase 0) ─────────────────────────

export type ColumnRoleKind =
  | 'treatment' | 'outcome' | 'demographic' | 'mediator' | 'moderator'
  | 'geographic' | 'panel_wave' | 'observer_rated' | 'qualitative' | 'weight'
  | 'id' | 'attention_check' | 'meta_time' | 'other';

export type ColumnScale =
  | 'nominal' | 'ordinal' | 'interval' | 'ratio'
  | 'likert' | 'binary' | 'count' | 'multi_response';

export type StudyDesignType =
  | 'cross_sectional' | 'pre_post' | 'quasi_experimental' | 'panel' | 'rcs';

export interface ColumnRole {
  role?: ColumnRoleKind | string | null;
  scale?: ColumnScale | string | null;
  value_labels?: Record<string, string>;
  units?: string | null;
  paired_with?: string | null;
  mr_set_id?: string | null;
  benchmark_link?: string | null;
  notes?: string | null;
}

export interface PrePostPair {
  pre: string;
  post: string;
}

export interface StudyDesign {
  design_type?: StudyDesignType | string | null;
  treatment_col?: string | null;
  treatment_value?: string | null;
  weight_col?: string | null;
  cluster_col?: string | null;
  panel_id_col?: string | null;
  panel_wave_col?: string | null;
  pre_post_pairs?: PrePostPair[];
  strata?: string[];
  notes?: string | null;
}

export interface AutoDetectResult {
  suggested_roles: Record<string, ColumnRole>;
  suggested_design: StudyDesign;
  column_count: number;
}
