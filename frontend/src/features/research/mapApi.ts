export type MapEvidence = {
  id: string;
  title?: string;
  quote: string;
  url: string | null;
  available: boolean;
  start?: number;
  end?: number;
  offset_unit?: 'characters' | 'lines';
  page?: number | null;
};

export function visibleNodeExcerpts(node: ResearchNode) {
  const text = [node.conclusion, node.criteria, node.reason, node.ruled_out, node.details].join('\n');
  const urls = new Set(Array.from(text.matchAll(/\]\(<?([^>\s)]+)>?(?:\s+"[^"]*")?\)/g), match => match[1]));
  return node.evidence.filter(item => item.available && Boolean(item.url) && !urls.has(item.url!));
}

export const nodeStatuses = {
  open: '待研究',
  investigating: '调研中',
  blocked: '受阻',
  resolved: '已解决',
  deferred: '已暂缓',
  needs_review: '待复核',
} as const;

export type ResearchNode = {
  id: string;
  parent_id: string | null;
  required: boolean;
  question: string;
  status: keyof typeof nodeStatuses;
  criteria: string;
  ruled_out?: string;
  reason: string;
  conclusion: string;
  details: string;
  evidence_ids: string[];
  related: { target_id: string; description: string }[];
  evidence: MapEvidence[];
  experiment_summary?: {
    series_count:number; total_runs:number; active_runs:number; best_metric:string|null;
    best_value:number|null; best_delta:number|null; best_verdict:string|null;
  };
  linked_experiments?: { id: string; status: string; question: string; evidence_id: string; created_at: string }[];
  linked_deliveries?: { id: string; title: string; status: string; source_revision_id: string }[];
  diff_vs_baseline?: 'added' | 'modified' | 'unchanged';
};

export type ResearchMap = {
  revision_id: string;
  branch_id?: string;
  number: number;
  nodes: ResearchNode[];
  baseline_commit?: { id: string; number: number; message: string; revision_id: string; short_hash?: string } | null;
  baseline_kind?: 'commit' | 'first_revision' | 'none';
  node_adoptions?: Record<string, { research_commit_id: string; research_revision_id: string; node_id: string;
    target_node_id?: string; mode?: 'replace' | 'clone_as_new' }>;
};

export type MapComparison = {
  before: ResearchMap;
  after: ResearchMap;
  changes: { id: string; types: string[] }[];
};

export type AdoptionPreview = {
  source_revision_id: string;
  target_revision_id: string;
  node_id: string;
  before: ResearchNode;
  after: ResearchNode;
  preview_hash: string;
  evidence: MapEvidence[];
};

export type CommitAdoptionPreview = Omit<AdoptionPreview, 'before'> & {
  before: ResearchNode | null;
  source_commit_id: string;
  source_commit_message: string;
  target_branch_id: string;
  target_branch_name: string;
  target_revision_number: number;
  target_parent_title: string | null;
  mode?: 'replace' | 'clone_as_new';
  resolved_parent_id?: string | null;
  resolved_parent_question?: string | null;
  existing_target_node?: ResearchNode | null;
  omitted_relations: { target_id: string; question: string; description: string }[];
  reopened_ancestors: { id: string; question: string }[];
};

export type CommitAdoptionSource = {
  commitId: string;
  revisionId: string;
  node: ResearchNode;
};
