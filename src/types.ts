export type SubtaskStatus = 'todo' | 'doing' | 'done' | 'skipped';

export interface SubtaskTemplateItem {
  key: string;
  label: string;
  desc?: string;
  depends_on: string[];
  required: boolean;
}

export interface SubtaskView {
  entryId: string;
  stepKey: string;
  taskId: string;
  label: string;
  status: SubtaskStatus;
  percent: number;
  claimedBy: string | null;
  claimedNick: string | null;
  ready: boolean;
  blockedBy: string[];
  order: number;
  version: number;
  extra: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface LedgerEntry {
  id: string;
  title: string;
  category: string;
  amount: number;
  date: string;
  note: string;
  createdAt: string;
  updatedAt: string;
  status?: string;
  version?: number;
  taskId?: string;
  createdBy?: string;
  updatedBy?: string;
  claimedBy?: string;
  claimedNick?: string;
  extra?: Record<string, unknown>;
  dedupeKey?: string;
  subtasks?: SubtaskView[];
  subtaskTotal?: number;
  subtaskDone?: number;
  subtaskProgress?: number | null;
}

export type LedgerInput = {
  title: string;
  category?: string;
  amount?: number;
  date?: string;
  note?: string;
  status?: string;
  taskId?: string;
  createdBy?: string;
  dedupeKey?: string;
  extra?: Record<string, unknown>;
};
