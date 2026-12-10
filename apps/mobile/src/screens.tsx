import { isPlatformAdmin } from './roles';
import { ADMIN_NAV } from './admin-navigation';
/** Domain building blocks shared by trader / broker / admin screens. */
import { ReenableResetTrader } from './resets';
import { useSoleAdmin } from './sole-admin';
import { router, useFocusEffect } from 'expo-router';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing, Linking, PanResponder, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { API_URL, gql, newKey, subscribe } from './api';
import { useActive } from './active';
import { lessEntryBrokerage, markPosition, positionPnlTotal, type FeeRates, type MarkablePosition } from './position-mark';
import { createQuoteCache } from './quote-cache';
import { NUM_SCALE, tradeFeedback, usePrefs, usePrivate } from './prefs';
import { useSplashActive } from './splash';
import { CONSENT_FIELDS, deviceLabel, LOGIN_FIELDS, LOGIN_LABEL, stamp, type ConsentRecord, type LoginEvent } from './activity';
import { useAuth } from './auth';
import { PushPermission } from './push-permission';
import { canUseSystemPush } from './push';
import { newPaymentDraft, paymentError, paymentInput, PaymentReferenceFields, ReceivingAccountPicker } from './payment-details';
import { QuickTradeSheet } from './quick-trade';
import { expiryLabel, fullName, scriptTitle } from './names';
import { ScriptName } from './script-name';
import { ModifyOrderSheet, type PendingOrder } from './modify-order';
import { Icon } from './icons';
import { CTL, inr, initials, R, S, shortSymbol, toneOfValue, useTheme, when } from './theme';
import {
  Badge, Button, Change, Chips, DateField, Divider, Empty, ErrorState, Field, IconButton, IconMark, ListRow, Lines, Mark, Metrics, Notice, Row, Screen, SearchBox,
  Flash, PriceBox, Section, Sheet, Skeleton, Spread, StatusBadge, SwipeRow, T, Tabs, tap, toast, useQuery, VList, ymdLabel,
} from './ui';

export interface Quote { instrumentId: string; ltp: string; bid?: string; ask?: string; high?: string; low?: string; change?: string; changePct?: string; ts?: string; source: string; open?: string; close?: string; volume?: string; avgPrice?: string; lowerCircuit?: string; upperCircuit?: string; depth?: { levels: { bidQty: number; bidPrice: string; askPrice: string; askQty: number }[]; totalBidQty?: number; totalAskQty?: number } }
export const QF = 'instrumentId ltp bid ask high low change changePct ts source open close volume avgPrice';
interface Inst { id: string; symbol: string; name: string; exchange: string; segment: string; expiry?: string; lotClass?: 'MINI' | 'MEGA'; lotLabel?: string; category?: string }
const INST_FIELDS = 'id symbol name exchange segment expiry lotClass lotLabel category';
type Cat = '' | 'FUTURES' | 'MCX' | 'OPTIONS' | 'FOREX' | 'CRYPTO' | 'US_STOCK' | 'COMEX' | 'US_INDEX';
const MARKET_CATEGORIES: { k: Cat; label: string }[] = [{ k: 'FUTURES', label: 'Futures' }, { k: 'MCX', label: 'MCX' }, { k: 'OPTIONS', label: 'Options' }, { k: 'FOREX', label: 'Forex' }, { k: 'CRYPTO', label: 'Crypto' }, { k: 'US_STOCK', label: 'US Stock' }, { k: 'COMEX', label: 'COMEX' }, { k: 'US_INDEX', label: 'US Index' }, { k: '', label: 'All' }];
type Lot = '' | 'MINI' | 'MEGA';

/** Market tabs (same as the web portal) and, for MCX, Mini / Mega. */
function MarketFilter({ cat, lot, onCat, onLot }: { cat: Cat; lot: Lot; onCat: (c: Cat) => void; onLot: (l: Lot) => void }) {
  return (
    <View style={{ gap: S[2] }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingRight: S[4] }}>
        <Chips value={cat} onChange={(c) => { onCat(c); onLot(c === 'MCX' ? 'MINI' : ''); }} items={[{ k: '', label: 'All' }, { k: 'FUTURES', label: 'Futures' }, { k: 'MCX', label: 'MCX' }, { k: 'OPTIONS', label: 'Options' }, { k: 'FOREX', label: 'Forex' }, { k: 'CRYPTO', label: 'Crypto' }, { k: 'US_STOCK', label: 'US Stock' }, { k: 'COMEX', label: 'COMEX' }, { k: 'US_INDEX', label: 'US Index' }]} />
      </ScrollView>
      {cat === 'MCX' && <Chips value={lot} onChange={onLot} items={[{ k: 'MINI', label: 'Mini' }, { k: 'MEGA', label: 'Mega' }]} />}
    </View>
  );
}

/** "Mini · 100 g" for MCX instruments; "Lot · 1,000 USD" for others with a lot label. */
/** "24 Nov · 19:04:27": contract expiry and when the price last changed (IST). */
const expiryTime = (expiry?: string, ts?: string) =>
  `${expiry ? `${new Date(expiry).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })} · ` : ''}${ts ? new Date(ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }) : '—'}`;

const scriptPrice = (value?: string) => inr(value).replace(/\.00$/, '');

/** Bid (red) and ask (green) boxes; each blinks green when its price rises and red when it falls. Low / High below. */
function BidAsk({ id, qq, onPick, compact, slim }: { id: string; qq?: Quote; onPick?: (side: 'BUY' | 'SELL') => void; compact?: boolean; slim?: boolean }) {
  const t = useTheme();
  const { width } = useWindowDimensions();
  const { prefs } = usePrefs();
  const columnWidth = Math.min(130, Math.max(68, (width - 100) * .25) * Math.max(1, NUM_SCALE[prefs.numberSize]));
  return (
    <>
      {(['SELL', 'BUY'] as const).map((sd) => {
        const v = sd === 'BUY' ? qq?.ask : qq?.bid;
        return (
          <Pressable key={sd} onPress={() => { tap(); if (onPick) onPick(sd); else router.push(`/instrument/${id}?side=${sd}`); }} accessibilityRole="button" accessibilityLabel={`${sd === 'BUY' ? 'Buy' : 'Sell'} at ${v ?? ''}`} style={{ width: columnWidth, alignItems: 'stretch', gap: slim ? 2 : compact ? 3 : 5 }}>
            {/* Blinks dark green when the price rises, dark red when it falls. */}
            <PriceBox high={qq?.high} low={qq?.low} value={v} bg={sd === 'BUY' ? t.posSoft : t.negSoft} border={sd === 'BUY' ? t.posText + '59' : t.negText + '59'} style={{ borderRadius: compact ? 10 : 12, overflow: 'hidden', width: columnWidth, minHeight: slim ? 34 : CTL.tap, paddingVertical: slim ? 5 : compact ? 8 : 12, paddingHorizontal: 3, alignItems: 'center', justifyContent: 'center' }}>
              {(blink) => <T v="num" c={sd === 'BUY' ? 'pos' : 'neg'} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.65} style={{ fontSize: compact ? 13 : 14, ...(blink ? { color: '#fff' } : {}) }}>{scriptPrice(v)}</T>}
            </PriceBox>
            {slim
              ? <T v="xs" n w="600" c="text2" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7} style={{ textAlign: 'center', fontSize: 10, lineHeight: 12 }}>{sd === 'BUY' ? `H: ${scriptPrice(qq?.high)}` : `L: ${scriptPrice(qq?.low)}`}</T>
              : <T v="xs" numberOfLines={1} adjustsFontSizeToFit style={{ textAlign: 'center', fontSize: 10 }}>{sd === 'BUY' ? `H ${scriptPrice(qq?.high)}` : `L ${scriptPrice(qq?.low)}`}</T>}
          </Pressable>
        );
      })}
    </>
  );
}

const lotText = (i: Inst) => (i.category === 'MCX' ? `${i.lotClass === 'MEGA' ? 'Mega' : 'Mini'}${i.lotLabel ? ` · ${i.lotLabel}` : ''}` : i.lotLabel ? `Lot · ${i.lotLabel}` : '');
const marketText = (i: Inst) => (i.category === 'FOREX' ? 'Forex' : i.exchange) + (i.expiry ? ` · ${new Date(i.expiry).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}` : '');

/**
 * Live quotes by instrument id. Streams only while the screen is in use; on return it re-reads a snapshot.
 * Quotes that didn't change keep their object identity, so memoised rows skip re-rendering.
 */
const liveQuoteCache = createQuoteCache<Quote>();
export function useLiveQuotes(ids: string[], details = false) {
  const [q, setQ] = useState(liveQuoteCache.current);
  const key = [...new Set(ids)].sort().join(',');
  const fields = details ? `${QF} lowerCircuit upperCircuit depth { levels { bidQty bidPrice askPrice askQty } totalBidQty totalAskQty }` : QF;
  const active = useActive();
  useEffect(() => {
    if (!key || !active) return;
    const list = key.split(',').slice(0, 1000);
    let stopped = false;
    const watched = new Set(list);
    setQ(liveQuoteCache.current());
    const unwatch = liveQuoteCache.subscribe(changed => {
      if (changed.some(id => watched.has(id))) setQ(liveQuoteCache.current());
    });
    let fetching = false;
    const snapshot = async () => {
      if (fetching || stopped) return;
      fetching = true;
      const revisions = liveQuoteCache.capture(list);
      try {
        const d = await gql<{ quotes: Quote[] }>(`query($i:[ID!]!){ quotes(instrumentIds:$i){ ${fields} } }`, { i: list });
        if (!stopped) liveQuoteCache.merge(d.quotes, revisions);
      }
      catch { /* Keep the last good quote until the stream or heartbeat recovers. */ }
      finally { fetching = false; }
    };
    void snapshot();
    const timer = setInterval(() => { void snapshot(); }, list.length > 50 ? 6000 : 3000);
    const unsubscribe = subscribe<{ quotesUpdated: Quote[] }>(`subscription($i:[ID!]!){ quotesUpdated(instrumentIds:$i){ ${fields} } }`, { i: list }, (d) => {
      if (!stopped) liveQuoteCache.merge(d.quotesUpdated);
    });
    return () => { stopped = true; clearInterval(timer); unsubscribe(); unwatch(); };
  }, [key, active, fields]);
  return q;
}

/** Header search button: opens the instrument search. */
export function SearchButton() {
  return <IconButton icon="search" label="Search instruments" onPress={() => router.push('/search')} />;
}

const SearchRow = memo(function SearchRow({ i, qq, inList, onToggle, pending, simple, blocked }: { i: Inst; qq?: Quote; inList: boolean; onToggle: (i: Inst) => void; pending: boolean; simple?: boolean; /** Listed, but its exchange can't be added for now. */ blocked?: boolean }) {
  const t = useTheme();
  const sym = shortSymbol(i.symbol);
  const toggle = (
    <Pressable disabled={pending} onPress={() => onToggle(i)} accessibilityRole="button" accessibilityLabel={`${inList ? 'Remove from watchlist' : blocked ? 'Not applicable for now' : 'Add to watchlist'}: ${i.symbol}`} accessibilityState={{ disabled: pending, selected: inList, busy: pending }}
      style={({ pressed }) => (inList
        // Added: one tap removes it again (a wrong pick is undone straight away).
        ? { height: 36, paddingHorizontal: 12, flexDirection: 'row', gap: 4, borderWidth: 1, borderColor: t.neg, borderRadius: R.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: pressed ? t.negSoft : t.bg, opacity: pending ? 0.5 : 1 }
        : { width: CTL.tap, height: CTL.tap, borderWidth: 1, borderColor: t.line2, borderRadius: R.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: pressed ? t.bg3 : blocked ? t.bg2 : t.bg, opacity: pending || blocked ? 0.45 : 1 })}>
      {inList ? <><Icon name="x" color={t.neg} size={16} strokeWidth={2} /><T v="sm" w="600" c="neg">Remove</T></> : <Icon name="plus" color={t.text2} size={20} />}
    </Pressable>
  );
  if (simple) return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: S[3], minHeight: 96, paddingVertical: S[4], borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.line }}>
      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        <ScriptName i={i} extra={inList ? <T v="xs" c="brand" w="800">✓ Added</T> : null} />
        {!!lotText(i) && <T v="xs">{lotText(i)}</T>}
      </View>
      {toggle}
    </View>
  );
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: S[2], paddingVertical: S[3], borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.line }}>
      <Pressable onPress={() => router.push(`/instrument/${i.id}`)} accessibilityRole="button" accessibilityLabel={`${sym}, ${qq?.ltp ?? ''}, open chart`} style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <ScriptName i={i} />
        <Row gap={6} style={{ flexWrap: 'wrap' }}><T v="num" c={toneOfValue(qq?.change) === 'neg' ? 'neg' : 'pos'}>{inr(qq?.ltp)}</T><Change value={qq?.change} pct={qq?.changePct} pctOnly /></Row>
        <Row gap={6}>{lotText(i) ? <Badge text={lotText(i)} tone={i.lotClass === 'MEGA' ? 'info' : undefined} /> : null}<T v="xs" numberOfLines={1} style={{ flexShrink: 1 }}>{expiryTime(i.expiry, qq?.ts)}</T></Row>
      </Pressable>
      <BidAsk id={i.id} qq={qq} />
      {toggle}
    </View>
  );
});

