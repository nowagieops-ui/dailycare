import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { collection, limit, onSnapshot, query, where } from 'firebase/firestore';
import { useAuth } from '../lib/auth';
import { audit } from '../lib/audit';
import { clientFolderId, ensureDatedFolder, fileUrl, uploadFile } from '../lib/drive';
import { db } from '../lib/firebase';
import { colors } from '../lib/theme';
import type { Client, DriveItem } from '../lib/types';
import { openFile } from '../lib/viewer';
import { Btn, Card, Chips, Muted, s } from '../lib/ui';

const nat = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/** The client's eBinder: the real folders in their file-manager folder (categories, then years and months), with their files. */
export function ClientBinder({ client }: { client: Client }) {
  const { profile } = useAuth();
  const topId = clientFolderId(client.id);
  const [items, setItems] = useState<DriveItem[]>([]);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [target, setTarget] = useState<string[]>([]);
  const [msg, setMsg] = useState('');
  const isSuper = profile?.role === 'super_admin';

  useEffect(() => onSnapshot(
    query(collection(db, 'drive'), where('path', 'array-contains', topId), where('linked', '==', true), limit(6000)),
    (s) => setItems(s.docs.map((d) => ({ ...(d.data() as DriveItem), id: d.id }))), () => {}), [topId]);

  const kids = useMemo(() => {
    const m = new Map<string, DriveItem[]>();
    for (const it of items) m.set(it.parentId ?? '', [...(m.get(it.parentId ?? '') ?? []), it]);
    for (const v of m.values()) v.sort((a, b) => (a.type === b.type ? nat(a.name, b.name) : a.type === 'folder' ? -1 : 1));
    return m;
  }, [items]);
  const cats = (kids.get(topId) ?? []).filter((x) => x.type === 'folder');
  const looseFiles = (kids.get(topId) ?? []).filter((x) => x.type === 'file');
  const countFiles = (id: string): number => (kids.get(id) ?? []).reduce((n, x) => n + (x.type === 'file' ? 1 : countFiles(x.id)), 0);

  function pick() {
    const cat = cats.find((c) => c.id === target[0]);
    if (!cat || !profile) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.onchange = async () => {
      for (const f of Array.from(input.files ?? [])) {
        setMsg(`Uploading ${f.name}…`);
        try {
          const dest = await ensureDatedFolder(cat, new Date(), profile.uid, profile.name);
          const problem = await uploadFile(f, dest, profile.uid, profile.name, true);
          if (problem) { setMsg(problem); return; }
          audit(profile, 'client', `Uploaded "${f.name}" to ${client.name} / ${cat.name}`);
        } catch { setMsg('Upload failed. Try again.'); return; }
      }
      setMsg('Uploaded. It was filed in the right year and month folder.');
    };
    input.click();
  }

  const row = (it: DriveItem, depth: number): ReactElement => {
    const isOpen = !!open[it.id];
    if (it.type === 'file') {
      return (
        <Pressable key={it.id} onPress={async () => openFile(it.name, await fileUrl(it))} style={{ paddingLeft: depth * 16 + 4, paddingVertical: 5, flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          <Ionicons name="document-text-outline" size={16} color={colors.inkSoft} />
          <Text numberOfLines={1} style={{ color: colors.primary, fontWeight: '600', flex: 1 }}>{it.name}</Text>
        </Pressable>
      );
    }
    return (
      <View key={it.id}>
        <Pressable onPress={() => setOpen((o) => ({ ...o, [it.id]: !isOpen }))} style={{ paddingLeft: depth * 16, paddingVertical: 6, flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          <Ionicons name={isOpen ? 'chevron-down' : 'chevron-forward'} size={16} color={colors.inkSoft} />
          <Ionicons name="folder" size={18} color="#E8B93C" />
          <Text style={{ fontWeight: '700', color: colors.ink, flex: 1 }}>{it.name} <Text style={{ color: colors.inkFaint, fontWeight: '500' }}>({countFiles(it.id)})</Text></Text>
        </Pressable>
        {isOpen && (kids.get(it.id) ?? []).map((k) => row(k, depth + 1))}
        {isOpen && (kids.get(it.id) ?? []).length === 0 && <Text style={{ paddingLeft: (depth + 1) * 16 + 24, color: colors.inkFaint, fontSize: 13 }}>Empty</Text>}
      </View>
    );
  };

  return (
    <Card>
      <Text style={s.h2}>{client.name}'s eBinder</Text>
      <Muted>These are this client's folders in the file manager, so a file added in either place shows up in both.</Muted>
      {cats.length === 0 && <Muted>No folders yet for this client.</Muted>}
      {cats.map((c) => row(c, 0))}
      {looseFiles.map((f) => row(f, 0))}
      {isSuper && Platform.OS === 'web' && cats.length > 0 && (
        <View style={{ gap: 8, borderTopWidth: 1, borderTopColor: colors.line, paddingTop: 10 }}>
          <Text style={{ fontWeight: '700', color: colors.ink }}>Upload to a folder</Text>
          <Muted>Folders kept by year and month get the new year or month made automatically (such as 2027, then 1.January).</Muted>
          <Chips options={cats.map((c) => ({ value: c.id, label: c.name }))} selected={target} onToggle={(v) => setTarget([v])} />
          <View style={{ width: 190 }}><Btn label="Choose files" onPress={pick} disabled={target.length === 0} /></View>
        </View>
      )}
      {msg ? <Muted>{msg}</Muted> : null}
    </Card>
  );
}
