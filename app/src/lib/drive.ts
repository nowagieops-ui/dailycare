import { useEffect, useState } from 'react';
import {
  addDoc, arrayUnion, collection, deleteDoc, updateDoc, doc, getDoc, getDocs, onSnapshot, query, serverTimestamp, setDoc, Timestamp, where, writeBatch,
  type Query,
} from 'firebase/firestore';
import { deleteObject, getDownloadURL, ref, uploadBytesResumable } from 'firebase/storage';
import { db, storage } from './firebase';
import { FOLDERS } from './ebinder';
import { checkUpload, propagate, roleKey, type Access, type Share } from './drive-access';
import { folderStatus, STATUS_FOLDER, statusOf } from './clientStatus';
import type { Client, ClientStatus, DriveItem, Role } from './types';
import type { CategoryShape } from './ebinder';

const col = () => collection(db, 'drive');
const MAX_BATCH = 450;

/** Keys that identify "me" in access lists: my uid and my role. */
export const myKeys = (uid: string, role: Role) => [uid, roleKey(role)];

/** Live contents of a folder (parentId null = top level). Staff see only what is shared with them. */
export function useFolder(parentId: string | null, mode: 'super' | 'staff', keys: string[]) {
  const [items, setItems] = useState<DriveItem[]>([]);
  const keyStr = keys.join('|');
  useEffect(() => {
    let q: Query;
    if (mode === 'super') q = query(col(), where('parentId', '==', parentId));
    else if (parentId === null) q = query(col(), where('sharedRoot', '==', true), where('viewers', 'array-contains-any', keys));
    else q = query(col(), where('parentId', '==', parentId), where('viewers', 'array-contains-any', keys));
    return onSnapshot(
      q,
      (s) => setItems(s.docs.map((d) => ({ ...(d.data() as DriveItem), id: d.id }))
        // Sorted here: names are sensitive and are never indexed in the database.
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'folder' ? -1 : 1))),
      () => setItems([]),
    );
  }, [parentId, mode, keyStr]); // eslint-disable-line react-hooks/exhaustive-deps
  return items;
}

/** Every folder (super admin only): feeds the folder tree on the left. */
export function useAllFolders(enabled = true) {
  const [items, setItems] = useState<DriveItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    return onSnapshot(
      query(col(), where('type', '==', 'folder')),
      (s) => { setItems(s.docs.map((d) => ({ ...(d.data() as DriveItem), id: d.id }))); setLoaded(true); },
      () => setLoaded(true),
    );
  }, [enabled]);
  return { items, loaded };
}

async function parentAccess(parent: DriveItem | null): Promise<{ access: Access; path: string[] }> {
  if (!parent) return { access: { viewers: [], uploaders: [] }, path: [] };
  return { access: { viewers: parent.viewers, uploaders: parent.uploaders }, path: [...parent.path, parent.id] };
}

// ---- Client folders: file manager <-> eBinder link ----
// Every client has a folder  Clients / <status> / <client> / <eBinder folder>.  A file added there also appears in that
// client's eBinder, and a document uploaded to a client's eBinder also appears in that folder. Ids are fixed so the
// folders are never duplicated, whichever side creates them first.
export const ROOT_ID = 'individuals';
export const ROOT_NAME = 'Clients';