/** Add mode is a simple contract picker; regular search also shows live prices. */
export function SearchView({ addMode, listIndex = 0 }: { addMode?: boolean; listIndex?: 0 | 1 } = {}) {
  const t = useTheme();
  const [q, setQ] = useState('');
  const [cat, setCat] = useState<Cat>(addMode ? 'FUTURES' : '');
  const [lot, setLot] = useState<Lot>('');
  const [res, setRes] = useState<Inst[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [selection, setSelection] = useState<Record<string, boolean>>({});
  const [pendingIds, setPendingIds] = useState<string[]>([]);
  const changing = useRef(new Set<string>());
  const counts = useQuery<{ instrumentCategoryCounts: { category: Cat; count: number }[] }>(`{ instrumentCategoryCounts { category count } }`);
  useEffect(() => {
    setRes(null);
    let current = true;
    const h = setTimeout(() => gql<{ searchInstruments: Inst[] }>(`query($q:String!,$c:String,$l:String,$n:Int!){ searchInstruments(query:$q, category:$c, lotClass:$l, limit:$n){ ${INST_FIELDS} } }`, { q: q.trim(), c: cat || undefined, l: cat === 'MCX' && lot ? lot : undefined, n: addMode ? 500 : 100 }).then((d) => { if (current) { setErr(null); setRes(d.searchInstruments); } }).catch((e) => { if (current) { setErr((e as Error).message); setRes([]); } }), q ? 180 : 0);
    return () => { current = false; clearTimeout(h); };
  }, [q, cat, lot, nonce, addMode]);
  const wl = useQuery<{ watchlist: { instrument: { id: string } }[] }>(`query($l:Int!){ watchlist(listIndex:$l){ instrument{ id } } }`, { l: listIndex });
  const { settings } = useAuth();
  const allowed = settings?.watchlistExchanges ?? ['MCX'];
  const canAdd = useCallback((i: Inst) => allowed.includes(i.exchange), [allowed.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const inList = useMemo(() => {
    const selected = new Set((wl.data?.watchlist ?? []).map((w) => w.instrument.id));
    for (const [id, included] of Object.entries(selection)) {
      if (included) selected.add(id); else selected.delete(id);
    }
    return selected;
  }, [wl.data, selection]);
  const quotes = useLiveQuotes(addMode ? [] : (res ?? []).map((i) => i.id));
  const onToggle = useCallback(async (i: Inst) => {
    if (changing.current.has(i.id)) return;
    // Every script is listed, but only some exchanges (MCX for now) can be added.
    if (!inList.has(i.id) && !canAdd(i)) { tap(); toast('This script is not applicable for now.', true); return; }
    changing.current.add(i.id);
    setPendingIds((ids) => [...ids, i.id]);
    const remove = inList.has(i.id);
    try {
      const mutation = remove ? 'removeFromWatchlist' : 'addToWatchlist';
      await gql(`mutation($l:Int!,$i:ID!){ ${mutation}(listIndex:$l, instrumentId:$i) }`, { l: listIndex, i: i.id });
      setSelection((s) => ({ ...s, [i.id]: !remove }));
      tap(); toast(remove ? `${fullName(i)} removed from Watchlist ${listIndex + 1}` : `${fullName(i)} added to Watchlist ${listIndex + 1}. Wrong one? Tap Remove.`);
    }
    catch (e) { toast((e as Error).message, true); }
    finally { changing.current.delete(i.id); setPendingIds((ids) => ids.filter((id) => id !== i.id)); }
  }, [inList, listIndex, canAdd]);
  const pickerHeader = addMode ? (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: S[2], paddingHorizontal: S[2], paddingVertical: S[2], borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.line }}>
      <IconButton icon="chevronLeft" label="Back to watchlist" onPress={() => router.canGoBack() ? router.back() : router.replace('/(trader)/watchlist')} />
      <View style={{ flex: 1, minWidth: 0 }}><SearchBox value={q} onChangeText={setQ} placeholder="Search scripts…" autoFocus /></View>
      <T v="xs" style={{ paddingRight: S[2] }}>{inList.size} added</T>
    </View>
  ) : undefined;
  const categoryItems = MARKET_CATEGORIES.map((c) => {
    const rows = counts.data?.instrumentCategoryCounts;
    const count = c.k ? rows?.find((v) => v.category === c.k)?.count ?? 0 : rows?.reduce((sum, v) => sum + v.count, 0);
    return { k: c.k, label: `${c.label.toUpperCase()}${rows ? `  ${count}` : ''}` };
  });
  const filters = addMode ? (
    <View style={{ gap: S[2] }}>
      <Tabs scroll value={cat} onChange={(c) => { setCat(c); setLot(c === 'MCX' ? 'MINI' : ''); }} items={categoryItems} />
      {cat === 'MCX' && <Chips value={lot} onChange={setLot} items={[{ k: 'MINI', label: 'Mini' }, { k: 'MEGA', label: 'Mega' }]} />}
    </View>
  ) : (
    <View style={{ gap: S[3] }}>
      <SearchBox value={q} onChangeText={setQ} placeholder="Symbol or company, e.g. GOLDM, RELIANCE" autoFocus />
      <MarketFilter cat={cat} lot={lot} onCat={setCat} onLot={setLot} />
    </View>
  );
  return (
    <Screen back title={addMode ? 'Add script' : 'Search'} header={pickerHeader} scroll={false}>
      <VList data={res ?? []} keyOf={(i) => i.id}
        header={<View style={{ gap: S[2] }}>{filters}{wl.error && !wl.data ? <ErrorState error={wl.error} retry={wl.refetch} /> : null}</View>}
        footer={res?.length === 500 ? <T v="xs">Showing the first 500 instruments. Search to narrow the list.</T> : undefined}
        empty={res === null ? <Skeleton rows={5} /> : err ? <ErrorState error={err} retry={() => setNonce((n) => n + 1)} /> : <Empty icon="search" title={q ? `No instruments match “${q}”` : 'Nothing listed here yet'}>{q ? 'Try the symbol, like NIFTY or GOLDM.' : 'Instruments appear here once they are loaded.'}</Empty>}
        render={(i) => <SearchRow i={i} simple={addMode} qq={quotes[i.id]} inList={inList.has(i.id)} blocked={!canAdd(i)} pending={pendingIds.includes(i.id) || !wl.data} onToggle={onToggle} />} />
    </Screen>
  );
}

/** Bell with unread count, used in headers; the theme switch sits beside it. */
export function BellButton() {
  const demo = useAuth().me?.isDemo === true;
  const { data } = useQuery<{ unreadNotificationCount: number }>(`{ unreadNotificationCount }`, undefined, 30_000, demo);
  const n = data?.unreadNotificationCount ?? 0;
  return (
    <>
      <ThemeButton />
      {!demo && <IconButton icon="bell" label={`Notifications${n ? `, ${n} unread` : ''}`} badge={n} onPress={() => router.push('/notifications')} />}
    </>
  );
}

const THEME_ORDER = ['system', 'light', 'dark'] as const;
const THEME_INFO = {
  system: { label: 'System', d: 'M3 5h18v11H3zM8 20h8M12 16v4' },
  light: { label: 'Light', d: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10ZM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4' },
  dark: { label: 'Dark', d: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z' },
} as const;

/** Header switch: System → Light → Dark. Same setting as Profile → Preferences → Theme. */
/** Shown until the server sends its own list (Super Admin can edit it: Configuration → ui.guidelinesHi). */
const DEFAULT_GUIDELINES_HI = [
  'अपनी पोज़िशन Buy या Sell करते समय, Next Day के लिए CF (Carry Forward) करने से पहले Lot size के हिसाब से मार्जिन ज़रूर चेक करें।',
  'CF मार्जिन होने पर ही सौदा Next Day तक बना रहेगा।',
  'अन्यथा रात 11:30 बजे सौदा Auto Cut हो जाएगा।',
];

/** Positions header button "नियम": opens the MCX guideline in Hindi (only on the Positions screen). */
export function GuideButton({ blink }: { /** Blink a few times whenever the screen comes into view. */ blink?: boolean } = {}) {
  const t = useTheme();
  const { settings } = useAuth();
  const [open, setOpen] = useState(false);
  const pulse = useRef(new Animated.Value(1)).current;
  useFocusEffect(useCallback(() => {
    if (!blink) return;
    const step = Animated.sequence([
      Animated.timing(pulse, { toValue: 0.2, duration: 260, useNativeDriver: true }),
      Animated.timing(pulse, { toValue: 1, duration: 260, useNativeDriver: true }),
    ]);
    const a = Animated.loop(step, { iterations: 4 });
    pulse.setValue(1);
    a.start();
    return () => { a.stop(); pulse.setValue(1); };
  }, [blink, pulse]));
  const list = settings?.guidelinesHi?.length ? settings.guidelinesHi : DEFAULT_GUIDELINES_HI;
  return (
    <>
      <Animated.View style={{ opacity: pulse, transform: [{ scale: pulse.interpolate({ inputRange: [0.2, 1], outputRange: [1.08, 1] }) }] }}>
      <Pressable onPress={() => setOpen(true)} accessibilityRole="button" accessibilityLabel="नियम: MCX गाइडलाइन" hitSlop={6}
        style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 6, height: 36, paddingHorizontal: 12, marginRight: S[2], borderRadius: R.pill, borderWidth: 1, borderColor: t.brand, backgroundColor: pressed ? t.brandSoft : t.bg })}>
        <Icon name="book" size={16} color={t.brand} />
        <T v="sm" c="brand" w="700">नियम</T>
      </Pressable>
      </Animated.View>
      <Sheet visible={open} title="MCX गाइडलाइन" sub="Gold Mini, Mega Lot आदि · कृपया ध्यान से पढ़ें" onClose={() => setOpen(false)}>
        {list.map((r, i) => (
          <Row key={i} style={{ alignItems: 'flex-start' }}>
            <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: t.brandSoft, alignItems: 'center', justifyContent: 'center' }}><T v="xs" c="brand" w="700">{i + 1}</T></View>
            <T style={{ flex: 1, lineHeight: 22 }}>{r}</T>
          </Row>
        ))}
        <Button block kind="primary" title="I Understand & Accept" onPress={() => setOpen(false)} />
      </Sheet>
    </>
  );
}

/** Header corner: the account ID (demo ID for demo accounts) with the time (IST) below it. */
export function AccountClock() {
  const { me } = useAuth();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const h = setInterval(() => setNow(new Date()), 1000); return () => clearInterval(h); }, []);
  if (!me) return null;
  const time = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
  return (
    <View style={{ alignItems: 'flex-end', paddingRight: S[2], maxWidth: 170 }} accessibilityLabel={`${me.isDemo ? 'Demo ID' : 'Account'} ${me.username}, ${time}`}>
      <T v="sm" w="700" numberOfLines={1}>{me.isDemo ? `Demo ID: ${me.username}` : me.username}</T>
      <T v="xs" c="text2" numberOfLines={1} style={{ fontVariant: ['tabular-nums'] }}>{time}</T>
    </View>
  );
}

export function ThemeButton() {
  const t = useTheme();
  const { prefs, set } = usePrefs();
  const cur = THEME_INFO[prefs.theme];
  const next = THEME_ORDER[(THEME_ORDER.indexOf(prefs.theme) + 1) % THEME_ORDER.length];
  return (
    <Pressable onPress={() => { set('theme', next); toast(`Theme: ${THEME_INFO[next].label}`); }} accessibilityRole="button"
      accessibilityLabel={`Theme: ${cur.label}. Double-tap for ${THEME_INFO[next].label}.`} hitSlop={6}
      style={({ pressed }) => ({ width: CTL.tap, height: CTL.tap, borderRadius: R.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: pressed ? t.bg3 : 'transparent' })}>
      <Svg width={22} height={22} viewBox="0 0 24 24" fill="none" stroke={t.text2} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"><Path d={cur.d} /></Svg>
    </Pressable>
  );
}

/* ====================================================================== summary */
interface Summary { grossUnrealizedPnl?: string; creditBalance: string; balance: string; available: string; marginUsed: string; realizedPnl: string; weeklyBookedPnl: string; unrealizedPnl: string; openPositions: number; openOrders: number; deposits: string; withdrawals: string; fees: string }
export const SUMMARY = `query($u:ID){ accountSummary(userId:$u){ creditBalance balance available marginUsed realizedPnl weeklyBookedPnl unrealizedPnl openPositions openOrders deposits withdrawals fees } positions(userId:$u){instrumentId netQty avgPrice unrealizedPnl ltp instrument{multiplier lotClass}} tradingRules{ brokeragePerLot brokeragePerMegaLot } }`;
export function useSummary(userId?: string) {
  const query = useQuery<{ accountSummary: Summary; positions: MarkablePosition[]; tradingRules?: FeeRates }>(SUMMARY, { u: userId }, 5000);
  const quotes = useLiveQuotes((query.data?.positions ?? []).filter(p => p.netQty !== 0).map(p => p.instrumentId));
  const marked = query.data ? query.data.positions.map(p => markPosition(p, quotes[p.instrumentId])) : undefined;
  const gross = marked ? positionPnlTotal(marked) : undefined;
  // Live P/L is shown after the brokerage already cut on the open lots.
  const pnl = marked ? positionPnlTotal(marked.map(p => lessEntryBrokerage(p, query.data?.tradingRules))) : undefined;
  const active = useActive();
  useEffect(() => userId || !active ? undefined : subscribe('subscription{ orderUpdated{ id status } }', {}, () => { void query.refetch(); }), [userId, active, query.refetch]);
  return { ...query, data: query.data && { ...query.data, accountSummary: { ...query.data.accountSummary, unrealizedPnl: pnl ?? query.data.accountSummary.unrealizedPnl, grossUnrealizedPnl: gross ?? query.data.accountSummary.unrealizedPnl } } };
}

