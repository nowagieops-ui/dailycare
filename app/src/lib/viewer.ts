import { Linking, Platform } from 'react-native';

export interface ViewRequest { name: string; url: string }
type Listener = (r: ViewRequest) => void;
const listeners = new Set<Listener>();
export const onView = (l: Listener) => { listeners.add(l); return () => { listeners.delete(l); }; };

const extOf = (name: string) => name.split('.').pop()?.toLowerCase() ?? '';
const BROWSER_OPENS = ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'txt'];
const IN_APP = ['xlsx', 'csv', 'docx'];

/** Saves a file under its real name. Stored files have no extension in their address, so a plain link would save a nameless file that Excel or Word reports as corrupted. */
export async function downloadAs(name: string, url: string) {
  if (Platform.OS !== 'web') return Linking.openURL(url);
  const blob = await (await fetch(url)).blob();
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
  if (IN_APP.includes(ext)) { listeners.forEach((l) => l({ name, url })); return; }
  await downloadAs(name, url);
}