// A client's top folder: usually c_<client id>, or the id of the folder the client was created from.
const folderIds = new Map<string, string>();
export const registerClientFolders = (clients: Pick<Client, 'id' | 'folderId'>[]) => { for (const c of clients) if (c.folderId) folderIds.set(c.id, c.folderId); };
export const clientFolderId = (clientId: string) => folderIds.get(clientId) ?? `c_${clientId}`;
const subFolderId = (clientId: string, name: string) => `c_${clientId}__${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

async function ensureFolder(id: string, name: string, parent: DriveItem | null, uid: string, ownerName: string, extra: Partial<DriveItem>): Promise<DriveItem> {
  const ref0 = doc(db, 'drive', id);
  const have = await getDoc(ref0);
  if (have.exists()) return { ...(have.data() as DriveItem), id };
  const { access, path } = await parentAccess(parent);
  const data = {
    type: 'folder', name, parentId: parent?.id ?? null, path, ownerId: uid, ownerName,
    ownShares: [], ...access, sharedRoot: false, linked: true, createdAt: Timestamp.now(), ...extra,
  };
  await setDoc(ref0, data);
  return { ...(data as unknown as DriveItem), id };
}

/** The top "Clients" folder (called Individuals before). */
export async function ensureRoot(uid: string, ownerName: string): Promise<DriveItem> {
  const root = await ensureFolder(ROOT_ID, ROOT_NAME, null, uid, ownerName, {});
  if (root.name !== ROOT_NAME) { await updateDoc(doc(db, 'drive', ROOT_ID), { name: ROOT_NAME }).catch(() => {}); root.name = ROOT_NAME; }
  return root;
}

/** The folder for a status under Clients, matched by name ("2. Active"). Made, with the agency's numbering, if it is missing. */
export async function findStatusFolder(status: ClientStatus, uid: string, ownerName: string): Promise<DriveItem> {
  const root = await ensureRoot(uid, ownerName);
  const kids = await getDocs(query(col(), where('parentId', '==', ROOT_ID), where('type', '==', 'folder')));
  const mine = kids.docs.filter((d) => folderStatus(String(d.data().name)) === status);
  const exact = mine.find((d) => d.data().name === STATUS_FOLDER[status]) ?? mine[0];
  if (exact) return { ...(exact.data() as DriveItem), id: exact.id };
  return createFolder(STATUS_FOLDER[status], root, uid, ownerName);
}

/** The client's folder, or a folder inside it. `folder` '' = the client's top folder. Made if missing. */
export async function ensureClientFolder(client: Pick<Client, 'id' | 'name' | 'folderId'> & { status?: ClientStatus }, folder: string, uid: string, ownerName: string): Promise<DriveItem> {
  const topId = client.folderId ?? clientFolderId(client.id);
  let top: DriveItem;
  const have = await getDoc(doc(db, 'drive', topId));
  if (have.exists()) top = { ...(have.data() as DriveItem), id: topId };
  else {
    const st = await findStatusFolder(statusOf({ status: client.status }), uid, ownerName);
    top = await ensureFolder(topId, client.name, st, uid, ownerName, { clientId: client.id, ebinderFolder: '' });
  }
  if (!folder || folder === 'General') return top;
  // Look for the folder by name, so folders made by hand or imported are used, not duplicated.
  const kids = await getDocs(query(col(), where('parentId', '==', top.id), where('type', '==', 'folder')));
  const hit = kids.docs.find((d) => String(d.data().name).trim().toLowerCase() === folder.trim().toLowerCase());
  if (hit) return { ...(hit.data() as DriveItem), id: hit.id };
  return ensureFolder(subFolderId(client.id, folder), folder, top, uid, ownerName, { clientId: client.id, ebinderFolder: folder });
}

/** Moves a client's folder under the folder for their new status. */
export async function moveClientToStatus(client: Pick<Client, 'id' | 'name' | 'folderId'>, status: ClientStatus, uid: string, ownerName: string) {
  const topId = client.folderId ?? clientFolderId(client.id);
  const snap = await getDoc(doc(db, 'drive', topId));
  if (!snap.exists()) return;
  const top = { ...(snap.data() as DriveItem), id: topId };
  const dest = await findStatusFolder(status, uid, ownerName);
  if (top.parentId !== dest.id) await moveFolder(top, dest);
}

/** Folders directly under Clients (the statuses), then the folders under those (the clients). */
export function useClientFolders(enabled = true) {
  const [statuses, setStatuses] = useState<DriveItem[]>([]);
  const [clients, setClients] = useState<DriveItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    return onSnapshot(query(col(), where('parentId', '==', ROOT_ID), where('type', '==', 'folder'), where('linked', '==', true)),
      (s) => setStatuses(s.docs.map((d) => ({ ...(d.data() as DriveItem), id: d.id }))), () => {});
  }, [enabled]);
  const ids = statuses.filter((f) => folderStatus(f.name)).map((f) => f.id).sort().join(',');
  useEffect(() => {
    if (!enabled) return;
    const list = ids ? ids.split(',') : [];
    if (list.length === 0) { setClients([]); setLoaded(true); return; }
    return onSnapshot(query(col(), where('parentId', 'in', list.slice(0, 30)), where('type', '==', 'folder'), where('linked', '==', true)),
      (s) => { setClients(s.docs.map((d) => ({ ...(d.data() as DriveItem), id: d.id }))); setLoaded(true); }, () => setLoaded(true));
  }, [enabled, ids]);
  const statusOfFolder = (id: string) => { const f = statuses.find((x) => x.id === id); return f ? folderStatus(f.name) : null; };
  return { clientFolders: clients.map((f) => ({ folder: f, status: statusOfFolder(f.parentId ?? '') })).filter((x): x is { folder: DriveItem; status: ClientStatus } => !!x.status), loaded };
}

/**
 * Keeps client records in step with the folders: a client folder with no record gets one (to complete later), and a
 * client's status always follows the status folder it sits in.
 */
export async function reconcileClients(folders: { folder: DriveItem; status: ClientStatus }[], clients: Client[]) {
  const byFolder = new Map<string, Client>();
  for (const c of clients) byFolder.set(c.folderId ?? `c_${c.id}`, c);
  const ops: (() => Promise<unknown>)[] = [];
  let batch = writeBatch(db); let n = 0;
  const flush = async () => { if (n) { await batch.commit(); batch = writeBatch(db); n = 0; } };
  for (const { folder, status } of folders) {
    const c = byFolder.get(folder.id);
    if (!c) {
      batch.set(doc(db, 'clients', folder.id), {
        name: folder.name, address: '', lat: 0, lng: 0, radiusM: 7.62, serviceLines: [], defaultTasks: [], status, folderId: folder.id, fromFolder: true, needsProfile: true,
      }, { merge: true });
      n++;
    } else if (statusOf(c) !== status || c.folderId !== folder.id) {
      batch.update(doc(db, 'clients', c.id), { status, folderId: folder.id });
      n++;
    }
    if (n >= 400) await flush();
  }
  await flush();
  void ops;
}

/** Makes sure each client made in the app has a folder with the standard eBinder subfolders. Safe to run repeatedly. */
export async function syncClientFolders(clients: (Pick<Client, 'id' | 'name' | 'folderId'> & { status?: ClientStatus; fromFolder?: boolean })[], existing: DriveItem[], uid: string, ownerName: string, template: { folders: string[]; structure: Record<string, CategoryShape> } = { folders: [...FOLDERS], structure: {} }) {
  const folders = template.folders;
  await ensureRoot(uid, ownerName);
  const hasCat = (cid: string, f: string) => existing.some((x) => x.clientId === cid && x.ebinderFolder === f && x.type === 'folder');
  for (const c0 of clients) {
    const c = c0 as typeof c0 & { folderRemoved?: boolean; skipFolders?: string[] };
    if (c.folderRemoved || c.fromFolder) continue; // folders that came from the file manager keep exactly what they have
    const wanted = folders.filter((f) => !(c.skipFolders ?? []).includes(f));
    if (existing.some((f) => f.id === (c.folderId ?? `c_${c.id}`)) && wanted.every((f) => hasCat(c.id, f))) continue;
    for (const f of wanted) await createCategoryFor(c, f, template.structure[f], uid, ownerName);
  }
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const isYear = (n: string) => /^\d{4}$/.test(n.trim());
const monthNo = (n: string) => { const m = n.trim().match(/^(\d{1,2})\s*[.)\-]/); return m ? Number(m[1]) : 0; };

/**
 * Where a document dated `date` goes inside a category folder. Categories the agency keeps by year get a folder for the
 * year (2027) and, where months are used, a month folder in the same format (1.January). Missing ones are created.
 */
export async function ensureDatedFolder(category: DriveItem, date: Date, uid: string, ownerName: string): Promise<DriveItem> {
  const kids = await getDocs(query(col(), where('parentId', '==', category.id), where('type', '==', 'folder')));
  const years = kids.docs.filter((d) => isYear(String(d.data().name)));
  if (years.length === 0) return category;
  const yName = String(date.getFullYear());
  let yearDoc = years.find((d) => String(d.data().name).trim() === yName);
  let year: DriveItem = yearDoc ? { ...(yearDoc.data() as DriveItem), id: yearDoc.id } : await createFolder(yName, category, uid, ownerName);
  // Months are used if any year folder here has month folders.
  let usesMonths = false;
  for (const y of years) {
    const sub = await getDocs(query(col(), where('parentId', '==', y.id), where('type', '==', 'folder')));
    if (sub.docs.some((d) => monthNo(String(d.data().name)) > 0)) { usesMonths = true; break; }
  }
  if (!usesMonths) return year;
  const subs = await getDocs(query(col(), where('parentId', '==', year.id), where('type', '==', 'folder')));
  const m = date.getMonth() + 1;
  const hit = subs.docs.find((d) => monthNo(String(d.data().name)) === m);
  return hit ? { ...(hit.data() as DriveItem), id: hit.id } : createFolder(`${m}.${MONTHS[m - 1]}`, year, uid, ownerName);
}

async function commitBatches(ops: { ref: ReturnType<typeof doc>; data: Record<string, unknown> }[]) {
  for (let i = 0; i < ops.length; i += 400) {
    const b = writeBatch(db);
    ops.slice(i, i + 400).forEach((o) => b.update(o.ref, o.data));
    await b.commit();
  }
}

/**
 * Renames a file or folder. Renaming a client's eBinder folder (e.g. "Care Plans") also renames that folder in the
 * client's eBinder; renaming a document renames its eBinder title too.
 */
export async function renameItem(item: DriveItem, rawName: string) {
  const name = rawName.trim().slice(0, 200);
  if (!name || name === item.name) return;
  const ops: { ref: ReturnType<typeof doc>; data: Record<string, unknown> }[] = [{ ref: doc(db, 'drive', item.id), data: { name } }];
  const category = item.type === 'folder' && !!item.clientId && item.parentId === clientFolderId(item.clientId);
  if (category) {
    const old = item.ebinderFolder ?? '';
    const under = await getDocs(query(col(), where('clientId', '==', item.clientId), where('ebinderFolder', '==', old)));
    under.docs.filter((d) => d.id !== item.id).forEach((d) => ops.push({ ref: d.ref, data: { ebinderFolder: name } }));
    ops[0].data.ebinderFolder = name;
    const docs = await getDocs(query(collection(db, 'ebinderDocs'), where('clientId', '==', item.clientId), where('folder', '==', old)));
    docs.docs.forEach((d) => ops.push({ ref: d.ref, data: { folder: name } }));
  } else if (item.type === 'file' && item.ebinderDocId) {
    ops.push({ ref: doc(db, 'ebinderDocs', item.ebinderDocId), data: { fileName: name, title: name.replace(/\.[^.]+$/, '') } });
  }
  await commitBatches(ops);
}

/** Renames an eBinder category for every client: the template entry is changed by the caller. */
export async function renameCategoryEverywhere(oldName: string, newName: string) {
  const ops: { ref: ReturnType<typeof doc>; data: Record<string, unknown> }[] = [];
  const dr = await getDocs(query(col(), where('ebinderFolder', '==', oldName)));
  dr.docs.forEach((d) => {
    const x = d.data();
    ops.push({ ref: d.ref, data: { ebinderFolder: newName, ...(x.type === 'folder' && x.clientId && x.parentId === clientFolderId(x.clientId) ? { name: newName } : {}) } });
  });
  const ed = await getDocs(query(collection(db, 'ebinderDocs'), where('folder', '==', oldName)));
  ed.docs.forEach((d) => ops.push({ ref: d.ref, data: { folder: newName } }));
  await commitBatches(ops);
}

/** Creates (or reuses) a folder named after a DSP inside `parent` and returns it. */
export async function ensureDspFolder(dsp: { id: string; name: string }, parent: DriveItem | null, uid: string, ownerName: string): Promise<DriveItem> {
  const snap = await getDocs(query(col(), where('parentId', '==', parent?.id ?? null), where('type', '==', 'folder')));
  const hit = snap.docs.find((d) => d.data().dspId === dsp.id);
  if (hit) return { ...(hit.data() as DriveItem), id: hit.id };
  const made = await createFolder(dsp.name, parent, uid, ownerName);
  await updateDoc(doc(db, 'drive', made.id), { dspId: dsp.id });
  return { ...made, dspId: dsp.id } as DriveItem;
}

export async function createFolder(name: string, parent: DriveItem | null, uid: string, ownerName = '') {
  const { access, path } = await parentAccess(parent);
  const link = parent?.clientId
    ? { linked: true, clientId: parent.clientId, ebinderFolder: parent.id === clientFolderId(parent.clientId) ? name.trim() : parent.ebinderFolder ?? '' }
    : parent?.linked ? { linked: true } : {};
  const data = {
    type: 'folder', name: name.trim(), parentId: parent?.id ?? null, path, ownerId: uid, ownerName,
    ownShares: [], ...access, sharedRoot: false, createdAt: Timestamp.now(), ...link,
  };
  const r = await addDoc(col(), data);
  return { ...(data as unknown as DriveItem), id: r.id };
}

const MIME: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', txt: 'text/plain', csv: 'text/csv',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const mimeOf = (name: string) => MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? '';

export interface ImportResult { files: number; folders: number; skipped: string[] }

/**
 * Bulk import for migrating from another system: a ZIP, or a dropped folder, becomes the same folder tree here.
 * A folder with the same name as an existing one (e.g. a client's name, or "Care Plans") is reused, so files inside a
 * client's folder land in that client's eBinder too. Types the file manager doesn't allow are skipped and reported.
 */
export async function importTree(
  entries: { path: string; file: File }[], parent: DriveItem | null, uid: string, ownerName: string, office: boolean,
  onProgress?: (done: number, total: number) => void,
): Promise<ImportResult> {
  const result: ImportResult = { files: 0, folders: 0, skipped: [] };
  // Folders are looked up or created once each (concurrent callers share the same pending promise).
  const cache = new Map<string, Promise<DriveItem>>();
  const childFolder = (par: DriveItem | null, name: string): Promise<DriveItem> => {
    const key = `${par?.id ?? ''}/${name.toLowerCase()}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const p = (async () => {
      const snap = await getDocs(query(col(), where('parentId', '==', par?.id ?? null), where('type', '==', 'folder')));
      const found = snap.docs.find((d) => String(d.data().name).toLowerCase() === name.toLowerCase());
      if (found) return { ...(found.data() as DriveItem), id: found.id };
      const made = await createFolder(name, par, uid, ownerName);
      result.folders++;
      return made;
    })();
    cache.set(key, p);
    return p;
  };
  let done = 0;
  const total = entries.length;
  let next = 0;
  // No limit on how many files: they upload several at a time, in order of the list.
  const worker = async () => {
    while (next < entries.length) {
      const e = entries[next++];
      const parts = e.path.split('/').filter((p) => p && p !== '.' && p !== '..');
      const base = parts.pop();
      if (!base || base.startsWith('.') || base === 'Thumbs.db' || parts.some((p) => p === '__MACOSX')) { onProgress?.(++done, total); continue; }
      let problem: string | null;
      try {
        let cur = parent;
        for (const seg of parts) cur = await childFolder(cur, seg);
        const f = e.file.type ? e.file : new File([e.file], base, { type: mimeOf(base) });
        problem = await uploadFile(f.name === base ? f : new File([f], base, { type: f.type }), cur, uid, ownerName, office);
      } catch (err) { problem = `Could not save (${(err as { code?: string }).code ?? (err as Error).message})`; }
      if (problem) result.skipped.push(`${e.path}: ${problem}`); else result.files++;
      onProgress?.(++done, total);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return result;
}

/** Reads a ZIP into importTree entries (loaded only when needed). */
export async function zipEntries(zip: File): Promise<{ path: string; file: File }[]> {
  const { default: JSZip } = await import('jszip');
  const z = await JSZip.loadAsync(zip);
  const out: { path: string; file: File }[] = [];
  for (const [path, entry] of Object.entries(z.files)) {
    if (entry.dir) continue;
    const base = path.split('/').pop() ?? path;
    out.push({ path, file: new File([await entry.async('blob')], base, { type: mimeOf(base) }) });
  }
  return out;
}

/**
 * Creates the record first (rules check upload access), then uploads; rolls the record back on failure.
 * In a client's folder, office roles also get a matching eBinder document for that client.
 */
export async function uploadFile(file0: File, parent: DriveItem | null, uid: string, ownerName = '', office = false): Promise<string | null> {
  const type = file0.type || mimeOf(file0.name) || 'application/octet-stream';
  const file = file0.type ? file0 : new File([file0], file0.name, { type });
  const problem = checkUpload(file.type, file.size);
  if (problem) return problem;
  const { access, path } = await parentAccess(parent);
  const toEbinder = office && !!parent?.clientId;
  const docRef = doc(col());
  const link = parent?.clientId
    ? { linked: true, clientId: parent.clientId, ebinderFolder: parent.ebinderFolder ?? '', ...(toEbinder ? { ebinderDocId: `d_${docRef.id}` } : {}) }
    : parent?.linked ? { linked: true } : {};
  await setDoc(docRef, {
    type: 'file', name: file.name.slice(0, 200), parentId: parent?.id ?? null, path, ownerId: uid, ownerName,
    ownShares: [], ...access, sharedRoot: false, size: file.size, contentType: file.type, createdAt: Timestamp.now(), ...link,
  });
  try {
    // Resumable, so very large files upload reliably.
    await uploadBytesResumable(ref(storage, `drive/${docRef.id}`), file, { contentType: file.type });
  } catch (e) {
    await deleteDoc(docRef).catch(() => {});
    const code = (e as { code?: string }).code ?? 'unknown';
    return `Upload failed (${code}). ${code === 'storage/unauthorized' ? 'The storage rules refused this file.' : 'Check your connection and permissions.'}`;
  }
  if (toEbinder && parent?.clientId) {
    // Visible to office roles only until an admin shares it with staff from eBinders.
    await setDoc(doc(db, 'ebinderDocs', `d_${docRef.id}`), {
      title: file.name.replace(/\.[^.]+$/, '').slice(0, 200), fileName: file.name.slice(0, 200), folder: parent.ebinderFolder || 'General',
      clientId: parent.clientId, audience: 'admin', assignedTo: [], requiresSignature: false, body: '', acks: [],
      uploadedByName: ownerName, updatedAt: serverTimestamp(), version: 1, pdfPath: `drive/${docRef.id}`, driveId: docRef.id,
    }).catch(() => {});
  }
  return null;
}

/** A document uploaded in eBinders for a client also shows in that client's folder in the file manager. */
export async function mirrorEbinderDoc(
  docId: string, fileName: string, folder: string, client: Pick<Client, 'id' | 'name'>, uid: string, ownerName: string, size: number,
) {
  const id = `e_${docId}`;
  if ((await getDoc(doc(db, 'drive', id))).exists()) return;
  const parent = await ensureClientFolder(client, folder, uid, ownerName);
  const { access, path } = await parentAccess(parent);
  await setDoc(doc(db, 'drive', id), {
    type: 'file', name: fileName.slice(0, 200), parentId: parent.id, path, ownerId: uid, ownerName, ownShares: [], ...access,
    sharedRoot: false, size, contentType: 'application/pdf', createdAt: Timestamp.now(),
    linked: true, clientId: client.id, ebinderFolder: parent.ebinderFolder ?? '', ebinderDocId: docId, fromEbinder: true,
  });
  await updateDoc(doc(db, 'ebinderDocs', docId), { driveId: id });
}

/** Replace an item's own shares and recompute access for it and everything beneath it. */
export async function saveShares(item: DriveItem, own: Share[]) {
  const under = await getDocs(query(col(), where('path', 'array-contains', item.id)));
  const nodes = [
    { id: item.id, parentId: item.parentId, ownShares: own },
    ...under.docs.map((d) => ({ id: d.id, parentId: d.data().parentId as string | null, ownShares: (d.data().ownShares ?? []) as Share[] })),
  ];
  let parentAcc: Access | null = null;
  if (item.parentId) {
    const p = (await getDoc(doc(db, 'drive', item.parentId))).data();
    if (p) parentAcc = { viewers: p.viewers, uploaders: p.uploaders };
  }
  const result = propagate(item.id, parentAcc, nodes);
  const entries = [...result.entries()];
  for (let i = 0; i < entries.length; i += MAX_BATCH) {
    const batch = writeBatch(db);
    for (const [id, acc] of entries.slice(i, i + MAX_BATCH)) {
      const extra = id === item.id ? { ownShares: own, sharedRoot: own.length > 0 } : {};
      batch.update(doc(db, 'drive', id), { ...acc, ...extra });
    }
    await batch.commit();
  }
}

/** Moves a folder (with everything in it) under another folder; access is recomputed from the new parent. */
export async function moveFolder(item: DriveItem, dest: DriveItem | null) {
  if (dest && (dest.id === item.id || dest.path.includes(item.id))) throw new Error('Cannot move a folder into itself.');
  const under = (await getDocs(query(col(), where('path', 'array-contains', item.id)))).docs;
  const newPath = dest ? [...dest.path, dest.id] : [];
  const nodes = [
    { id: item.id, parentId: dest?.id ?? null, ownShares: item.ownShares ?? [] },
    ...under.map((d) => ({ id: d.id, parentId: d.data().parentId as string | null, ownShares: (d.data().ownShares ?? []) as Share[] })),
  ];
  const acc = propagate(item.id, dest ? { viewers: dest.viewers, uploaders: dest.uploaders } : null, nodes);
  const ops: { id: string; data: Record<string, unknown> }[] = [
    { id: item.id, data: { parentId: dest?.id ?? null, path: newPath, ...(acc.get(item.id) ?? {}) } },
    ...under.map((d) => {
      const p = d.data().path as string[];
      return { id: d.id, data: { path: [...newPath, ...p.slice(p.indexOf(item.id))], ...(acc.get(d.id) ?? {}) } };
    }),
  ];
  for (let i = 0; i < ops.length; i += MAX_BATCH) {
    const b = writeBatch(db);
    ops.slice(i, i + MAX_BATCH).forEach((o) => b.update(doc(db, 'drive', o.id), o.data));
    await b.commit();
  }
}

/** Deletes a folder, everything inside it, and the stored files. A file that came from eBinders only leaves the file manager. */
export async function deleteItem(item: DriveItem) {
  const under = item.type === 'folder' ? (await getDocs(query(col(), where('path', 'array-contains', item.id)))).docs : [];
  const all = [item as Partial<DriveItem> & { id: string }, ...under.map((d) => ({ ...(d.data() as DriveItem), id: d.id }))];
  for (const f of all) {
    if (f.type !== 'file') continue;
    if (!f.fromEbinder) await deleteObject(ref(storage, `drive/${f.id}`)).catch(() => {});
    // The linked eBinder document goes too, unless the file was uploaded in eBinders first.
    if (f.ebinderDocId && !f.fromEbinder) await deleteDoc(doc(db, 'ebinderDocs', f.ebinderDocId)).catch(() => {});
  }
  for (let i = 0; i < all.length; i += MAX_BATCH) {
    const batch = writeBatch(db);
    all.slice(i, i + MAX_BATCH).forEach((f) => batch.delete(doc(db, 'drive', f.id)));
    await batch.commit();
  }
  // A client record that was made from a deleted client folder goes with it.
  for (const f of all) {
    if (f.type !== 'folder' || !(f.id === item.id || f.parentId === item.id)) continue;
    const c = await getDoc(doc(db, 'clients', f.id)).catch(() => null);
    if (c?.exists() && c.data().fromFolder) await deleteDoc(doc(db, 'clients', f.id)).catch(() => {});
  }
  // Remember that a client's folder (or one of its eBinder folders) was removed on purpose, so opening the file
  // manager does not recreate it.
  for (const f of all) {
    if (f.type !== 'folder' || !f.clientId) continue;
    const ref0 = doc(db, 'clients', f.clientId);
    if (f.id === clientFolderId(f.clientId)) await updateDoc(ref0, { folderRemoved: true }).catch(() => {});
    else if (f.parentId === clientFolderId(f.clientId) && f.ebinderFolder) await updateDoc(ref0, { skipFolders: arrayUnion(f.ebinderFolder) }).catch(() => {});
  }
}

/** Where a file's bytes are: the file manager, or (for files linked to an eBinder document) that document's current PDF. */
export async function fileUrl(item: DriveItem): Promise<string> {
  if (item.ebinderDocId) {
    const d = (await getDoc(doc(db, 'ebinderDocs', item.ebinderDocId))).data();
    if (d?.pdfPath) return getDownloadURL(ref(storage, d.pdfPath));
  }
  return getDownloadURL(ref(storage, `drive/${item.id}`));
}

/** The folder names found inside client folders, with how many clients have each (used to set the eBinder categories). */
export async function discoverCategories(clientFolderIds: string[]): Promise<{ name: string; count: number }[]> {
  const counts = new Map<string, number>();
  for (let i = 0; i < clientFolderIds.length; i += 30) {
    const snap = await getDocs(query(col(), where('parentId', 'in', clientFolderIds.slice(i, i + 30)), where('type', '==', 'folder'), where('linked', '==', true)));
    for (const d of snap.docs) { const n = String(d.data().name).trim(); counts.set(n, (counts.get(n) ?? 0) + 1); }
  }
  return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/**
 * Creates a category folder inside a client's folder the way the agency keeps it: for categories kept by year there is a
 * folder for the current year, and for those kept by month, only the current month inside it (so a client created in
 * December gets 2026 / 12.December).
 */
export async function createCategoryFor(client: Pick<Client, 'id' | 'name' | 'folderId'> & { status?: ClientStatus }, category: string, shape: CategoryShape | undefined, uid: string, ownerName: string, date = new Date()) {
  const cat = await ensureClientFolder(client, category, uid, ownerName);
  if (!shape?.years) return cat;
  const kids = await getDocs(query(col(), where('parentId', '==', cat.id), where('type', '==', 'folder')));
  const yName = String(date.getFullYear());
  const yHit = kids.docs.find((d) => String(d.data().name).trim() === yName);
  const year: DriveItem = yHit ? { ...(yHit.data() as DriveItem), id: yHit.id } : await createFolder(yName, cat, uid, ownerName);
  if (!shape.months) return year;
  const m = date.getMonth() + 1;
  const subs = await getDocs(query(col(), where('parentId', '==', year.id), where('type', '==', 'folder')));
  if (subs.docs.some((d) => monthNo(String(d.data().name)) === m)) return year;
  return createFolder(`${m}.${MONTHS[m - 1]}`, year, uid, ownerName);
}

/** A new client's whole binder: every category in the template, in the agency's year and month format. */
export async function createClientBinder(client: Pick<Client, 'id' | 'name' | 'folderId'> & { status?: ClientStatus }, template: { folders: string[]; structure: Record<string, CategoryShape> }, uid: string, ownerName: string) {
  await ensureClientFolder(client, '', uid, ownerName);
  for (const f of template.folders) await createCategoryFor(client, f, template.structure[f], uid, ownerName);
}

/** The folder names found inside client folders, how many clients have each, and whether each is kept by year and month. */
export async function discoverStructure(clientFolderIds: string[]): Promise<{ name: string; count: number; shape: CategoryShape }[]> {
  const cats = new Map<string, DriveItem[]>();
  for (let i = 0; i < clientFolderIds.length; i += 30) {
    const snap = await getDocs(query(col(), where('parentId', 'in', clientFolderIds.slice(i, i + 30)), where('type', '==', 'folder'), where('linked', '==', true)));
    for (const d of snap.docs) { const n = String(d.data().name).trim(); cats.set(n, [...(cats.get(n) ?? []), { ...(d.data() as DriveItem), id: d.id }]); }
  }
  const out: { name: string; count: number; shape: CategoryShape }[] = [];
  for (const [name, list] of cats) {
    // Look at up to 30 of this category's folders: do they hold year folders, and do those hold month folders?
    const ids = list.slice(0, 30).map((x) => x.id);
    const kids = await getDocs(query(col(), where('parentId', 'in', ids), where('type', '==', 'folder'), where('linked', '==', true)));
    const years = kids.docs.filter((d) => isYear(String(d.data().name)));
    let months = false;
    if (years.length) {
      const yIds = years.slice(0, 30).map((d) => d.id);
      const subs = await getDocs(query(col(), where('parentId', 'in', yIds), where('type', '==', 'folder'), where('linked', '==', true)));
      months = subs.docs.some((d) => monthNo(String(d.data().name)) > 0);
    }
    out.push({ name, count: list.length, shape: { years: years.length > 0, months } });
  }
  return out.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** Moves one file or folder under another folder (access follows the new parent). */
export async function moveItem(item: DriveItem, dest: DriveItem) {
  if (item.type === 'folder') return moveFolder(item, dest);
  await updateDoc(doc(db, 'drive', item.id), { parentId: dest.id, path: [...dest.path, dest.id], viewers: dest.viewers, uploaders: dest.uploaders });
}

async function mergeInto(target: DriveItem, source: DriveItem) {
  const kids = await getDocs(query(col(), where('parentId', '==', source.id)));
  const tFolders = await getDocs(query(col(), where('parentId', '==', target.id), where('type', '==', 'folder')));
  for (const k of kids.docs) {
    const item = { ...(k.data() as DriveItem), id: k.id };
    if (item.type === 'folder') {
      const same = tFolders.docs.find((d) => String(d.data().name).trim().toLowerCase() === item.name.trim().toLowerCase());
      if (same) { await mergeInto({ ...(same.data() as DriveItem), id: same.id }, item); continue; }
    }
    await moveItem(item, target);
  }
  await deleteDoc(doc(db, 'drive', source.id));
  const c = await getDoc(doc(db, 'clients', source.id)).catch(() => null);
  if (c?.exists() && c.data().fromFolder) await deleteDoc(doc(db, 'clients', source.id)).catch(() => {});
}

/** Combines duplicate folders into the first one: their contents are moved in, and folders with the same name inside are merged too. */
export async function mergeFolders(target: DriveItem, sources: DriveItem[], onProgress?: (n: number) => void) {
  let n = 0;
  for (const s of sources) { await mergeInto(target, s); onProgress?.(++n); }
}