/** tiles: the watchlist card (small 'Credit balance' label, bold amount, then Positions / Orders tiles). */
export function SummaryBlock({ userId, actions, title = 'Available to trade', compact, detail, addScript, tiles }: { userId?: string; actions?: boolean; title?: string; compact?: boolean; detail?: boolean; addScript?: boolean; tiles?: boolean }) {
  const t = useTheme();
  const { data, error, loading, refetch } = useSummary(userId);
  const [pay, setPay] = useState<'DEPOSIT' | 'WITHDRAWAL' | null>(null);
  const priv = usePrivate();
  const { me } = useAuth();
  const isTrader = me?.role === 'TRADER';
  const showFees = !isTrader; // "Brokerage paid" totals are staff-only; traders see P/L after brokerage
  const openPayment = (type: 'DEPOSIT' | 'WITHDRAWAL') => {
    if (me?.isDemo) { toast('Adding funds and withdrawing are unavailable in demo accounts. Your balance is for practice trading.'); return; }
    setPay(type);
  };
  const scriptAction = addScript || (isTrader && !userId);
  const s = data?.accountSummary;
  if (loading && !s) return <Skeleton rows={2} />;
  if (error && !s) return <ErrorState error={error} retry={refetch} />;
  if (tiles) {
    const label = { fontSize: 11, letterSpacing: 0.8, textTransform: 'uppercase' as const };
    const box = { borderWidth: StyleSheet.hairlineWidth, borderColor: t.line2, borderRadius: R.lg, padding: S[3], backgroundColor: t.bg };
    const tile = (title: string, a11y: string, value: ReactNode) => (
      <View accessible accessibilityLabel={a11y} style={[box, { flex: 1, paddingVertical: 6, paddingHorizontal: S[3], gap: 1 }]}>
        <T c="text2" w="600" style={{ ...label, fontSize: 10, letterSpacing: 0.5 }} numberOfLines={1}>{title}</T>
        {value}
      </View>
    );
    const big = { fontSize: 16, lineHeight: 21, fontWeight: '700' as const, fontVariant: ['tabular-nums' as const] };
    return (
      <View style={{ gap: S[2], borderWidth: StyleSheet.hairlineWidth, borderColor: t.line2, borderRadius: R.xl, padding: S[3], backgroundColor: t.bg2 }}>
        <View style={[box, { backgroundColor: t.brandSoft, gap: 4, paddingTop: S[3] }]}>
          <T c="text2" w="600" style={label}>Credit balance</T>
          <T style={{ fontSize: 26, lineHeight: 34, fontWeight: '800', fontVariant: ['tabular-nums'] }} adjustsFontSizeToFit minimumFontScale={0.6} numberOfLines={1} accessibilityRole="text">{priv(`₹${inr(s?.creditBalance)}`, 8)}</T>
        </View>
        <Row gap={S[2]}>
          {tile('Positions / Orders', `Positions ${s?.openPositions ?? 0}, open orders ${s?.openOrders ?? 0}`,
            <T style={big} numberOfLines={1}>{s?.openPositions ?? 0}<T style={{ ...big, fontWeight: '400' }} c="text3"> / </T>{s?.openOrders ?? 0}</T>)}
        </Row>
        {actions && (
          <Row gap={S[2]}>
            {([['DEPOSIT', 'Deposit', 'download'], ['WITHDRAWAL', 'Withdraw', 'upload']] as const).map(([type, text, icon]) => {
              const main = type === 'DEPOSIT';
              return (
                <Pressable key={type} onPress={() => openPayment(type)} accessibilityRole="button" accessibilityLabel={main ? 'Deposit funds' : 'Withdraw funds'}
                  style={({ pressed }) => ({ flex: 1, height: 48, borderRadius: R.lg, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, opacity: pressed ? 0.8 : 1,
                    backgroundColor: main ? t.brand : t.bg, borderWidth: main ? 0 : 1, borderColor: t.line2 })}>
                  <Icon name={icon} size={18} color={main ? t.brandInk : t.text} strokeWidth={2} />
                  <T w="700" style={{ letterSpacing: 1, color: main ? t.brandInk : t.text }}>{text.toUpperCase()}</T>
                </Pressable>
              );
            })}
          </Row>
        )}
        {pay && <PaymentSheet type={pay} userId={userId} available={s?.creditBalance} onClose={() => { setPay(null); void refetch(); }} />}
      </View>
    );
  }
  if (compact) {
    const toneC = (v?: string) => (toneOfValue(v) === 'flat' ? 'text2' : (toneOfValue(v) as 'pos'));
    return (
      <View style={{ borderWidth: StyleSheet.hairlineWidth, borderColor: t.line2, borderRadius: 16, padding: S[4], gap: S[3] }}>
        <View style={{ gap: 2 }}>
          <T v="sm" c="text2">{title}</T>
          <T style={{ fontSize: 20, fontWeight: '700' }} accessibilityRole="text">{priv(`₹${inr(s?.available)}`, 8)}</T>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: S[3], rowGap: 2 }}>
            <T v="xs" c="text2">Open P&L <T v="xs" w="600" c={toneC(s?.unrealizedPnl)}>{inr(s?.unrealizedPnl, true)}</T></T>
            <T v="xs" c="text2">Booked <T v="xs" w="600" c={toneC(s?.realizedPnl)}>{inr(s?.realizedPnl, true)}</T></T>
            <T v="xs" c="text2">Margin <T v="xs" w="600">{priv(`₹${inr(s?.marginUsed)}`)}</T></T>
          </View>
          {detail && (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: S[3], rowGap: 2 }}>
              <T v="xs" c="text2">Ledger <T v="xs" w="600">{priv(`₹${inr(s?.balance)}`)}</T></T>
              {showFees && <T v="xs" c="text2">Brokerage paid <T v="xs" w="600">₹{inr(s?.fees)}</T></T>}
              <T v="xs" c="text2">Positions <T v="xs" w="600">{s?.openPositions ?? 0}</T></T>
              <T v="xs" c="text2">Open orders <T v="xs" w="600">{s?.openOrders ?? 0}</T></T>
            </View>
          )}
        </View>
        {actions && (
          <Row gap={S[2]}>
            <View style={{ flex: 1 }}><Button block size="sm" fitLabel={scriptAction} title="Withdraw" onPress={() => openPayment('WITHDRAWAL')} /></View>
            {scriptAction && <View style={{ flex: 1 }}><Button block size="sm" fitLabel title="Add script" onPress={() => router.push('/search?mode=add' as never)} /></View>}
            <View style={{ flex: 1 }}><Button block size="sm" fitLabel={scriptAction} kind="primary" title="Add funds" onPress={() => openPayment('DEPOSIT')} /></View>
          </Row>
        )}
        {pay && <PaymentSheet type={pay} userId={userId} available={s?.available} onClose={() => { setPay(null); void refetch(); }} />}
      </View>
    );
  }
  return (
    <View style={{ gap: S[4] }}>
      <View style={{ gap: 2 }}>
        <T c="text2">{title}</T>
        <T style={{ fontSize: 22, fontWeight: '700', fontVariant: ['tabular-nums'] }} accessibilityRole="text">{priv(`₹${inr(s?.available)}`, 8)}</T>
        <Row gap={6}><T v="sm" c="text2">Open P&L</T><T v="sm" w="600" c={toneOfValue(s?.unrealizedPnl) === 'flat' ? 'text2' : (toneOfValue(s?.unrealizedPnl) as 'pos')}>{inr(s?.unrealizedPnl, true)}</T><T v="sm" c="text3">· Margin {priv(`₹${inr(s?.marginUsed)}`)}</T></Row>
        {actions && <Row gap={6}><T v="xs" c="text2">Deposits</T><T v="xs" c="pos" w="600">{priv(`₹${inr(s?.deposits)}`)}</T><T v="xs" c="text2">· Withdrawals</T><T v="xs" c="neg" w="600">{priv(`₹${inr(s?.withdrawals)}`)}</T></Row>}
      </View>
      {actions && (
        <Row>
          <Button block fitLabel={scriptAction} title="Withdraw" onPress={() => openPayment('WITHDRAWAL')} />
          {scriptAction && <Button block fitLabel title="Add script" onPress={() => router.push('/search?mode=add' as never)} />}
          <Button block fitLabel={scriptAction} kind="primary" icon={scriptAction ? undefined : 'plus'} title="Add funds" onPress={() => openPayment('DEPOSIT')} />
        </Row>
      )}
      <Metrics items={[
        { k: 'Ledger balance', v: priv(`₹${inr(s?.balance)}`) },
        { k: 'Booked P&L', v: inr(s?.realizedPnl, true), tone: toneOfValue(s?.realizedPnl) },
        { k: 'Positions · orders', v: `${s?.openPositions ?? 0} · ${s?.openOrders ?? 0}` },
        ...(showFees ? [{ k: 'Brokerage paid', v: `₹${inr(s?.fees)}` }] : []),
      ]} />
      {pay && <PaymentSheet type={pay} userId={userId} available={s?.available} onClose={() => { setPay(null); void refetch(); }} />}
    </View>
  );
}

export function PaymentSheet({ type, userId, available, onClose }: { type: 'DEPOSIT' | 'WITHDRAWAL'; userId?: string; available?: string; onClose: () => void }) {
  const [amount, setAmount] = useState('');
  const [step, setStep] = useState(0);
  const [payment, setPayment] = useState(newPaymentDraft);
  const [proofBusy, setProofBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A new key whenever the amount changes: a retry of the same request is safe, a different amount is a new request.
  const key = useMemo(newKey, [amount, payment.utr, payment.payeeAccountId]);
  const { settings, me } = useAuth();
  const sole = useSoleAdmin() && isPlatformAdmin(me?.role);
  const needsPayment = type === 'DEPOSIT';
  const review = step === (needsPayment ? 3 : 1);
  const min = type === 'DEPOSIT' ? Number(settings?.minDeposit ?? 50000) : 0;
  const minLabel = `₹${inr(String(min)).replace('.00', '')}`;
  const fmt = /^\d{1,12}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0;
  const under = type === 'DEPOSIT' && fmt && Number(amount) < min;
  const over = type === 'WITHDRAWAL' && !!available && fmt && Number(amount) > Number(available);
  const fieldErr = touched && (!fmt ? 'Enter an amount with up to 2 decimals' : under ? `Minimum to add is ${minLabel}` : over ? `You can withdraw up to ₹${inr(available)}` : null);
  return (
    <Sheet visible title={type === 'DEPOSIT' ? 'Add funds' : 'Withdraw funds'} sub={sole ? (type === 'DEPOSIT' ? `Added straight away. Minimum ${minLabel}.` : 'Withdrawn straight away.') : type === 'DEPOSIT' ? `A Super Admin reviews every request. Minimum ${minLabel}.` : 'A Super Admin reviews every request.'} onClose={onClose}>
      {needsPayment && !review && <T v="xs" c="text2">Step {step + 1} of 4 · {['Amount', 'Super Admin receiving account', 'Payment reference'][step]}</T>}
      {step === 0 && <>
      <Field label="Amount" prefix="₹" keyboardType="decimal-pad" value={amount} onBlur={() => setTouched(true)} onChangeText={(v) => setAmount(v.replace(/[^\d.]/g, ''))} placeholder="0.00" error={fieldErr || null} hint={type === 'WITHDRAWAL' && available ? `Withdrawable now: ₹${inr(available)}` : type === 'DEPOSIT' ? `Minimum ${minLabel}` : undefined} />
      {type === 'DEPOSIT' && <Chips value={amount} onChange={setAmount} items={[min, min * 2, min * 4, min * 10].map(String).map((v) => ({ k: v, label: `+₹${inr(v).replace('.00', '')}` }))} />}
      </>}
      {needsPayment && step === 1 && <ReceivingAccountPicker value={payment.payeeAccountId} onChange={(payeeAccountId) => setPayment((p) => ({ ...p, payeeAccountId }))} />}
      {needsPayment && step === 2 && <PaymentReferenceFields value={payment} onChange={setPayment} onBusyChange={setProofBusy} />}
      {review && <Lines lines={[[type === 'DEPOSIT' ? 'Amount to add' : 'Amount to withdraw', `\u20b9${inr(amount)}`], ...(needsPayment ? [['Payer', payment.payerName], ['UTR / reference', payment.utr], ['Payment date', payment.paidOn]] as [string, string][] : []), ['Approval', sole ? 'Posts immediately' : 'Administrator review']]} />}
      {step > 0 && <Button kind="ghost" title="Back" disabled={busy} onPress={() => setStep(step - 1)} />}
      {err && <Notice tone="err">{err}</Notice>}
      <Button kind="primary" size="lg" title={review ? 'Send request' : needsPayment && step < 2 ? 'Next' : 'Review request'} busy={busy || proofBusy} onPress={async () => {
        setTouched(true);
        if (!fmt || over || under) return;
        setErr(null);
        if (needsPayment && step === 1 && !payment.payeeAccountId) {setErr('Choose a receiving account.');return;}
        if (needsPayment && step >= 2) {const error = paymentError(payment);if (error) {setErr(error);return;}}
        if (!review) {if (!payment.payerName && me?.role === 'TRADER') setPayment({ ...payment, payerName: me.displayName });setStep(step + 1);return;}
        setBusy(true); setErr(null);
        try {
          const d = await gql<{ requestPayment: { id: string } }>(`mutation($i:PaymentRequestInput!){ requestPayment(input:$i){ id } }`, { i: { type, amount, idempotencyKey: key, userId, payment: needsPayment ? paymentInput(payment) : undefined } });
          // Only one Super Admin: post immediately without a separate approval step.
          if (sole) {
            try { await gql(`mutation($id:ID!){ approvePayment(id:$id){ id } }`, { id: d.requestPayment.id }); toast(type === 'DEPOSIT' ? 'Funds added' : 'Withdrawal done'); }
            catch { toast('Request saved. Approve it under Approvals.'); }
          } else toast('Request sent for review');
          onClose();
        }
        catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
      }} />
    </Sheet>
  );
}

/* ====================================================================== movers */
export function Movers() {
  const t = useTheme();
  const { data, error, refetch } = useQuery<{ searchInstruments: Inst[] }>(`{ searchInstruments(query:"", limit:50){ id symbol name exchange segment } }`);
  const list = data?.searchInstruments ?? [];
  const q = useLiveQuotes(list.map((i) => i.id));
  const [tab, setTab] = useState<'up' | 'down'>('up');
  const sorted = list.filter((i) => q[i.id]).filter((i) => (tab === 'up' ? Number(q[i.id].changePct) >= 0 : Number(q[i.id].changePct) < 0))
    .sort((a, b) => (Number(q[b.id].changePct) - Number(q[a.id].changePct)) * (tab === 'up' ? 1 : -1)).slice(0, 8);
  return (
    <Section title="Top movers" action={<Chips value={tab} onChange={setTab} items={[{ k: 'up', label: 'Gainers' }, { k: 'down', label: 'Losers' }]} />}>
      {error && !data ? <ErrorState error={error} retry={refetch} /> : !data ? <Skeleton rows={1} /> : !sorted.length ? <Empty icon="trend" title={tab === 'up' ? 'No gainers right now' : 'No losers right now'} /> : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: S[3], paddingRight: S[4] }} style={{ marginRight: -S[4] }}>
          {sorted.map((i) => (
            <Pressable key={i.id} onPress={() => router.push(`/instrument/${i.id}`)} accessibilityRole="button" accessibilityLabel={`${shortSymbol(i.symbol)} ${q[i.id].ltp}`}
              style={({ pressed }) => ({ width: 148, padding: S[3], gap: S[2], borderWidth: 1, borderColor: t.line, borderRadius: R.lg, backgroundColor: pressed ? t.bg2 : t.bg })}>
              <Mark text={shortSymbol(i.symbol)} />
              <T w="800" numberOfLines={1}>{shortSymbol(i.symbol)}</T>
              <View><T v="num">₹{inr(q[i.id].ltp)}</T><Change value={q[i.id].change} pct={q[i.id].changePct} pctOnly /></View>
            </Pressable>
          ))}
        </ScrollView>
      )}
    </Section>
  );
}

