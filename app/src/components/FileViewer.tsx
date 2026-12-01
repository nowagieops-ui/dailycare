import { useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { colors } from '../lib/theme';
import { downloadAs, googleViewerUrl, officeViewerUrl, onView, type ViewRequest } from '../lib/viewer';
import { Btn, Muted } from '../lib/ui';

type Sheet = { name: string; rows: string[][] };
const MAX_ROWS = 500;
const MAX_COLS = 40;

const cell = (v: unknown) => (v === null || v === undefined ? '' : v instanceof Date ? v.toLocaleDateString() : String(v));

/** Small CSV reader that understands quoted fields. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cur = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur.length || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

/** In-app preview for spreadsheets and Word documents, read in the browser so the file never leaves it. */
export function FileViewerHost() {
  const [req, setReq] = useState<ViewRequest | null>(null);
  const [sheets, setSheets] = useState<Sheet[] | null>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState(0);

  useEffect(() => onView((r) => { setReq(r); setSheets(null); setHtml(null); setErr(''); setTab(0); }), []);
  useEffect(() => {
    if (!req) return;
    let live = true;
    (async () => {
      try {
        const ext = req.name.split('.').pop()?.toLowerCase();
        const res = await fetch(req.url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (ext === 'csv') {
          const rows = parseCsv(await res.text());
          if (live) setSheets([{ name: 'Sheet 1', rows }]);
        } else if (ext === 'xlsx') {
          const { default: read } = await import('read-excel-file/browser');
          const out = (await read(await res.blob())) as unknown as { sheet: string; data: unknown[][] }[];
          if (live) setSheets(out.map((s) => ({ name: s.sheet, rows: s.data.map((r) => r.map(cell)) })));
        } else if (ext === 'docx') {
          const mammoth = await import('mammoth/mammoth.browser');
          const r = await mammoth.convertToHtml({ arrayBuffer: await res.arrayBuffer() });
          if (live) setHtml(r.value);
        }
      } catch (e) {
        if (live) setErr(`This file could not be previewed here (${(e as Error).message || 'unreadable'}).`);
      }
    })();
    return () => { live = false; };
  }, [req]);

  if (!req || Platform.OS !== 'web') return null;
  const sheet = sheets?.[tab];
  const cols = sheet ? Math.min(MAX_COLS, Math.max(0, ...sheet.rows.map((r) => r.length))) : 0;
  return (
    <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 2000, backgroundColor: 'rgba(25,13,57,0.55)', padding: 16, alignItems: 'center', justifyContent: 'center' }}>
      <View style={{ width: '100%', maxWidth: 1100, height: '100%', backgroundColor: colors.paper, borderRadius: 14, overflow: 'hidden' }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderBottomWidth: 1, borderBottomColor: colors.line, flexWrap: 'wrap' }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 160, fontWeight: '800', fontSize: 16, color: colors.navy }}>{req.name}</Text>
          <View style={{ width: 130 }}><Btn label="Download" tone="ghost" onPress={() => downloadAs(req.name, req.url).catch((e) => setErr((e as Error).message))} /></View>
          <View style={{ width: 100 }}><Btn label="Close" onPress={() => setReq(null)} /></View>
        </View>
        {err ? (
          <View style={{ padding: 16, gap: 10 }}>
            <Text style={{ color: colors.red }}>{err}</Text>
            <Muted>Try opening it in an online viewer instead, or download it.</Muted>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              <View style={{ width: 200 }}><Btn label="Open in Office Online" onPress={() => window.open(officeViewerUrl(req.url), '_blank', 'noopener')} /></View>
              <View style={{ width: 200 }}><Btn label="Open in Google viewer" tone="ghost" onPress={() => window.open(googleViewerUrl(req.url), '_blank', 'noopener')} /></View>
            </View>
          </View>
        ) : null}
        {!err && !sheets && html === null && <View style={{ padding: 16 }}><Muted>Opening…</Muted></View>}
        {sheets && sheets.length > 1 && (
          <ScrollView horizontal style={{ flexGrow: 0, borderBottomWidth: 1, borderBottomColor: colors.line }}>
            {sheets.map((s, i) => (
              <Pressable key={i} onPress={() => setTab(i)} style={{ paddingVertical: 10, paddingHorizontal: 14, borderBottomWidth: 2, borderBottomColor: tab === i ? colors.primary : 'transparent' }}>
                <Text style={{ fontWeight: '700', color: tab === i ? colors.primary : colors.inkSoft }}>{s.name}</Text>
              </Pressable>
            ))}
          </ScrollView>
        )}
        {sheet && (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12 }}>
            <ScrollView horizontal>
              {/* A plain table: spreadsheets are grids, and the browser lays them out best. */}
              <table style={{ borderCollapse: 'collapse', fontSize: 13, fontFamily: 'inherit' }}>
                <tbody>
                  {sheet.rows.slice(0, MAX_ROWS).map((r, i) => (
                    <tr key={i}>
                      {Array.from({ length: cols }).map((_, j) => (
                        <td key={j} style={{ border: `1px solid ${colors.line}`, padding: '4px 8px', whiteSpace: 'nowrap', background: i === 0 ? colors.tint : undefined, fontWeight: i === 0 ? 700 : 400 }}>{r[j] ?? ''}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollView>
            {(sheet.rows.length > MAX_ROWS) && <Muted>Showing the first {MAX_ROWS} of {sheet.rows.length} rows. Download the file to see everything.</Muted>}
            {sheet.rows.length === 0 && <Muted>This sheet is empty.</Muted>}
          </ScrollView>
        )}
        {html !== null && (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 20 }}>
            <div style={{ maxWidth: 800, margin: '0 auto', lineHeight: 1.6, color: colors.ink }} dangerouslySetInnerHTML={{ __html: html }} />
          </ScrollView>
        )}
      </View>
    </View>
  );
}
