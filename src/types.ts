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
  extra?: Record<string, unknown>;
  dedupeKey?: string;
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