/* ====================================================================== watchlist */
interface WEntry { id: string; instrument: Inst; quote?: Quote }

/** One watchlist row. Memoised: re-renders only when its own quote changes. */
type DragApi = { start: (e: WEntry, row: View | null) => void; move: (dy: number) => void; end: (cancelled?: boolean) => void };
const WatchRow = memo(function WatchRow({ e, qq, detailed, onRemove, onOpen, drag, shift = 0, hidden }: { e: WEntry; qq?: Quote; detailed: boolean; onRemove: (e: WEntry) => void; onOpen: (id: string, side?: 'BUY' | 'SELL') => void; /** Drag and drop: hold the grip and move up or down. */ drag?: DragApi; shift?: number; hidden?: boolean }) {
  const t = useTheme();
  const rowRef = useRef<View>(null);
  const grip = useMemo(() => !drag ? null : PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => { tap('select'); drag.start(e, rowRef.current); },
    onPanResponderMove: (_ev, g) => drag.move(g.dy),
    onPanResponderRelease: () => drag.end(),
    onPanResponderTerminate: () => drag.end(true),
  }), [drag, e]);
  const name = fullName(e.instrument).toUpperCase();
  const up = toneOfValue(qq?.change) !== 'neg';
  const market = e.instrument.category === 'CRYPTO' ? 'CRYPTO' : e.instrument.category === 'FOREX' ? 'FOREX' : e.instrument.exchange;
  // Two lines: NAME, expiry, exchange badge; then price · change · time. Bid/ask on the right, low/high under them.
  const row = detailed ? (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: S[2], paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.line }}>
      <Pressable onPress={() => onOpen(e.instrument.id)} onLongPress={() => onRemove(e)} accessibilityRole="button" accessibilityLabel={`${name}${e.instrument.expiry ? `, expiry ${expiryLabel(e.instrument.expiry)}` : ''}, ${market}, ${qq?.ltp ?? ''}`} accessibilityHint="Opens quick trade. Swipe left to remove." style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <ScriptName i={e.instrument} />
        <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
          <T v="num" c={up ? 'pos' : 'neg'} numberOfLines={1} style={{ fontSize: 15, flexShrink: 0 }}>{scriptPrice(qq?.ltp)}</T>
          <T v="xs" n c={up ? 'pos' : 'neg'} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={{ fontSize: 10, flexShrink: 1 }}>{qq?.change ? `${Number(qq.change) < 0 ? '\u25bc' : '\u25b2'} ${inr(qq.change, true)} (${inr(qq.changePct, true)}%)` : '\u2014'}</T>
          {!!qq?.ts && <T v="xs" c="text3" numberOfLines={1} style={{ fontSize: 9, flexShrink: 0 }}>{expiryTime(undefined, qq.ts)}</T>}
        </View>
      </Pressable>
      <BidAsk compact slim id={e.instrument.id} qq={qq} onPick={(sd) => onOpen(e.instrument.id, sd)} />
    </View>
  ) : (
    <ListRow onPress={() => onOpen(e.instrument.id)} label={`${name}, ₹${qq?.ltp ?? ''}`} title={<ScriptName i={e.instrument} />}
      right={<View style={{ alignItems: 'flex-end', gap: 2 }}><T v="num">₹{scriptPrice(qq?.ltp)}</T><Change value={qq?.change} pct={qq?.changePct} /></View>} />
  );
  const body = detailed ? row : <Flash value={qq?.ltp}>{row}</Flash>;
  return (
    <View ref={rowRef} collapsable={false} style={{ opacity: hidden ? 0 : 1, transform: [{ translateY: shift }] }}>
      <SwipeRow action={() => onRemove(e)} actionLabel="Remove">
        {/* Only the bid and ask boxes flash when prices move; the row itself stays still. */}
        {grip ? (
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <View {...grip.panHandlers} accessibilityRole="adjustable" accessibilityLabel={`Move ${fullName(e.instrument)} up or down`} hitSlop={{ top: 8, bottom: 8, left: 8, right: 4 }} style={{ width: 22, alignSelf: 'stretch', alignItems: 'flex-start', justifyContent: 'center' }}>
              <Icon name="grip" size={18} color={t.text3} strokeWidth={3} />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>{body}</View>
          </View>
        ) : body}
      </SwipeRow>
    </View>
  );
});

/** Watchlists. `limit` = compact preview (Home); otherwise the full, virtualised list for the Watchlist tab. */
/** Two watchlists: Watchlist 1 on the left, Add script in the middle, Watchlist 2 on the right. */
export function WatchlistBlock({ limit, header }: { limit?: number; header?: ReactNode }) {
  const { prefs, set } = usePrefs();
  const list = prefs.watchlistIndex === 1 ? 1 : 0;
  const t = useTheme();
  const { width } = useWindowDimensions();
  const columnWidth = Math.min(130, Math.max(68, (width - 100) * .25) * Math.max(1, NUM_SCALE[prefs.numberSize]));
  const detailed = !limit && prefs.watchlistView === 'detailed';
  const { data, error, loading, refetch } = useQuery<{ watchlist: WEntry[] }>(`query($l:Int!){ watchlist(listIndex:$l){ id instrument{ id symbol name exchange segment expiry category } quote{ ${QF} } } }`, { l: list });
  const counts = useQuery<{ watchlistCounts: { listIndex: number; count: number }[] }>(`{ watchlistCounts { listIndex count } }`);
  const countOf = (i: number) => counts.data?.watchlistCounts.find((c) => c.listIndex === i)?.count ?? 0;
  // Coming back from "Add script": reload so the scripts just added show up.
  const seen = useRef(false);
  const refetchCounts = counts.refetch;
  useFocusEffect(useCallback(() => { if (seen.current) { void refetch(); void refetchCounts(); } seen.current = true; }, [refetch, refetchCounts]));
  // Drag and drop (full Watchlist tab only): local order while dragging and until the server copy comes back.
  const [orderIds, setOrderIds] = useState<string[] | null>(null);
  useEffect(() => { setOrderIds(null); }, [data]);
  const entries = useMemo(() => {
    const all = (data?.watchlist ?? []).slice(0, limit ?? 100);
    if (!orderIds) return all;
    const by = new Map(all.map((x) => [x.instrument.id, x]));
    return orderIds.map((id) => by.get(id)).filter((x): x is WEntry => !!x);
  }, [data, limit, orderIds]);
  const count = (data?.watchlist ?? []).length;
  const q = useLiveQuotes(entries.map((e) => e.instrument.id));
  const [removing, setRemoving] = useState<WEntry | null>(null);
  const [quick, setQuick] = useState<{ id: string; side?: 'BUY' | 'SELL' } | null>(null);
  const onOpen = useCallback((id: string, side?: 'BUY' | 'SELL') => setQuick({ id, side }), []);
  const onRemove = useCallback((e: WEntry) => setRemoving(e), []);
  const remove = async (e: WEntry) => {
    setRemoving(null);
    try { await gql(`mutation($l:Int!,$i:ID!){ removeFromWatchlist(listIndex:$l, instrumentId:$i) }`, { l: list, i: e.instrument.id }); toast(`${shortSymbol(e.instrument.symbol)} removed`); } catch (err) { toast((err as Error).message, true); }
    void refetch(); void counts.refetch();
  };
  const addScript = () => router.push(`/search?mode=add&list=${list}` as never);
  // --- drag and drop: hold the grip on the left of a row and move it up or down.
  const box = useRef<View>(null);
  const dy = useRef(new Animated.Value(0)).current;
  const [dragging, setDragging] = useState<{ id: string; from: number; h: number; top: number; left: number; width: number } | null>(null);
  const [target, setTarget] = useState(0);
  const st = useRef({ dragging, target, entries, list });
  st.current = { dragging, target, entries, list };
  const dragApi = useMemo<DragApi>(() => ({
    start: (e, row) => {
      const from = st.current.entries.findIndex((x) => x.id === e.id);
      if (from < 0 || !row || !box.current) return;
      row.measureInWindow((x, y, w, h) => box.current?.measureInWindow((bx, by) => {
        dy.setValue(0); setTarget(from);
        setDragging({ id: e.id, from, h, top: y - by, left: x - bx, width: w });
      }));
    },
    move: (d) => {
      const g = st.current.dragging;
      if (!g) return;
      dy.setValue(d);
      const to = Math.max(0, Math.min(st.current.entries.length - 1, g.from + Math.round(d / g.h)));
      if (to !== st.current.target) { setTarget(to); tap('select'); }
    },
    end: (cancelled) => {
      const g = st.current.dragging, to = st.current.target, all = st.current.entries;
      setDragging(null); dy.setValue(0);
      if (!g || cancelled || to === g.from) return;
      const ids = all.map((x) => x.instrument.id);
      const [moved] = ids.splice(g.from, 1);
      ids.splice(to, 0, moved);
      setOrderIds(ids);
      gql(`mutation($l:Int!,$ids:[ID!]!){ reorderWatchlist(listIndex:$l, instrumentIds:$ids) }`, { l: st.current.list, ids })
        .catch((err) => { toast((err as Error).message, true); setOrderIds(null); void refetch(); });
    },
  }), [dy, refetch]);
  const shiftOf = (i: number) => {
    if (!dragging) return 0;
    const { from, h } = dragging;
    if (from < target && i > from && i <= target) return -h;
    if (target < from && i >= target && i < from) return h;
    return 0;
  };
  const ghost = dragging ? entries.find((x) => x.id === dragging.id) : undefined;
  const listTab = (i: 0 | 1) => {
    const on = list === i;
    return (
      <Pressable onPress={() => { if (!on) { tap('select'); set('watchlistIndex', i); } }} accessibilityRole="tab" accessibilityState={{ selected: on }} accessibilityLabel={`Watchlist ${i + 1}, ${countOf(i)} scripts`}
        style={{ paddingVertical: 8, paddingHorizontal: 2, borderBottomWidth: 2, borderBottomColor: on ? t.brand : 'transparent' }}>
        <T w={on ? '700' : '500'} c={on ? 'brand' : 'text2'} numberOfLines={1}>Watchlist {i + 1} <T v="xs" c={on ? 'brand' : 'text3'}>({countOf(i)})</T></T>
      </Pressable>
    );
  };
  const top = (
    <>
      {header}
      {!limit && <SummaryBlock tiles actions title="Credit balance" />}
      {!limit && (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: S[2], marginTop: S[2], borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.line }}>
          {listTab(0)}
          <Button size="sm" kind="primary" icon="plus" title="Add script" disabled={count >= 50} onPress={addScript} />
          {listTab(1)}
        </View>
      )}
      {!!limit && (
        <Spread style={{ alignItems: 'center', marginBottom: S[1] }}>
          <View />
          <Button size="sm" kind="primary" icon="plus" title="Add script" disabled={count >= 50} onPress={addScript} />
        </Spread>
      )}
      {entries.length > 0 && detailed && <View style={{ flexDirection: 'row', alignItems: 'center', gap: S[2], paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.line }}><T v="xs" w="600" style={{ flex: 1, fontSize: 9 }}>INSTRUMENT · LTP · CHG%</T><T v="xs" c="neg" w="600" style={{ width: columnWidth, textAlign: 'center' }}>BID</T><T v="xs" c="pos" w="600" style={{ width: columnWidth, textAlign: 'center' }}>ASK</T></View>}
    </>
  );
  const state = loading && !data ? <Skeleton /> : error && !data ? <ErrorState error={error} retry={refetch} />
    : null;
  const hint = entries.length ? <T v="xs" style={{ textAlign: 'center', marginTop: S[3] }}>{`${detailed ? 'Tap a row or a price to trade.' : 'Tap a row to trade.'}${limit ? '' : ' Hold ⠿ and drag to move a row.'} Swipe left to remove.`}</T> : null;
  const sheet = (
    <Sheet visible={!!removing} title={removing ? `Remove ${shortSymbol(removing.instrument.symbol)}?` : ''} sub={removing?.instrument.name} onClose={() => setRemoving(null)}>
      <Row>
        <Button block title="Keep" onPress={() => setRemoving(null)} />
        <Button block kind="sell" icon="x" title="Remove" onPress={() => removing && void remove(removing)} />
      </Row>
    </Sheet>
  );
  return (
    <View ref={box} collapsable={false} style={[{ flex: 1 }, dragging ? ({ userSelect: 'none' } as object) : null]}>
      <VList data={entries} keyOf={(e) => e.id} header={top} empty={state} footer={hint} scrollEnabled={!dragging}
        render={(e, i) => <WatchRow e={e} qq={q[e.instrument.id] ?? e.quote} detailed={detailed} onRemove={onRemove} onOpen={onOpen}
          drag={limit ? undefined : dragApi} shift={shiftOf(i)} hidden={dragging?.id === e.id} />} />
      {/* The row being dragged, lifted above the list. */}
      {dragging && ghost && (
        <Animated.View pointerEvents="none" style={{ position: 'absolute', top: dragging.top, left: dragging.left, width: dragging.width, transform: [{ translateY: dy }], backgroundColor: t.bg, borderRadius: R.md, elevation: 8, shadowColor: '#000', shadowOpacity: 0.18, shadowRadius: 10, shadowOffset: { width: 0, height: 4 }, zIndex: 20 }}>
          <WatchRow e={ghost} qq={q[ghost.instrument.id] ?? ghost.quote} detailed={detailed} onRemove={onRemove} onOpen={onOpen} drag={dragApi} />
        </Animated.View>
      )}
      {sheet}
      {quick && <QuickTradeSheet instrumentId={quick.id} initialSide={quick.side} onClose={() => setQuick(null)} />}
    </View>
  );
}


