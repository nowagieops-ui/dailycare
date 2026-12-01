import { useEffect, useRef } from 'react';
import { doc, updateDoc } from 'firebase/firestore';
import { db } from './firebase';
import { audit } from './audit';
import type { EDoc } from './ebinder';
import type { Client, ClientStatus, Shift, UserProfile } from './types';

export const STATUS_LABEL: Record<ClientStatus, string> = {
  potential: 'Potential', pending: 'Pending', approved: 'Approved but not Active', active: 'Active', respite: 'Respite',
  discharged: 'Discharge', dropped: 'Dropped', deceased: 'Deceased', inactive: 'Inactive',
};
/** The statuses people can pick. They match the folders under Clients in the file manager. */
export const ALL_STATUSES: ClientStatus[] = ['active', 'respite', 'approved', 'pending', 'potential', 'discharged', 'dropped', 'deceased'];
/** Folder names, in the order the agency keeps them. */
export const STATUS_FOLDER: Record<ClientStatus, string> = {
  active: '2. Active', respite: '3. Respite', approved: '4. Approved but not Active', pending: '5. Pending', potential: '6. Potential',
  discharged: '7. Discharge', dropped: '8. Dropped', deceased: '9. Deceased', inactive: 'Inactive',
};
export const STATUS_TONE: Record<ClientStatus, 'neutral' | 'amber' | 'blue' | 'green' | 'red'> = {
  potential: 'neutral', pending: 'amber', approved: 'blue', active: 'green', respite: 'blue', discharged: 'red', dropped: 'red', deceased: 'neutral', inactive: 'neutral',
};
/** Clients created before statuses existed are already being served. */
export const statusOf = (c: Pick<Client, 'status'>): ClientStatus => c.status ?? 'active';

/** "4. Approved but not Active" -> approved. Folders that are not a status (such as "1. Info") give null. */
export function folderStatus(name: string): ClientStatus | null {
  const n = name.replace(/^\s*\d+\s*[.)\-]\s*/, '').trim().toLowerCase();
  const map: Record<string, ClientStatus> = {
    active: 'active', respite: 'respite', 'approved but not active': 'approved', approved: 'approved', pending: 'pending', potential: 'potential',
    discharge: 'discharged', discharged: 'discharged', dropped: 'dropped', deceased: 'deceased',
  };
  return map[n] ?? null;
}
/** Sort key so folders stay in the agency's numbered order. */
export const folderOrder = (name: string) => { const m = name.match(/^\s*(\d+)/); return m ? Number(m[1]) : 99; };

/**
 * The next stage a client created in the app has earned from documented actions (never skips ahead, never backwards):
 *  potential -> pending : intake and service-planning information saved (contact, date of birth, goals)
 *  pending   -> approved: an approved plan (PCP) is filed under Care Plans in the client's eBinder
 *  approved  -> active  : services actually started (a service start date reached with a DSP scheduled, or a visit worked)
 * Clients that came from a folder follow their folder instead.
 */
export function earnedStatus(c: Client, docs: EDoc[], shifts: Shift[], now = Date.now()): ClientStatus | null {
  if (c.fromFolder) return null;
  const st = statusOf(c);
  if (st === 'potential') return c.contactName && c.dob && (c.goals ?? []).length > 0 ? 'pending' : null;
  if (st === 'pending') return docs.some((d) => d.clientId === c.id && d.folder === 'Care Plans') ? 'approved' : null;
  if (st === 'approved') {
    const mine = shifts.filter((x) => x.clientId === c.id);
    const worked = mine.some((x) => x.status === 'clocked_in' || x.status === 'completed');
    const started = !!c.serviceStart && new Date(c.serviceStart + 'T00:00:00').getTime() <= now && mine.some((x) => !!x.staffId);
    return worked || started ? 'active' : null;
  }
  return null;
}

/** Runs while an admin has the clients list open: moves clients forward when their documented milestones are met. */
export function useAutoStatus(clients: Client[], docs: EDoc[], shifts: Shift[], me: UserProfile | null, move: (c: Client, s: ClientStatus) => Promise<unknown>) {
  const done = useRef(new Set<string>());
  useEffect(() => {
    if (!me) return;
    for (const c of clients) {
      const next = earnedStatus(c, docs, shifts);
      const key = `${c.id}:${next}`;
      if (!next || done.current.has(key)) continue;
      done.current.add(key);
      updateDoc(doc(db, 'clients', c.id), { status: next })
        .then(() => move(c, next))
        .then(() => audit(me, 'client', `${c.name} moved from ${STATUS_LABEL[statusOf(c)]} to ${STATUS_LABEL[next]} (automatic)`))
        .catch(() => {});
    }
  }, [clients, docs, shifts, me?.uid]); // eslint-disable-line react-hooks/exhaustive-deps
}
