'use client';

import { useEffect, useState } from 'react';
import type { ExamFolders } from '@arc/types';
import { Input, Select } from '@arc/ui';
import { useApi } from '@/lib/use-api';

const NEW = '__new__';

/** The folders that already hold exams, e.g. Semester 1, Semester 2. */
export function useExamFolders(orgId: string) {
  return useApi<ExamFolders>('/exams/folders', { orgId });
}

/** The folder new work most likely belongs to: the last one, e.g. "Semester 2". */
export function latestFolder(f: ExamFolders | undefined) {
  return f?.folders.at(-1)?.name ?? '';
}

/**
 * Picks an exam's folder: one of the existing folders, or a new one typed in
 * (e.g. "Semester 3"). The value is the folder name ('' = none chosen).
 */
export function ExamFolderPicker({
  orgId,
  value,
  onChange,
  id,
}: {
  orgId: string;
  value: string;
  onChange: (folder: string) => void;
  id?: string;
}) {
  const { data } = useExamFolders(orgId);
  const names = (data?.folders ?? []).map((f) => f.name);
  const known = !value || names.includes(value);
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    if (data && !known) setTyping(true);
  }, [data, known]);

  if (typing || (data && names.length === 0))
    return (
      <div className="flex gap-2">
        <Input
          id={id}
          autoFocus={typing}
          placeholder="e.g. Semester 2"
          value={value}
          maxLength={80}
          onChange={(e) => onChange(e.target.value)}
        />
        {names.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setTyping(false);
              onChange(names.at(-1) ?? '');
            }}
            className="shrink-0 text-[13px] font-medium text-brand-600 hover:underline"
          >
            Pick existing
          </button>
        )}
      </div>
    );

  return (
    <Select
      id={id}
      value={value}
      onChange={(e) => {
        if (e.target.value === NEW) {
          setTyping(true);
          onChange('');
        } else onChange(e.target.value);
      }}
    >
      <option value="" disabled>
        Choose a folder
      </option>
      {names.map((n) => (
        <option key={n} value={n}>
          {n}
        </option>
      ))}
      <option value={NEW}>+ New folder…</option>
    </Select>
  );
}