/* ====================================================================== orders / positions / ledger */
const OTYPE: Record<string, string> = { MARKET: 'Market', LIMIT: 'Limit', STOP_LOSS: 'Stop-loss market (SL-M)', TAKE_PROFIT: 'Take-profit' };
interface Order { id: string; instrumentId?: string; side: string; type: string; quantity: number; limitPrice?: string; triggerPrice?: string; triggeredAt?: string; fillPrice?: string; status: string; venue: string; rejectReason?: string; createdAt: string; instrument?: { symbol: string; name?: string; expiry?: string; exchange?: string } }

const OrderRow = memo(function OrderRow({ o, onCancel }: { o: Order; onCancel?: (o: Order) => void }) {
  return (
    <ListRow onPress={onCancel && o.status === 'OPEN' ? () => onCancel(o) : undefined} label={onCancel && o.status === 'OPEN' ? 'Modify or cancel this order' : undefined}
      title={<ScriptName i={o.instrument} />}
      sub={<View style={{ gap: 2 }}><Row gap={6}><T v="xs" c={o.side === 'BUY' ? 'pos' : 'neg'} w="600">{o.side === 'BUY' ? 'Buy' : 'Sell'}</T><T v="xs">{o.quantity} qty · {OTYPE[o.type] ?? o.type}{o.triggerPrice ? ` @ ₹${inr(o.triggerPrice)}` : ''} · {when(o.createdAt)}</T></Row>{o.rejectReason ? <T v="xs" c="neg">{o.rejectReason}</T> : null}</View>}
      right={<View style={{ alignItems: 'flex-end', gap: 4 }}><T v="num">₹{inr(o.fillPrice ?? o.limitPrice ?? o.triggerPrice)}</T><StatusBadge v={o.status} />{onCancel && o.status === 'OPEN' ? <T v="xs" c="brand" w="600">Tap to modify</T> : null}</View>} />
  );
});

/** Orders. With `virtual`, the list scrolls the whole screen (Screen scroll={false}) and `header` sits above it. */
export function OrdersList({ userId, statuses, canCancel, emptyTitle = 'No orders', emptyText, virtual, header }: { userId?: string; statuses: string[]; canCancel?: boolean; emptyTitle?: string; emptyText?: string; virtual?: boolean; header?: ReactNode }) {
  const { data, error, loading, refetch } = useQuery<{ orders: Order[] }>(`query($u:ID,$s:[OrderStatus!]){ orders(userId:$u, status:$s, limit:100){ id instrumentId side type quantity limitPrice triggerPrice triggeredAt fillPrice status venue rejectReason createdAt instrument{ symbol name expiry exchange } } }`, { u: userId, s: statuses }, 4000);
  const [cancel, setCancel] = useState<Order | null>(null);
  const onCancel = useCallback((o: Order) => setCancel(o), []);
  const list = data?.orders ?? [];
  const state = loading && !data ? <Skeleton /> : error && !data ? <ErrorState error={error} retry={refetch} /> : <Empty icon="list" title={emptyTitle}>{emptyText}</Empty>;
  // Tapping a waiting order opens Modify: change its price / lots, or cancel it.
  const sheet = cancel ? <ModifyOrderSheet o={cancel} onClose={() => setCancel(null)} onDone={() => { setCancel(null); void refetch(); }} /> : null;
  const render = (o: Order) => <OrderRow o={o} onCancel={canCancel ? onCancel : undefined} />;
  if (virtual) return <><VList data={list} keyOf={(o) => o.id} header={header} empty={state} render={render} />{sheet}</>;
  return <View>{header}{!list.length ? state : list.map((o) => <OrderRow key={o.id} o={o} onCancel={canCancel ? onCancel : undefined} />)}{sheet}</View>;
}

const ORDER_TABS = {
  open: { label: 'Open', s: ['OPEN'], title: 'No open orders', text: 'Limit, stop-loss and take-profit orders waiting for their price appear here.' },
  done: { label: 'Executed', s: ['FILLED'], title: 'No executed orders', text: 'Filled orders appear here.' },
  rej: { label: 'Rejected', s: ['REJECTED', 'CANCELLED'], title: 'Nothing rejected or cancelled', text: 'If an order fails a check, you’ll see the reason here.' },
} as const;
type OrderTab = keyof typeof ORDER_TABS;
/** Orders split into Open / Executed / Rejected, like the web. */
export function OrdersTabs({ virtual, header, initial = 'open' }: { virtual?: boolean; header?: ReactNode; initial?: OrderTab }) {
  const [tab, setTab] = useState<OrderTab>(initial);
  const tb = ORDER_TABS[tab];
  const tabs = <Tabs value={tab} onChange={setTab} items={(Object.keys(ORDER_TABS) as OrderTab[]).map((k) => ({ k, label: ORDER_TABS[k].label }))} />;
  return <OrdersList key={tab} virtual={virtual} header={<>{header}{tabs}</>} statuses={[...tb.s]} canCancel={tab === 'open'} emptyTitle={tb.title} emptyText={tb.text} />;
}

interface Pos { id: string; instrumentId: string; netQty: number; avgPrice: string; realizedPnl: string; weeklyBookedPnl: string; unrealizedPnl?: string; ltp?: string; carriedForward?: boolean; instrument?: { symbol: string; name?: string; expiry?: string; exchange?: string; multiplier?: number } }
/** Positions page top: Balance, Live P/L and Booked in three tiles. */
export function PositionsSummary() {
  const t = useTheme();
  const priv = usePrivate();
  const { data } = useSummary();
  const s = data?.accountSummary;
  const tone = (v?: string) => (toneOfValue(v) === 'flat' ? 'text' : (toneOfValue(v) as 'pos'));
  const tile = (k: string, v: string, c: 'text' | 'pos' | 'neg') => (
    <View style={{ flex: 1, minWidth: 0, borderWidth: StyleSheet.hairlineWidth, borderColor: t.line2, borderRadius: R.lg, paddingVertical: 8, paddingHorizontal: 10, gap: 2, backgroundColor: t.bg }}>
      <T c="text2" w="600" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7} style={{ fontSize: 10, letterSpacing: 0.6, textTransform: 'uppercase' }}>{k}</T>
      <T c={c} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} style={{ fontSize: 17, lineHeight: 22, fontWeight: '800', fontVariant: ['tabular-nums'] }}>{v}</T>
    </View>
  );
  // Live balance = ledger balance (brokerage already deducted at each fill) + live market P/L of open positions.
  const live = s ? (Number(s.balance) + Number(s.grossUnrealizedPnl ?? s.unrealizedPnl)).toFixed(2) : undefined;
  return (
    <Row gap={S[2]}>
      {tile('Live balance', live ? priv(inr(live).split('.')[0]) : '—', 'text')}
      {tile('Live P/L', s ? inr(s.unrealizedPnl, true) : '—', tone(s?.unrealizedPnl))}
      {tile('Booked this week', s ? inr(s.weeklyBookedPnl, true) : '—', tone(s?.weeklyBookedPnl))}
    </Row>
  );
}

export function PositionsList({ userId, canTrade }: { userId?: string; canTrade?: boolean }) {
  const active = useActive();
  const [exitBusy, setExitBusy] = useState<string | null>(null);
  const exitPending = useRef(false);
  const exitKeys = useRef(new Map<string, string>());
  const { data, error, loading, refetch } = useQuery<{ positions: Pos[] }>(`query($u:ID){ positions(userId:$u){ id instrumentId netQty avgPrice realizedPnl weeklyBookedPnl unrealizedPnl ltp carriedForward instrument{ symbol name expiry exchange multiplier lotClass } } }`, { u: userId }, 3000);
  const feeRates = useQuery<{ tradingRules: FeeRates }>(`{ tradingRules { brokeragePerLot brokeragePerMegaLot } }`, undefined, 60_000);
  const quotes = useLiveQuotes((data?.positions ?? []).filter(p => p.netQty !== 0).map(p => p.instrumentId));
  const t = useTheme();
  const [cf, setCf] = useState<Pos | null>(null);
  const [cfBusy, setCfBusy] = useState<string | null>(null);
  const [sqOff, setSqOff] = useState(false);
  const [sqBusy, setSqBusy] = useState(false);
  const [trade, setTrade] = useState<Pos | null>(null);
  const rules = useQuery<{ tradingRules: { sessions: { exchange: string; isOpen: boolean; message?: string | null }[] } }>(`{ tradingRules { sessions { exchange isOpen message } } }`, undefined, 30_000, !canTrade);
  useEffect(() => userId || !active ? undefined : subscribe('subscription{ orderUpdated{ id status } }', {}, () => { void refetch(); }), [userId, active, refetch]);
  if (loading && !data) return <Skeleton />;
  if (error && !data) return <ErrorState error={error} retry={refetch} />;
  // Only open positions: once exited, a position leaves this list (its trades stay in Orders).
  if (!data!.positions.some((p) => p.netQty !== 0)) return <Empty icon="briefcase" title="No open positions" action={canTrade ? <Button size="sm" kind="primary" title="Find instruments" onPress={() => router.push('/search')} /> : undefined}>A position opens after execution. Waiting orders and exited trades are in Orders.</Empty>;
  const exit = async (p: Pos) => {
    if (exitPending.current) return;
    exitPending.current = true; setExitBusy(p.id);
    const key = exitKeys.current.get(p.id) ?? newKey(); exitKeys.current.set(p.id, key);
    try {
      const d = await gql<{ exitPosition: { status: string; rejectReason?: string } }>(`mutation($p:ID!,$k:String!){exitPosition(positionId:$p,idempotencyKey:$k){status rejectReason}}`, { p: p.id, k: key });
      exitKeys.current.delete(p.id);
      if (d.exitPosition.status !== 'FILLED') { toast(d.exitPosition.rejectReason ?? 'Position was not exited.', true); return; }
      tradeFeedback('fill'); toast('Position exited.');
    } catch (e) { toast((e as Error).message, true); }
    finally { exitPending.current = false; setExitBusy(null); void refetch(); }
  };
  const setCarry = async (p: Pos, enabled: boolean) => {
    setCfBusy(p.id);
    try {
      await gql(`mutation($p:ID!,$e:Boolean!){ setCarryForward(positionId:$p, enabled:$e) }`, { p: p.id, e: enabled });
      tap(); toast(enabled ? 'Carry forward ON: not auto cut tonight.' : 'Carry forward OFF: auto cut at 11:30 PM.');
      setCf(null); void refetch();
    } catch (e) { toast((e as Error).message, true); }
    finally { setCfBusy(null); }
  };
  const openPos = data!.positions.filter((p) => p.netQty !== 0).map(p => lessEntryBrokerage(markPosition(p, quotes[p.instrumentId]), feeRates.data?.tradingRules));
  // Market closed for any open position: square off is not allowed (same as a normal order).
  const closedMsg = rules.data?.tradingRules.sessions.find((x) => !x.isOpen && openPos.some((p) => p.instrument?.exchange === x.exchange))?.message ?? null;
  const squareOffAll = async () => {
    setSqBusy(true);
    try {
      const d = await gql<{ squareOffAll: { closed: string[]; failed: string[] } }>(`mutation{ squareOffAll{ closed failed } }`);
      tap('heavy');
      const { closed, failed } = d.squareOffAll;
      if (failed.length) toast(`${closed.length} exited. Not exited: ${failed.join('; ')}`, true);
      else toast(`All ${closed.length} positions exited.`);
      setSqOff(false);
    } catch (e) { toast((e as Error).message, true); }
    finally { setSqBusy(false); void refetch(); }
  };
  const label = { fontSize: 9, letterSpacing: 0.5, textTransform: 'uppercase' as const };
  return (
    <View style={{ gap: S[2] }}>
      {canTrade && openPos.length > 0 && (
        <Spread style={{ alignItems: 'center' }}>
          <T c={closedMsg ? 'neg' : 'text2'} w="600">{closedMsg ? 'Market closed' : `${openPos.length} open position${openPos.length > 1 ? 's' : ''}`}</T>
          <Pressable onPress={() => (closedMsg ? toast(closedMsg, true) : setSqOff(true))} accessibilityRole="button" accessibilityLabel={closedMsg ? `Square off all: ${closedMsg}` : `Square off all ${openPos.length} positions`} accessibilityState={{ disabled: !!closedMsg }}
            style={({ pressed }) => ({ height: 36, paddingHorizontal: 14, borderRadius: R.pill, backgroundColor: pressed ? t.negSoft : t.bg, borderWidth: 1, borderColor: t.neg, flexDirection: 'row', alignItems: 'center', gap: 6, opacity: closedMsg ? 0.45 : 1 })}>
            <Icon name="x" size={14} color={t.neg} strokeWidth={2.4} />
            <T v="sm" w="700" c="neg">Square off all</T>
          </Pressable>
        </Spread>
      )}
      {openPos.map((p) => {
        const name = p.instrument ? fullName(p.instrument).toUpperCase() : '—';
        const open = p.netQty !== 0;
        const pnl = open ? p.unrealizedPnl : p.realizedPnl;
        const cost = Number(p.avgPrice) * Math.abs(p.netQty) * (p.instrument?.multiplier ?? 1);
        const pct = open && cost > 0 ? ((Number(p.unrealizedPnl ?? 0) / cost) * 100).toFixed(2) : null;
        const pc = toneOfValue(pnl) === 'flat' ? 'text2' : (toneOfValue(pnl) as 'pos');
        const on = !!p.carriedForward;
        return (
          <View key={p.id} style={{ borderWidth: 1, borderColor: open && on ? t.brand : t.line2, borderRadius: R.lg, padding: S[3], gap: 6, backgroundColor: t.bg }}>
            <Pressable disabled={!canTrade} onPress={() => setTrade(p)} accessibilityRole="button" accessibilityLabel={`${name}: buy or sell`} style={{ gap: 6 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <View style={{ flex: 1, minWidth: 0 }}><ScriptName i={p.instrument} extra={<>
                  {open
                    ? <View style={{ backgroundColor: p.netQty > 0 ? t.posSoft : t.negSoft, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 1 }}><T v="xs" w="700" c={p.netQty > 0 ? 'pos' : 'neg'} style={{ fontSize: 9 }}>{p.netQty > 0 ? 'BUY' : 'SELL'}</T></View>
                    : <View style={{ backgroundColor: t.bg3, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 1 }}><T v="xs" w="700" c="text2" style={{ fontSize: 9 }}>CLOSED</T></View>}
                  {open && on && <View style={{ backgroundColor: t.brandSoft, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 1 }}><T v="xs" w="700" c="brand" style={{ fontSize: 9 }}>CARRY FWD</T></View>}
                </>} /></View>
                {open && <T w="700" style={{ fontSize: 14 }}>Qty: {Math.abs(p.netQty)}</T>}
              </View>
              <View style={{ flexDirection: 'row', gap: S[2] }}>
                {([['Avg', open ? scriptPrice(p.avgPrice) : '—', 'text'], ['Current', scriptPrice(p.ltp), 'text'], [open ? 'P/L' : 'Booked', inr(pnl, true), pc], ['%', pct ? `${Number(pct) > 0 ? '+' : ''}${pct}%` : '—', pc]] as const).map(([k, v, c], i) => (
                  <View key={k} style={{ flex: i < 2 ? 1.1 : 1, minWidth: 0, alignItems: i < 2 ? 'flex-start' : 'flex-end' }}>
                    <T c="text2" w="600" style={label}>{k}</T>
                    <T c={c as 'text'} w="700" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7} style={{ fontSize: 14, fontVariant: ['tabular-nums'] }}>{v}</T>
                  </View>
                ))}
              </View>
            </Pressable>
            {open && canTrade && (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: S[2], borderRadius: R.md, paddingHorizontal: 10, paddingVertical: 6, backgroundColor: on ? t.brandSoft : t.bg2 }}>
                <Icon name="calendar" size={16} color={on ? t.brand : t.text2} />
                <T w="700" style={{ fontSize: 13 }}>Carry Forward</T>
                <T w="700" c={on ? 'brand' : 'text3'} style={{ fontSize: 11 }}>{on ? 'ON' : 'OFF'}</T>
                <View style={{ flex: 1 }} />
                <Pressable disabled={cfBusy === p.id} onPress={() => (on ? void setCarry(p, false) : setCf(p))} accessibilityRole="switch" accessibilityState={{ checked: on, busy: cfBusy === p.id }} accessibilityLabel="Carry forward"
                  style={{ width: 54, height: 30, borderRadius: 15, padding: 3, backgroundColor: on ? t.brand : t.line2, justifyContent: 'center', alignItems: on ? 'flex-end' : 'flex-start', opacity: cfBusy === p.id ? 0.5 : 1 }}>
                  <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' }}>
                    <Icon name={on ? 'check' : 'x'} size={14} color={on ? t.brand : t.neg} strokeWidth={2.6} />
                  </View>
                </Pressable>
                <Pressable disabled={!!exitBusy} onPress={() => void exit(p)} accessibilityRole="button" accessibilityLabel="Exit this position" hitSlop={4}
                  style={({ pressed }) => ({ height: 30, paddingHorizontal: 10, borderRadius: R.pill, borderWidth: 1, borderColor: t.neg, backgroundColor: pressed ? t.negSoft : t.bg, alignItems: 'center', justifyContent: 'center' })}>
                  <T v="xs" w="700" c="neg">{exitBusy === p.id ? 'Exiting...' : 'Exit'}</T>
                </Pressable>
              </View>
            )}
          </View>
        );
      })}
      <Sheet visible={sqOff} title="Square off all positions?" sub={`${openPos.length} open position${openPos.length > 1 ? 's' : ''} will be exited at market price.`} onClose={() => !sqBusy && setSqOff(false)}>
        <View style={{ gap: 6 }}>
          {openPos.map((p) => (
            <Spread key={p.id}>
              <View style={{ flex: 1, minWidth: 0 }}><ScriptName i={p.instrument} extra={<T v="xs" c={p.netQty > 0 ? 'pos' : 'neg'} w="700">{p.netQty > 0 ? 'BUY' : 'SELL'} {Math.abs(p.netQty)}</T>} /></View>
              <T v="num" c={toneOfValue(p.unrealizedPnl) === 'flat' ? 'text2' : (toneOfValue(p.unrealizedPnl) as 'pos')}>{inr(p.unrealizedPnl, true)}</T>
            </Spread>
          ))}
        </View>
        <Notice tone="warn">This cannot be undone. Carry Forward positions are exited too.</Notice>
        <Row>
          <Button block title="Cancel" disabled={sqBusy} onPress={() => setSqOff(false)} />
          <Button block kind="sell" title="Exit all" busy={sqBusy} onPress={() => void squareOffAll()} />
        </Row>
      </Sheet>
      <Sheet visible={!!cf} title="Carry forward ON?" sub={cf?.instrument ? `${scriptTitle(cf.instrument)} · ${cf.netQty > 0 ? 'BUY' : 'SELL'} · Qty ${Math.abs(cf.netQty)}` : undefined} onClose={() => setCf(null)}>
        <T c="text2" style={{ lineHeight: 21 }}>यह सौदा Next Day तक बना रहेगा और रात 11:30 बजे Auto Cut नहीं होगा। Lot size के हिसाब से CF मार्जिन आपके बैलेंस से रोका जाएगा।</T>
        <Row>
          <Button block title="Cancel" onPress={() => setCf(null)} />
          <Button block kind="primary" title="Turn ON" busy={!!cf && cfBusy === cf.id} onPress={() => cf && void setCarry(cf, true)} />
        </Row>
      </Sheet>
      {/* Tapping a position opens the buy / sell ticket, set to exit it (Buy/Sell and quantity can be changed). */}
      {trade && <QuickTradeSheet allowAdvanced instrumentId={trade.instrumentId} initialSide={trade.netQty > 0 ? 'SELL' : 'BUY'} initialQty={Math.abs(trade.netQty)} onClose={() => { setTrade(null); void refetch(); }} />}
    </View>
  );
}

