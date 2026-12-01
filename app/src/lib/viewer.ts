import { Linking, Platform } from 'react-native';

export interface ViewRequest { name: string; url: string }
type Listener = (r: ViewRequest) => void;
const listeners = new Set<Listener>();
export const onView = (l: Listener) => { listeners.add(l); return () => { listeners.delete(l); }; };

const extOf = (name: string) => name.split('.').pop()?.toLowerCase() ?? '';
const BROWSER_OPENS = ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'txt'];
const IN_APP = ['csv'];
const OFFICE = ['xlsx', 'xls', 'docx', 'doc', 'pptx', 'ppt'];
/** Opens a stored Office file in Microsoft's online viewer, in a new tab. The file's link is handed to that service. */
export const officeViewerUrl = (url: string) => `https://view.officeapps.live.com/op/view.aspx?src=${encodeURIComponent(url)}`;
export const googleViewerUrl = (url: string) => `https://docs.google.com/viewer?url=${encodeURIComponent(url)}`;

/** Saves a file under its real name. Stored files have no extension in their address, so a plain link would save a nameless file that Excel or Word reports as corrupted. */
export async function downloadAs(name: string, url: string) {
  if (Platform.OS !== 'web') return Linking.openURL(url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`The file could not be fetched (HTTP ${res.status}).`);
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/**
 * Opens a file the way the person expects: PDFs, photos and text open in a new tab, spreadsheets and Word documents open
 * in a viewer inside the app, and anything else downloads with its proper name.
 */
export async function openFile(name: string, url: string) {
  if (Platform.OS !== 'web') return Linking.openURL(url);
  const ext = extOf(name);
  if (BROWSER_OPENS.includes(ext)) { window.open(url, '_blank', 'noopener'); return; }
  if (OFFICE.includes(ext)) { window.open(officeViewerUrl(url), '_blank', 'noopener'); return; }
  if (IN_APP.includes(ext)) { listeners.forEach((l) => l({ name, url })); return; }
  await downloadAs(name, url);
}
