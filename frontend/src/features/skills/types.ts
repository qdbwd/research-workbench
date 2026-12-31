import type { ProtectionLevel } from '../evolution/ProtectionControls';

export type SkillEntry = {
  name: string;
  display_name: string;
  summary: string;
  description: string;
  enabled: boolean;
  available: boolean;
  unavailable_reason?: string | null;
  managed: boolean;
  revision: number;
  policy_revision: number;
  protection_level?: ProtectionLevel;
  archived_at?: string | null;
  telemetry?: {
    load_count: number;
    success_run_count: number;
    failed_run_count: number;
    correction_count: number;
    last_used_at: string | null;
  } | null;
};

export type SkillPreview = {
  id: string;
  status: string;
  preview: {
    name: string;
    description: string;
    content: string;
    missing_metadata: string[];
    compatible: boolean;
    compatibility: string;
    compatibility_issues: string[];
    local_changes: boolean;
    total_bytes: number;
    resources: { path: string; size: number; binary: boolean }[];
  };
};

/** 逐字段对应 GET /api/skills/{name} 和在线保存回执。 */
export type SkillDetail = Omit<SkillEntry, 'telemetry' | 'archived_at' | 'protection_level' | 'unavailable_reason'> & {
  content: string;
  body: string;
  version: string;
  compatibility: string;
  resource: string;
  availability_status: string;
  feature_pack?: string | null;
  unavailable_reason: string | null;
  protection_level: ProtectionLevel;
  archived_at: string | null;
  telemetry: (NonNullable<SkillEntry['telemetry']> & { last_updated_at: string | null }) | null;
  resources: { path: string; size: number; binary: boolean }[];
};
export type SkillContentUpdateResult = { skill: SkillDetail; path: string; changed: boolean };

export type SkillContentUpdateRequest = {
  expected_revision: number;
  path?: string;
  content: string;
  description?: string | null;
};