const KIND: Record<string, string> = { OPENING_BALANCE: 'Opening balance', DEPOSIT: 'Funds added', WITHDRAWAL: 'Withdrawal', TRADE_PNL: 'Trade P&L', FEE: 'Brokerage', ADJUSTMENT: 'Adjustment', REVERSAL: 'Reversal' };
interface Led { postingId: string; kind: string; memo: string; amount: string; createdAt: string }
const LedgerRow = memo(function LedgerRow({ x }: { x: Led }) {
  const tn = toneOfValue(x.amount);
  return <ListRow left={<IconMark icon={tn === 'pos' ? 'down' : 'up'} tone={tn === 'pos' ? 'pos' : undefined} />} title={KIND[x.kind] ?? x.kind} sub={`${x.memo} · ${when(x.createdAt)}`}
    right={<T v="num" c={tn === 'flat' ? 'text2' : (tn as 'pos')}>{inr(x.amount, true)}</T>} />;
});
export function LedgerList({ userId, virtual }: { userId?: string; virtual?: boolean }) {
  const { data, error, loading, refetch } = useQuery<{ ledgerHistory: Led[] }>(`query($u:ID){ ledgerHistory(userId:$u, limit:200){ postingId kind memo amount createdAt } }`, { u: userId });
  const hideFees = false; // brokerage lines are shown to everyone, traders included
  const list = (data?.ledgerHistory ?? []).filter((x) => !hideFees || x.kind !== 'FEE');
  const state = loading && !data ? <Skeleton /> : error && !data ? <ErrorState error={error} retry={refetch} /> : <Empty icon="file" title="No transactions yet">Trades, charges and fund movements appear here.</Empty>;
  if (virtual) return <VList data={list} keyOf={(x) => x.postingId} empty={state} render={(x) => <LedgerRow x={x} />} />;
  if (!list.length) return state;
  return <View>{list.slice(0, 60).map((x) => <LedgerRow key={x.postingId} x={x} />)}</View>;
}

interface Pay { id: string; username?: string; type: string; amount: string; status: string; reviewNote?: string; createdAt: string }
export function RequestsList({ userId, showName, canCancel }: { userId?: string; showName?: boolean; canCancel?: boolean }) {
  const { data, error, loading, refetch } = useQuery<{ paymentRequests: Pay[] }>(`query($u:ID){ paymentRequests(userId:$u, limit:50){ id username type amount status reviewNote createdAt } }`, { u: userId }, 10000);
  const [cancel, setCancel] = useState<Pay | null>(null);
  const [busy, setBusy] = useState(false);
  if (loading && !data) return <Skeleton />;
  if (error && !data) return <ErrorState error={error} retry={refetch} />;
  if (!data!.paymentRequests.length) return <Empty icon="wallet" title="No fund requests" />;
  return (
    <View>
      {data!.paymentRequests.map((p) => (
        <ListRow key={p.id} title={`${showName && p.username ? `${p.username} · ` : ''}${p.type === 'DEPOSIT' ? 'Add funds' : 'Withdraw'}`} sub={`${when(p.createdAt)}${p.reviewNote ? ` · ${p.reviewNote}` : ''}`}
          right={<Row gap={S[2]}><View style={{ alignItems: 'flex-end', gap: 4 }}><T v="num">₹{inr(p.amount)}</T><StatusBadge v={p.status} /></View>{canCancel && p.status === 'REQUESTED' && <Button size="sm" title="Cancel" onPress={() => setCancel(p)} />}</Row>} />
      ))}
      <Sheet visible={!!cancel} title="Cancel this request?" sub={cancel ? `${cancel.type === 'DEPOSIT' ? 'Add funds' : 'Withdraw'} ₹${inr(cancel.amount)}` : ''} onClose={() => setCancel(null)}>
        <Row>
          <Button block title="Keep request" onPress={() => setCancel(null)} />
          <Button block kind="sell" title="Cancel request" busy={busy} onPress={async () => {
            if (!cancel) return; setBusy(true);
            try { await gql(`mutation($id:ID!){ cancelPayment(id:$id){ id } }`, { id: cancel.id }); toast('Request cancelled'); } catch (e) { toast((e as Error).message, true); }
            setBusy(false); setCancel(null); void refetch();
          }} />
        </Row>
      </Sheet>
    </View>
  );
}

