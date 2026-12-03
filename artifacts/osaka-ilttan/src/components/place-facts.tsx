import { useState } from 'react';
import { BadgeCheck, CircleAlert, Clock, ExternalLink, HelpCircle, MapPin, MessageSquareQuote, Search, ShieldAlert, Star } from 'lucide-react';
import { checkTravelOfficial } from '@workspace/api-client-react';
import type { TravelPlace, TravelOfficialResult, TravelOfficialFact } from '@workspace/api-client-react';
import { WEEK, travelClosedDates, dday, weeklyClosed } from '@/lib/place-hours';

const OFFICIAL_IDS = ['osaka-castle', 'kaiyukan'] as const;
type OfficialId = (typeof OFFICIAL_IDS)[number];
const MAX_DATES = 31;

const FIELD: Record<string, string> = {
  openingHours: '운영 시간', regularClosed: '정기 휴무', temporaryClosed: '임시 휴무',
  lastAdmission: '마지막 입장', reservation: '예약', reservationOpen: '예약 오픈', reservationDeadline: '예약 마감',
};
const RES: Record<string, string> = { required: '예약 필수', recommended: '예약 권장', optional: '예약 선택', unnecessary: '예약 불필요', unknown: '확인 필요' };

function Badge({ kind, label }: { kind: 'official' | 'google' | 'unknown' | 'conflict'; label?: string }) {
  const m = {
    official: [label ?? '공식 확인', 'bg-[hsl(214_90%_93%)] text-[hsl(218_80%_32%)]', BadgeCheck],
    google: [label ?? '영업 중', 'bg-[hsl(150_40%_92%)] text-[hsl(155_45%_25%)]', BadgeCheck],
    unknown: [label ?? '확인 필요', 'bg-[hsl(40_80%_92%)] text-[hsl(30_70%_30%)]', HelpCircle],
    conflict: [label ?? '출처 상충', 'bg-[hsl(4_80%_94%)] text-destructive', ShieldAlert],
  } as const;
  const [t, c, I] = m[kind];
  return <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold whitespace-nowrap ${c}`}><I className="w-3 h-3" />{t}</span>;
}

function compactHours(descriptions?: string[]): Array<{ dayLabel: string; hours: string; closed: boolean }> {
  if (!descriptions?.length) return [];
  const parsed = descriptions.map((line) => {
    const idx = line.indexOf(':');
    if (idx === -1) return { day: line.trim(), hours: '' };
    const day = line.slice(0, idx).replace(/요일$/, '').trim();
    const hours = line.slice(idx + 1).trim();
    return { day, hours };
  });
  const grouped: Array<{ days: string[]; hours: string }> = [];
  for (const item of parsed) {
    const last = grouped[grouped.length - 1];
    if (last && last.hours === item.hours) {
      last.days.push(item.day);
    } else {
      grouped.push({ days: [item.day], hours: item.hours });
    }
  }
  return grouped.map((g) => {
    const dayLabel =
      g.days.length === 7 ? '매일'
        : g.days.length >= 3 ? `${g.days[0]}~${g.days[g.days.length - 1]}`
          : g.days.join('·');
    return {
      dayLabel,
      hours: g.hours,
      closed: /휴무|closed/i.test(g.hours),
    };
  });
}

function FactCard({ f, i }: { f: TravelOfficialFact; i: number }) {
  const kind = f.status === 'verified' ? 'official' : f.status === 'conflict' ? 'conflict' : 'unknown';
  return (
    <li className="rounded-lg border border-[hsl(218_30%_88%)] bg-white px-3 py-2 text-xs" data-testid={`fact-official-${f.field}-${i}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <b>{FIELD[f.field] ?? f.field}</b><Badge kind={kind} />
        {f.field.startsWith('reservation') && f.reservationStatus && <span className="text-[10px] font-bold rounded-full bg-muted px-2 py-0.5">{RES[f.reservationStatus] ?? '확인 필요'}</span>}
      </div>
      <p className="mt-1 text-foreground">{f.status === 'unknown' ? '공식 출처에서 확인하지 못했어요.' : f.text}</p>
      {f.field === 'openingHours' && (f.openTime || f.closeTime) && <p className="mt-0.5 tabular-nums text-muted-foreground">개장 {f.openTime ?? '?'} · 폐장 {f.closeTime ?? '?'}</p>}
      {f.field === 'lastAdmission' && f.time && <p className="mt-0.5 tabular-nums"><b>마지막 입장</b> {f.time}</p>}
      {f.closedDates?.length ? <p className="mt-0.5 text-destructive font-medium">휴무일: {f.closedDates.join(', ')}</p> : null}
      {f.sourceUrl && <a href={f.sourceUrl} target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 text-primary font-bold underline underline-offset-2">공식 출처 <ExternalLink className="w-3 h-3" /></a>}
    </li>
  );
}