/* ====================================================================== profile / notifications */
interface Sess { id: string; deviceName?: string; ip?: string; lastUsedAt: string; current: boolean }
export function ProfileView() {
  const t = useTheme();
  const { me, signOut, settings, quick } = useAuth();
  const sessions = useQuery<{ mySessions: Sess[] }>(`{ mySessions { id deviceName ip lastUsedAt current } }`, undefined, undefined, me?.role === 'TRADER'); // traders don't see signed-in devices
  const [pw, setPw] = useState(false);
  const [mfa, setMfa] = useState(false);
  const [others, setOthers] = useState(false);
  const [terms, setTerms] = useState(false);
  const [del, setDel] = useState(false);
  const role = me?.role === 'DEVELOPER' ? 'Developer' : isPlatformAdmin(me?.role) ? 'Super Admin' : me?.role === 'BROKER' ? 'Broker' : 'Trader';
  const Item = ({ icon, label, sub, onPress }: { icon: import('./icons').IconName; label: string; sub?: string; onPress?: () => void }) => (
    <ListRow onPress={onPress} label={label} left={<IconMark icon={icon} />} title={label} sub={sub} right={onPress ? <Icon name="chevronRight" size={18} color={t.text3} /> : undefined} />
  );
  return (
    <Screen title="Settings" onRefresh={sessions.refetch} right={!isPlatformAdmin(me?.role) && !me?.isDemo ? (
      // Red reset button, opposite the logo: opens the account reset request (staff approve it).
      <Pressable onPress={() => router.push('/wipe')} accessibilityRole="button" accessibilityLabel="Reset account" hitSlop={6}
        style={({ pressed }) => ({ width: 40, height: 40, borderRadius: 20, marginRight: S[2], backgroundColor: t.neg, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.8 : 1 })}>
        <Icon name="refresh" size={20} color="#fff" strokeWidth={2.2} />
      </Pressable>
    ) : undefined}>
      <Row>
        <View style={{ width: 56, height: 56, borderRadius: 28, backgroundColor: t.brandSoft, alignItems: 'center', justifyContent: 'center' }}><T v="h3" c="brand">{initials(me?.displayName ?? '')}</T></View>
        <View style={{ flex: 1 }}><T v="h2">{me?.displayName}</T><T v="sm" c="text2">{me?.username} · {role}{me?.isDemo ? ' · demo' : ''}</T></View>
      </Row>
      <View>
        {isPlatformAdmin(me?.role) && <Section title="Administration">{ADMIN_NAV.map(item => <Item key={item.web} icon={item.icon} label={item.label} onPress={() => router.push(item.href as never)} />)}</Section>}
        {me?.role !== 'TRADER' && <Item icon="shield" label="Two-step verification" sub={me?.mfaEnabled ? 'On. Your authenticator can recover a forgotten password' : 'Off. Tap to set it up'} onPress={me?.mfaEnabled || me?.isDemo ? undefined : () => setMfa(true)} />}
        {!me?.isDemo && <Item icon="key" label="Change password" onPress={() => setPw(true)} />}
        {!me?.isDemo && !isPlatformAdmin(me?.role) && <Item icon="fingerprint" label="MPIN & fingerprint" sub={quick?.owner.userId === me?.id ? (quick?.owner.biometric ? 'On: MPIN and fingerprint' : 'On: MPIN') : 'Off. Unlock without your password'} onPress={() => router.push('/quick-settings')} />}
        {!isPlatformAdmin(me?.role) && !me?.isDemo && <Item icon="alert" label="Request account reset" sub="Staff approval is required; historical data is retained" onPress={() => router.push('/wipe')} />}
        {/* Administrative security and activity controls are only shown to staff. */}
        {/* Demo accounts: no notifications, reset requests or rejection logs. */}
        {!me?.isDemo && <NotificationsItem />}
        {isPlatformAdmin(me?.role) && <Item icon="lock" label="Login history" sub="Sign-ins and failed attempts across all accounts" onPress={() => router.push('/admin-tools/logins')} />}
        {me?.role !== 'TRADER' && <Item icon="activity" label="Account activity" sub="Every action with time, IP and device" onPress={() => router.push('/activity')} />}
        {me?.role === 'TRADER' && <>
          <Item icon="file" label="Transactions" sub="Every credit and debit on your account" onPress={() => router.push('/ledger')} />
          <Item icon="wallet" label="Fund requests" sub="Your add-funds and withdrawal requests and their status" onPress={() => router.push('/fund-requests')} />
          {!me?.isDemo && <Item icon="alert" label="Rejection logs" sub="Rejected and cancelled orders, with the reason" onPress={() => router.push('/rejections')} />}
          <Item icon="download" label="Bill download" sub="Statement PDF by week or custom dates" onPress={() => router.push('/statement')} />
        </>}
        <Item icon="book" label="View app T&C" sub="Terms and rules" onPress={() => setTerms(true)} />
        {!!settings?.helplineUrl && <Item icon="chat" label="Contact support" sub="Chat with us" onPress={() => void Linking.openURL(settings.helplineUrl)} />}
      </View>
      <Preferences />
      {me?.role !== 'TRADER' && <Section title="Signed-in devices" action={(sessions.data?.mySessions.length ?? 0) > 1 ? <Button size="sm" kind="ghost" title="Sign out others" onPress={() => setOthers(true)} /> : undefined}>
        {sessions.error && !sessions.data ? <ErrorState error={sessions.error} retry={sessions.refetch} /> : !sessions.data ? <Skeleton rows={2} /> : sessions.data.mySessions.map((s) => (
          <ListRow key={s.id} left={<IconMark icon="device" />} title={s.deviceName ?? 'Unknown device'} sub={`${s.ip ?? ''} · last active ${when(s.lastUsedAt)}`}
            right={s.current ? <Badge text="This device" tone="ok" /> : <Button size="sm" kind="danger" title="Sign out" onPress={async () => { try { await gql(`mutation($id:ID!){ revokeSession(sessionId:$id) }`, { id: s.id }); toast('Device signed out'); } catch (e) { toast((e as Error).message, true); } void sessions.refetch(); }} />} />
        ))}
      </Section>}
      <Button kind="danger" icon="logout" title="Sign out" size="lg" onPress={() => void signOut()} />
      {me?.role === 'TRADER' && <Button kind="ghost" title="Delete my account" onPress={() => setDel(true)} />}
      <T v="xs" style={{ textAlign: 'center' }}>{settings?.appName ?? 'The K'} app {APP_VERSION} · API {settings?.apiVersion ?? '—'}</T>
      {pw && <ChangePassword onClose={() => setPw(false)} />}
      {del && <DeleteAccount onClose={() => setDel(false)} onDeleted={() => { setDel(false); void signOut(); }} />}
      {mfa && <MfaSetupSheet onClose={() => setMfa(false)} />}
      <Sheet visible={others} title="Sign out other devices?" sub="Everyone signed in as you, except on this phone, will need to sign in again." onClose={() => setOthers(false)}>
        <Row>
          <Button block title="Cancel" onPress={() => setOthers(false)} />
          <Button block kind="sell" title="Sign them out" onPress={async () => {
            try { const d = await gql<{ revokeOtherSessions: number }>(`mutation { revokeOtherSessions }`); toast(`${d.revokeOtherSessions} device${d.revokeOtherSessions === 1 ? '' : 's'} signed out`); } catch (e) { toast((e as Error).message, true); }
            setOthers(false); void sessions.refetch();
          }} />
        </Row>
      </Sheet>
      <Sheet visible={terms} title="Rules" onClose={() => setTerms(false)}>
        {settings?.termsRules.map((r, i) => <Row key={i} style={{ alignItems: 'flex-start' }}><T c="brand" w="700">{i + 1}</T><T style={{ flex: 1 }}>{r}</T></Row>)}
      </Sheet>
    </Screen>
  );
}

/** Turn on two-step verification: open the authenticator app (or type the key), then enter its 6-digit code. */
export function MfaSetupSheet({ onClose }: { onClose: () => void }) {
  const t = useTheme();
  const { reload } = useAuth();
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [code, setCode] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    gql<{ beginMfaEnrollment: { secret: string; otpauthUrl: string } }>(`mutation { beginMfaEnrollment { secret otpauthUrl } }`).then((d) => setSetup(d.beginMfaEnrollment)).catch((e) => setErr((e as Error).message));
  }, []);
  const key = setup?.secret.replace(/(.{4})/g, '$1 ').trim();
  return (
    <Sheet visible title="Two-step verification" sub="Sign-ins will ask for a code from an authenticator app." onClose={onClose}>
      <T w="600">1. Add this account to your authenticator app</T>
      <Button kind="primary" icon="external" title="Open authenticator app" disabled={!setup} onPress={() => setup && void Linking.openURL(setup.otpauthUrl).catch(() => toast('No authenticator app found. Enter the key by hand.', true))} />
      <View style={{ gap: 4, padding: S[3], borderRadius: R.md, backgroundColor: t.bg2 }}>
        <T v="xs" c="text2">Or enter this key in the app (time-based):</T>
        {setup ? <T v="num" style={{ letterSpacing: 1 }} selectable>{key}</T> : <Skeleton rows={1} />}
      </View>
      <T w="600">2. Enter the 6-digit code it shows</T>
      <Field label="Code" keyboardType="number-pad" textContentType="oneTimeCode" maxLength={6} value={code} onChangeText={(v) => setCode(v.replace(/\D/g, ''))} />
      {err && <Notice tone="err">{err}</Notice>}
      <Button kind="primary" size="lg" title="Turn on" busy={busy} disabled={code.length !== 6 || !setup} onPress={async () => {
        setBusy(true); setErr(null);
        try { await gql(`mutation($c:String!){ confirmMfaEnrollment(code:$c) }`, { c: code }); await reload(); toast('Two-step verification is on'); onClose(); }
        catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
      }} />
    </Sheet>
  );
}

function ChangePassword({ onClose }: { onClose: () => void }) {
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const strong = next.length >= 10 && [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(next)).length >= 3;
  return (
    <Sheet visible title="Change password" sub="Your other devices will be signed out." onClose={onClose}>
      <Field label="Current password" secureTextEntry value={cur} onChangeText={setCur} textContentType="password" />
      <Field label="New password" secureTextEntry value={next} onChangeText={setNext} textContentType="newPassword" hint={next && strong ? '✓ Strong enough' : 'At least 10 characters with three of: lowercase, uppercase, digits, symbols'} error={next && !strong ? 'Not strong enough yet' : null} />
      {err && <Notice tone="err">{err}</Notice>}
      <Button kind="primary" size="lg" title="Change password" busy={busy} disabled={!cur || !strong} onPress={async () => {
        setBusy(true); setErr(null);
        try { await gql(`mutation($c:String!,$n:String!){ changePassword(currentPassword:$c, newPassword:$n) }`, { c: cur, n: next }); toast('Password changed'); onClose(); }
        catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
      }} />
    </Sheet>
  );
}

/** Trader deletes their own account: closed at once and signed out everywhere (App Store requirement). */
function DeleteAccount({ onClose, onDeleted }: { onClose: () => void; onDeleted: () => void }) {
  const [pass, setPass] = useState('');
  const [word, setWord] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = word.trim().toUpperCase() === 'DELETE';
  return (
    <Sheet visible title="Delete your account?" sub="Your account is closed and every device is signed out. Waiting orders are cancelled. This cannot be undone." onClose={onClose}>
      <Notice tone="warn">Transaction and order records are kept for the period the law and our policy require. Other personal details are erased.</Notice>
      <Field label="Password" secureTextEntry value={pass} onChangeText={setPass} textContentType="password" hint="Leave empty if you sign in without a password" />
      <Field label='Type DELETE to confirm' value={word} onChangeText={setWord} autoCapitalize="characters" />
      {err && <Notice tone="err">{err}</Notice>}
      <Row>
        <Button block title="Keep account" onPress={onClose} />
        <Button block kind="sell" title="Delete account" busy={busy} disabled={!ready} onPress={async () => {
          setBusy(true); setErr(null);
          try { await gql(`mutation($c:String!,$p:String){ deleteMyAccount(confirm:$c, password:$p) }`, { c: word, p: pass || null }); toast('Your account has been deleted'); onDeleted(); }
          catch (e) { setErr((e as Error).message); setBusy(false); }
        }} />
      </Row>
    </Sheet>
  );
}

interface Note { id: string; kind: string; title: string; body: string; readAt?: string; createdAt: string }
const NoteRow = memo(function NoteRow({ n }: { n: Note }) {
  return (
    <ListRow left={<IconMark icon={n.kind.startsWith('security') ? 'shield' : n.kind.startsWith('payment') ? 'wallet' : n.kind.startsWith('order') ? 'list' : n.kind.startsWith('algo') ? 'activity' : 'bell'} tone={n.readAt ? undefined : 'brand'} />}
      title={<Spread><T w={n.readAt ? '500' : '700'} style={{ flex: 1 }} numberOfLines={1}>{n.title}</T><T v="xs">{when(n.createdAt)}</T></Spread>}
      sub={<T v="sm" c="text2">{n.body}</T>} />
  );
});
export function NotificationsView() {
  const { me } = useAuth();
  const [testingPush, setTestingPush] = useState(false);
  const { data, error, loading, refetch } = useQuery<{ notifications: Note[] }>(`{ notifications(limit:100){ id kind title body readAt createdAt } }`);
  useEffect(() => subscribe('subscription { notificationAdded { id } }', {}, () => { void refetch(); }), [refetch]);
  const unread = data?.notifications.filter((n) => !n.readAt).length ?? 0;
  const state = loading && !data ? <Skeleton /> : error && !data ? <ErrorState error={error} retry={refetch} /> : <Empty icon="bell" title="You’re all caught up">Order fills, fund requests and security alerts appear here.</Empty>;
  return (
    <Screen title="Notifications" back scroll={false} right={unread ? <Button size="sm" kind="ghost" title="Mark read" onPress={async () => { await gql(`mutation { markNotificationsRead }`).catch(() => undefined); void refetch(); }} /> : undefined}>
      {canUseSystemPush(me) && <><PushPermission />
      <Button kind="ghost" size="sm" title="Send test notification" busy={testingPush} onPress={async () => {
        setTestingPush(true);
        try { await gql('mutation { sendTestNotification }'); toast('Test notification queued.'); void refetch(); }
        catch (e) { toast((e as Error).message); }
        finally { setTestingPush(false); }
      }} /></>}
      <VList data={data?.notifications ?? []} keyOf={(n) => n.id} empty={state} render={(n) => <NoteRow n={n} />} />
    </Screen>
  );
}

/**
 * Trading consent, once per signed-in session: traders accept the current rules before trading.
 * The API records each acceptance with time, IP, device, session and the exact rules text.
 */
export function TermsGate() {
  const t = useTheme();
  const { me } = useAuth();
  const splash = useSplashActive();
  const st = useQuery<{ tradingConsentStatus: { required: boolean; termsVersion: string; rules: string[] } }>(`{ tradingConsentStatus { required termsVersion rules } }`);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const s = st.data?.tradingConsentStatus;
  if (!me || me.role !== 'TRADER' || !s?.required || splash) return null;
  return (
    <Sheet visible dismissable={false} title="Terms & Rules" sub="Please read before continuing" onClose={() => undefined}>
      {s.rules.map((r, i) => (
        <Row key={i} style={{ alignItems: 'flex-start' }} gap={S[3]}>
          <View style={{ width: 26, height: 26, borderRadius: 13, backgroundColor: t.brandSoft, alignItems: 'center', justifyContent: 'center' }}><T v="xs" c="brand" w="700">{i + 1}</T></View>
          <T style={{ flex: 1, lineHeight: 21 }}>{r}</T>
        </Row>
      ))}
      {err && <Notice tone="err">{err}</Notice>}
      <Button kind="primary" size="lg" title="I UNDERSTAND & ACCEPT" busy={busy} onPress={async () => {
        setBusy(true); setErr(null);
        try {
          const d = await gql<{ acceptTradingConsent: { acceptedAt: string; ip: string } }>(`mutation($v:String!){ acceptTradingConsent(termsVersion:$v){ acceptedAt ip } }`, { v: s.termsVersion });
          toast(`Rules accepted · recorded from IP ${d.acceptTradingConsent.ip}`);
        } catch (e) { setErr((e as Error).message); }
        await st.refetch(); setBusy(false);
      }} />
    </Sheet>
  );
}

/* ====================================================================== login audit */
const LOGIN_LABEL_M: Record<string, string> = LOGIN_LABEL;
export function LoginHistoryList({ userId }: { userId?: string }) {
  const { data, error, loading, refetch } = useQuery<{ loginHistory: LoginEvent[] }>(`query($u:ID){ loginHistory(userId:$u, limit:50){ ${LOGIN_FIELDS} } }`, { u: userId });
  if (loading && !data) return <Skeleton />;
  if (error && !data) return <ErrorState error={error} retry={refetch} />;
  if (!data!.loginHistory.length) return <Empty icon="lock" title="No sign-ins recorded yet" />;
  return (
    <View>
      {data!.loginHistory.map((e) => (
        <ListRow key={e.seq} left={<IconMark icon={e.outcome === 'SUCCESS' ? 'lock' : 'alert'} tone={e.outcome === 'SUCCESS' ? 'pos' : 'neg'} />}
          title={<Row gap={6}><T w="600">{LOGIN_LABEL_M[e.action] ?? e.action}</T>{e.outcome !== 'SUCCESS' && <Badge text={e.outcome === 'DENIED' ? 'Blocked' : 'Failed'} tone={e.outcome === 'DENIED' ? 'warn' : 'bad'} />}</Row>}
          sub={<View><T v="xs">{stamp(e.at)}{e.detail ? ` · ${e.detail}` : ''}</T><T v="xs">IP {e.ip ?? '—'} · {deviceLabel(e.userAgent)}</T></View>} />
      ))}
    </View>
  );
}
export function ConsentList({ userId }: { userId?: string }) {
  const { data, error, loading, refetch } = useQuery<{ consentLog: ConsentRecord[] }>(`query($u:ID){ consentLog(userId:$u, limit:30){ ${CONSENT_FIELDS} } }`, { u: userId });
  if (loading && !data) return <Skeleton rows={2} />;
  if (error && !data) return <ErrorState error={error} retry={refetch} />;
  if (!data!.consentLog.length) return <Empty icon="shield" title="No consents yet" />;
  return (
    <View>
      {data!.consentLog.map((c) => (
        <ListRow key={c.id} left={<IconMark icon="shield" tone="brand" />} title="Accepted the trading rules"
          sub={<View><T v="xs">{stamp(c.acceptedAt)}</T><T v="xs">IP {c.ip} · {deviceLabel(c.userAgent)} · version {c.termsVersion.slice(0, 10)}…</T></View>} />
      ))}
    </View>
  );
}

/* ====================================================================== account detail (broker / admin) */
export function AccountDetailView({ id }: { id: string }) {
  const { me } = useAuth();
  const u = useQuery<{ user: { id: string; resetDisabledAt?: string; displayName: string; username: string; status: string; role: string; isDemo: boolean } }>(`query($id:ID!){ user(id:$id){ id resetDisabledAt displayName username status role isDemo } }`, { id });
  const [tab, setTab] = useState<'pos' | 'ord' | 'led' | 'req' | 'log'>('pos');
  const [pay, setPay] = useState<'DEPOSIT' | 'WITHDRAWAL' | null>(null);
  const t = useTheme();
  if (u.error && !u.data) return <Screen back title="Trader"><ErrorState error={u.error} retry={u.refetch} /></Screen>;
  const x = u.data?.user;
  return (
    <Screen back title={x?.displayName ?? 'Trader'} onRefresh={u.refetch}>
      {!x ? <Skeleton /> : (
        <>
          <ReenableResetTrader user={x} onDone={u.refetch} />
          <Row>
            <View style={{ width: 48, height: 48, borderRadius: 24, backgroundColor: t.brandSoft, alignItems: 'center', justifyContent: 'center' }}><T v="h3" c="brand">{initials(x.displayName)}</T></View>
            <View style={{ flex: 1, gap: 4 }}><T v="h2">{x.displayName}</T><Row gap={S[2]}><T v="sm" c="text2">{x.username}</T><StatusBadge v={x.status} /></Row></View>
          </Row>
          <Notice tone={x.isDemo ? 'warn' : 'info'}>{x.isDemo ? 'Demo account. Balances and trades are practice data.' : 'Registered trader. This view shows this account’s own balances and trades.'}</Notice>
          <SummaryBlock userId={id} title="Available balance" />
          {x.status === 'ACTIVE' && !x.isDemo && <Row>
            <Button block title="Request withdrawal" onPress={() => setPay('WITHDRAWAL')} />
            <Button block kind="primary" title="Request deposit" onPress={() => setPay('DEPOSIT')} />
          </Row>}
          <Tabs scroll value={tab} onChange={setTab} items={[{ k: 'pos', label: 'Positions' }, { k: 'ord', label: 'Orders' }, { k: 'led', label: 'Ledger' }, { k: 'req', label: 'Fund requests' }, ...(isPlatformAdmin(me?.role) ? [{ k: 'log' as const, label: 'Logins' }] : [])]} />
          {tab === 'log' && isPlatformAdmin(me?.role) && <LoginHistoryList userId={id} />}
          {tab === 'pos' && <PositionsList userId={id} />}
          {tab === 'ord' && <OrdersList userId={id} statuses={['OPEN', 'FILLED', 'REJECTED', 'CANCELLED']} emptyText="This trader hasn't placed any orders." />}
          {tab === 'led' && <LedgerList userId={id} />}
          {tab === 'req' && <RequestsList userId={id} />}
          <T v="xs" style={{ textAlign: 'center' }}>Read-only view. Traders place their own orders.</T>
          {pay && <PaymentSheet type={pay} userId={id} onClose={() => setPay(null)} />}
        </>
      )}
    </Screen>
  );
}

/* ====================================================================== preferences */
function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  const t = useTheme();
  return (
    <Pressable onPress={() => onChange(!on)} accessibilityRole="switch" accessibilityLabel={label} accessibilityState={{ checked: on }} hitSlop={8}
      style={{ width: 46, height: 28, borderRadius: 14, backgroundColor: on ? t.brand : t.line2, padding: 3, justifyContent: 'center' }}>
      <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: '#fff', transform: [{ translateX: on ? 18 : 0 }] }} />
    </Pressable>
  );
}
function Seg<K extends string>({ value, items, onChange }: { value: K; items: [K, string][]; onChange: (k: K) => void }) {
  const t = useTheme();
  return (
    <Row gap={0} style={{ borderWidth: 1, borderColor: t.line2, borderRadius: R.pill, padding: 2 }}>
      {items.map(([k, l]) => (
        <Pressable key={k} onPress={() => onChange(k)} accessibilityRole="button" accessibilityState={{ selected: value === k }} style={{ paddingHorizontal: 10, height: 28, justifyContent: 'center', borderRadius: R.pill, backgroundColor: value === k ? t.bg3 : 'transparent' }}>
          <T v="sm" c={value === k ? 'text' : 'text2'} w="600">{l}</T>
        </Pressable>
      ))}
    </Row>
  );
}
function Preferences() {
  const { prefs, set } = usePrefs();
  const { me } = useAuth();
  const trader = me?.role === 'TRADER';
  // Traders have no Bold numbers / Watchlist rows options: keep them on the defaults.
  useEffect(() => {
    if (!trader) return;
    if (prefs.boldNumbers) set('boldNumbers', false);
    if (prefs.watchlistView !== 'detailed') set('watchlistView', 'detailed');
  }, [trader, prefs.boldNumbers, prefs.watchlistView, set]);
  const all: { icon: 'sun' | 'eye' | 'activity' | 'sound' | 'type' | 'bold' | 'list'; t: string; s: string; c: React.ReactNode }[] = [
    { icon: 'sun', t: 'Theme', s: 'System follows your phone, or choose light or dark.', c: <Seg value={prefs.theme} onChange={(v) => set('theme', v)} items={[['system', 'System'], ['light', 'Light'], ['dark', 'Dark']]} /> },
    { icon: 'eye', t: 'Hide balances', s: 'Mask all balance amounts.', c: <Switch label="Hide balances" on={prefs.hideBalances} onChange={(v) => set('hideBalances', v)} /> },
    { icon: 'activity', t: 'Charts', s: 'Show app charts where available.', c: <Switch label="Charts" on={prefs.charts} onChange={(v) => set('charts', v)} /> },
    { icon: 'sound', t: 'Trade sounds', s: 'Play tones (and vibrate) for trade events.', c: <Switch label="Trade sounds" on={prefs.sounds} onChange={(v) => set('sounds', v)} /> },
    { icon: 'type', t: 'Number size', s: 'Size of prices, P&L and other figures.', c: <Seg value={prefs.numberSize} onChange={(v) => set('numberSize', v)} items={[['S', 'S'], ['M', 'M'], ['L', 'L'], ['XL', 'XL']]} /> },
    { icon: 'bold', t: 'Bold numbers', s: 'Make all figures heavier and easier to read.', c: <Switch label="Bold numbers" on={prefs.boldNumbers} onChange={(v) => set('boldNumbers', v)} /> },
    { icon: 'list', t: 'Watchlist rows', s: 'Bid/ask boxes with day low/high, or simple.', c: <Seg value={prefs.watchlistView} onChange={(v) => set('watchlistView', v)} items={[['detailed', 'Bid/Ask'], ['simple', 'Simple']]} /> },
  ];
  const rows = trader ? all.filter((x) => x.t !== 'Bold numbers' && x.t !== 'Watchlist rows') : all;
  return (
    <Section title="Preferences">
      {rows.map((r) => (
        <ListRow key={r.t} left={<IconMark icon={r.icon} />} title={r.t} sub={r.s} right={r.c} />
      ))}
    </Section>
  );
}

/** Settings row for notifications, with the unread count. */
function NotificationsItem() {
  const t = useTheme();
  const { data } = useQuery<{ unreadNotificationCount: number }>(`{ unreadNotificationCount }`, undefined, 30_000);
  const n = data?.unreadNotificationCount ?? 0;
  return (
    <ListRow onPress={() => router.push('/notifications')} label="Notifications" left={<IconMark icon="bell" />} title="Notifications" sub={n ? `${n} unread` : 'Order fills, approvals and account alerts'}
      right={<Row gap={6}>{n ? <Badge text={n > 99 ? '99+' : String(n)} tone="bad" /> : null}<Icon name="chevronRight" size={18} color={t.text3} /></Row>} />
  );
}

/* ====================================================================== announcement ticker */
/** Same fallback as the web ticker (apps/web/components/Shell.tsx). */
const DEFAULT_MARKET_MESSAGES = [
  'NSE (Indian Equities): 09:15 – 15:30 IST (Mon–Fri)',
  'MCX (Commodities): 09:00 – 23:30 IST (Mon–Fri)',
  'US Markets (NASDAQ / NYSE): 20:00 – 02:30 IST (09:30 – 16:00 EST)',
  'Crypto: 24/7 Live Trading',
];
export function Ticker() {
  const t = useTheme();
  const { settings } = useAuth();
  const clean = (settings?.tickerMessages ?? []).filter((m) => m && !/simulated|virtual|paper trading/i.test(m));
  const msgs = clean.length > 0 ? clean : DEFAULT_MARKET_MESSAGES;
  const text = msgs.join('   •   ');
  return (
    <Row gap={S[2]} style={{ backgroundColor: t.bg2, borderRadius: R.md, paddingHorizontal: S[3], height: 34, overflow: 'hidden' }}>
      {/* Only the market messages: the clock is already at the top right of the screen. */}
      <View style={{ flex: 1, overflow: 'hidden' }}>{!!text && <Marquee text={text} />}</View>
    </Row>
  );
}
function Marquee({ text }: { text: string }) {
  const x = useRef(new Animated.Value(0)).current;
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!w) return;
    x.setValue(0);
    const a = Animated.loop(Animated.timing(x, { toValue: -w - 40, duration: Math.max(8000, w * 25), easing: Easing.linear, useNativeDriver: true }));
    a.start();
    return () => a.stop();
  }, [w, x]);
  return (
    <Animated.View style={{ flexDirection: 'row', width: 10000, transform: [{ translateX: x }] }}>
      <View onLayout={(e) => setW(e.nativeEvent.layout.width)} style={{ flexShrink: 0 }}><T v="xs" c="text2">{text}</T></View>
      <View style={{ width: 40 }} />
      <View style={{ flexShrink: 0 }}><T v="xs" c="text2">{text}</T></View>
    </Animated.View>
  );
}

/** Helpline button for headers (when a support link is configured). */
/** Traders: green WhatsApp button that opens a chat with their own broker (shown only when the broker has a mobile number). */
export function BrokerWhatsAppButton() {
  const { me } = useAuth();
  if (me?.role !== 'TRADER' || !me.brokerWhatsapp) return null;
  const text = encodeURIComponent(`Hi, this is ${me.displayName} (${me.username}).`);
  return (
    <Pressable onPress={() => void Linking.openURL(`https://wa.me/${me.brokerWhatsapp}?text=${text}`)} accessibilityRole="link" accessibilityLabel="WhatsApp your broker" hitSlop={6}
      style={({ pressed }) => ({ width: 38, height: 38, borderRadius: R.pill, backgroundColor: '#25D366', alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.8 : 1 })}>
      <Icon name="whatsapp" size={22} color="#fff" strokeWidth={1.9} />
    </Pressable>
  );
}

export function HelplineButton() {
  const { settings } = useAuth();
  if (!settings?.helplineUrl) return null;
  return <IconButton icon="chat" label="Helpline" onPress={() => void Linking.openURL(settings.helplineUrl)} />;
}

/* ====================================================================== bill download */
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export function StatementBlock() {
  const [p, setP] = useState<'week' | 'lastWeek' | 'month' | 'custom'>('week');
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const monday = new Date(today); monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const [cf, setCf] = useState(ymd(new Date(Date.now() - 29 * 86_400_000)));
  const [ct, setCt] = useState(ymd(today));
  const [busy, setBusy] = useState(false);
  const [from, to] = p === 'week' ? [ymd(monday), ymd(today)] : p === 'lastWeek' ? [ymd(new Date(monday.getTime() - 7 * 86_400_000)), ymd(new Date(monday.getTime() - 86_400_000))] : p === 'month' ? [ymd(new Date(today.getFullYear(), today.getMonth(), 1)), ymd(today)] : [cf, ct];
  const re = /^\d{4}-\d{2}-\d{2}$/;
  const bad = !re.test(from) || !re.test(to) || from > to;
  return (
    <Section title="Bill download">
      <Chips value={p} onChange={setP} items={[{ k: 'week', label: 'This week' }, { k: 'lastWeek', label: 'Last week' }, { k: 'month', label: 'This month' }, { k: 'custom', label: 'Custom' }]} />
      {p === 'custom' && (
        <Row style={{ alignItems: 'flex-start' }}>
          <DateField label="From" value={cf} max={ct} onChange={setCf} />
          <DateField label="To" value={ct} min={cf} max={ymd(today)} onChange={setCt} />
        </Row>
      )}
      <T v="xs" c={bad ? 'neg' : 'text2'}>{bad ? 'Pick a start date on or before the end date.' : `${ymdLabel(from)} to ${ymdLabel(to)}: opening & closing balance, every transaction and trade.`}</T>
      <Button kind="primary" icon="download" title="Download statement (PDF)" busy={busy} disabled={bad} onPress={async () => {
        setBusy(true);
        try {
          const d = await gql<{ statementLink: { path: string } }>(`mutation($f:String!,$t:String!){ statementLink(from:$f, to:$t){ path } }`, { f: from, t: to });
          await Linking.openURL(API_URL + d.statementLink.path);
        } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
      }} />
    </Section>
  );
}

const APP_VERSION: string = (require('../package.json') as { version: string }).version;

export { CTL, StyleSheet };