export function PlaceFacts({ p, tripDates, onVerified }: { p: TravelPlace; tripDates: string[]; onVerified: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [res, setRes] = useState<TravelOfficialResult | null>(null);
  const [showAllDays, setShowAllDays] = useState(false);
  const official = res ?? p.official ?? null;
  const canSearch = (OFFICIAL_IDS as readonly string[]).includes(p.id);
  const over = tripDates.length > MAX_DATES;

  const rawHours = p.currentHours?.weekdayDescriptions?.length
    ? p.currentHours.weekdayDescriptions
    : p.openingHours?.weekdayDescriptions;
  const groupedHours = compactHours(rawHours);
  const weekly = weeklyClosed(p.openingHours ?? p.currentHours);
  const closedDates = travelClosedDates(p, tripDates);

  const run = async () => {
    if (tripDates.length === 0) { setErr('여행 날짜를 먼저 정해 주세요.'); return; }
    setBusy(true); setErr(null);
    try {
      const r = await checkTravelOfficial({ placeId: p.id as OfficialId, dates: tripDates.slice(0, MAX_DATES) });
      setRes(r); onVerified();
    } catch (e) {
      const d = (e as { data?: { error?: unknown } } | null)?.data;
      setErr(d && typeof d.error === 'string' ? d.error : e instanceof Error && e.message ? e.message : '공식 정보를 찾지 못했어요.');
    } finally { setBusy(false); }
  };

  const applies = (f: TravelOfficialFact) => f.appliesToDates.some(d => tripDates.includes(d));
  const resFact = official?.facts.find((f) => f.field === 'reservation' && applies(f));
  const resStatus = resFact?.status === 'verified' ? resFact.reservationStatus ?? 'unknown' : 'unknown';
  const deadline = official?.facts.find((f) => f.field === 'reservationDeadline' && f.status === 'verified' && applies(f) && f.deadlineDate && (f.reservationStatus ?? resStatus) !== 'unnecessary');
  const dd = deadline?.deadlineDate ? dday(deadline.deadlineDate) : null;

  const holidayBadge =
    weekly.kind === 'alwaysOpen' ? '24시간'
      : weekly.kind === 'closedDays'
        ? (weekly.days.length ? `${weekly.days.map((d) => WEEK[d]).join('·')}요일 휴무` : '연중무휴')
        : null;

  return (
    <div className="space-y-3.5 text-xs" data-testid={`facts-${p.id}`}>
      {p.error && <div className="rounded-lg bg-[hsl(40_80%_94%)] px-3 py-2 flex gap-1.5 text-[hsl(30_65%_26%)]"><CircleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />{p.error}</div>}

      <div className="flex flex-wrap items-center gap-2">
        {p.businessStatus === 'OPERATIONAL' && <Badge kind="google" label="운영 중" />}
        {p.businessStatus && p.businessStatus !== 'OPERATIONAL' && <Badge kind="conflict" label={p.businessStatus} />}
        {holidayBadge && (
          <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-bold ${weekly.kind === 'closedDays' && weekly.days.length ? 'bg-[hsl(40_90%_93%)] text-[hsl(30_70%_28%)]' : 'bg-[hsl(218_45%_94%)] text-foreground'}`}>
            {holidayBadge}
          </span>
        )}
        {p.defaultStayMinutes && (
          <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-[11px] text-muted-foreground font-medium">
            추천 체류 약 {p.defaultStayMinutes >= 60 ? `${Math.floor(p.defaultStayMinutes / 60)}시간${p.defaultStayMinutes % 60 ? ` ${p.defaultStayMinutes % 60}분` : ''}` : `${p.defaultStayMinutes}분`}
          </span>
        )}
      </div>

      {p.address && (
        <p className="flex items-start gap-1.5 text-muted-foreground leading-relaxed">
          <MapPin className="w-3.5 h-3.5 shrink-0 mt-0.5 text-primary" />
          <span>{p.address}</span>
        </p>
      )}

      <div className="rounded-xl border border-[hsl(218_30%_88%)] bg-[hsl(216_45%_98%)] p-3.5 space-y-2" data-testid={`hours-regular-${p.id}`}>
        <div className="flex items-center justify-between gap-2">
          <span className="font-bold text-foreground flex items-center gap-1.5"><Clock className="w-3.5 h-3.5 text-primary" />운영 시간</span>
          {rawHours && groupedHours.length < rawHours.length && (
            <button type="button" onClick={() => setShowAllDays((v) => !v)} className="text-[11px] font-bold text-primary hover:underline">
              {showAllDays ? '요약 보기' : '요일별 전체 보기'}
            </button>
          )}
        </div>
        {!rawHours?.length ? (
          <p className="text-muted-foreground">등록된 운영 시간 정보가 없어요. 방문 전 Google 지도에서 확인해 주세요.</p>
        ) : showAllDays ? (
          <ul className="space-y-1">
            {rawHours.map((line) => {
              const idx = line.indexOf(':');
              const day = idx !== -1 ? line.slice(0, idx).replace(/요일$/, '') : line;
              const val = idx !== -1 ? line.slice(idx + 1).trim() : '';
              return (
                <li key={line} className="flex items-center justify-between gap-3 py-0.5 border-b border-[hsl(218_30%_92%)] last:border-0">
                  <span className="font-semibold text-foreground w-10 shrink-0">{day}</span>
                  <span className={`tabular-nums text-right ${/휴무|closed/i.test(val) ? 'text-destructive font-bold' : 'text-foreground/85'}`}>{val}</span>
                </li>
              );
            })}
          </ul>
        ) : (
          <ul className="space-y-1.5">
            {groupedHours.map((g) => (
              <li key={`${g.dayLabel}-${g.hours}`} className="flex items-center justify-between gap-3">
                <span className="font-bold text-foreground shrink-0">{g.dayLabel}</span>
                <span className={`tabular-nums text-right ${g.closed ? 'text-destructive font-bold' : 'text-foreground/85'}`}>{g.hours}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {closedDates.length > 0 && (
        <div className="rounded-lg bg-[hsl(4_80%_95%)] text-destructive font-bold px-3 py-2 flex items-start gap-1.5" data-testid={`warning-closed-dates-${p.id}`}>
          <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>선택한 여행일 중 휴무로 확인된 날짜: {closedDates.join(', ')}</span>
        </div>
      )}

      {p.reviews && p.reviews.length > 0 && (
        <div className="space-y-2">
          <p className="font-bold text-foreground flex items-center gap-1.5">
            <MessageSquareQuote className="w-3.5 h-3.5 text-primary" />방문자 리뷰 하이라이트
          </p>
          <ul className="space-y-2">
            {p.reviews.slice(0, 3).map((rv, idx) => (
              <li key={idx} className="rounded-lg border border-[hsl(218_30%_90%)] bg-white px-3 py-2 space-y-1">
                <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span className="font-semibold text-foreground/80">{rv.author || '방문자'}</span>
                  <span className="inline-flex items-center gap-1">
                    {rv.rating != null && <><Star className="w-3 h-3 fill-primary text-primary" /><b>{rv.rating.toFixed(1)}</b></>}
                    {rv.publishTime && <span>· {rv.publishTime}</span>}
                  </span>
                </div>
                <p className="text-foreground/85 leading-relaxed line-clamp-3">{rv.text}</p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(canSearch || official) && (
        <div className="rounded-xl border border-[hsl(218_50%_84%)] bg-[hsl(214_80%_97%)] p-3 space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <p className="font-bold text-foreground">공식 사이트 확인 (휴무·예약·마지막 입장)</p>
            {canSearch && (
              <button type="button" onClick={run} disabled={busy} data-testid={`button-official-${p.id}`}
                className="rounded-full bg-primary text-primary-foreground px-3.5 py-1.5 text-[11px] font-bold inline-flex items-center gap-1 disabled:opacity-50">
                <Search className="w-3 h-3" />{busy ? '확인 중…' : official ? '다시 확인' : '공식 정보 확인'}
              </button>
            )}
          </div>
          {over && <p className="font-bold text-[hsl(30_70%_30%)]">여행 날짜가 {tripDates.length}일이라 앞의 {MAX_DATES}일만 확인해요.</p>}
          {busy && <div className="skel h-12 rounded-lg" data-testid={`status-official-loading-${p.id}`} />}
          {err && <div role="alert" className="rounded-lg bg-[hsl(4_80%_95%)] text-destructive font-bold px-3 py-2" data-testid={`status-official-error-${p.id}`}>{err}</div>}
          {official && (
            <div className="space-y-2 pt-1" data-testid={`section-official-${p.id}`}>
              <dl className="grid grid-cols-3 gap-1.5">
                <div className="rounded-lg bg-white px-2.5 py-1.5"><dt className="text-[10px] text-muted-foreground">예약</dt><dd className="font-bold">{RES[resStatus]}</dd></div>
                {resStatus !== 'unnecessary' && <div className="rounded-lg bg-white px-2.5 py-1.5"><dt className="text-[10px] text-muted-foreground">예약 마감</dt><dd className="font-bold">{deadline?.deadlineDate ? <>{deadline.deadlineDate}{dd != null && <span className="ml-1 text-primary">{dd > 0 ? `D-${dd}` : dd === 0 ? 'D-DAY' : '마감'}</span>}</> : '확인 필요'}</dd></div>}
                <div className="rounded-lg bg-white px-2.5 py-1.5"><dt className="text-[10px] text-muted-foreground">마지막 입장</dt><dd className="font-bold">{official.facts.find((f) => f.field === 'lastAdmission' && f.status === 'verified' && applies(f))?.time ?? '확인 필요'}</dd></div>
              </dl>
              {official.facts.length > 0 && (
                <ul className="space-y-1.5">
                  {official.facts.filter(f => f.status !== 'unknown').map((f, i) => <FactCard key={`${f.field}-${i}`} f={f} i={i} />)}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3 pt-1">
        {p.mapsUrl && <a href={p.mapsUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-bold text-primary hover:underline">Google 지도 열기 <ExternalLink className="w-3 h-3" /></a>}
        {p.officialUrl && <a href={p.officialUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-bold text-primary hover:underline">공식 홈페이지 <ExternalLink className="w-3 h-3" /></a>}
        {p.websiteUrl && p.websiteUrl !== p.officialUrl && <a href={p.websiteUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-bold text-muted-foreground hover:text-foreground hover:underline">웹사이트 <ExternalLink className="w-3 h-3" /></a>}
        {official?.bookingUrl && <a href={official.bookingUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-bold text-primary hover:underline">예약 페이지 <ExternalLink className="w-3 h-3" /></a>}
      </div>
    </div>
  );
}
