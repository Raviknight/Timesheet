/**
 * src/ui/dashboard.js
 *
 * Pay Period view. Default landing tab. Shows:
 *   - Period selector (Current / Last / Other date)
 *   - Period totals (Total / Regular / OT / Time off)
 *   - Week-by-week breakdown of entries
 *   - Time-off pool balances (Taken / Scheduled / Remaining)
 */

import { getPayPeriodFor, splitPayPeriodIntoWeeks } from '../core/payPeriod.js';
import { computeHoursWorked, computeHoursBenefit, entrySegments, dayShort, addDays, fmtDate } from '../core/time.js';
import { escapeHtml, formatLong, formatHours } from '../core/format.js';
import { countDaysForCode, sumHoursForCode, sumBenefitForCode } from '../core/balances.js';
import { computeCompanyPools, coverageFromPools, paidHoursWithCoverage, benefitHoursWithCoverage } from '../core/coverage.js';
import { openEntryModal } from '../modals/entryModal.js';
import { activeCompany } from '../data/activeCompany.js';
import { clockState, clockInToday, clockOut } from '../core/clock.js';
import { ensureEntriesForCompany, saveEntriesForCompany } from '../app.js';
import { setSyncIdle } from './topbar.js';
import { toast } from './toast.js';

/**
 * Which company the Pay Period landing is showing. state.ui.ppCompanyId names
 * the selected tab; when unset (or pointing at a now-inactive company) we fall
 * back to the active company, so single-company use and the default render are
 * output-identical.
 */
function selectedDashboardCompany(state) {
  const id = state?.ui?.ppCompanyId;
  if (id != null) {
    const list = Array.isArray(state.companies) ? state.companies : [];
    const found = list.find(c => String(c.id ?? '') === String(id) && c.isActive !== false);
    if (found) return found;
  }
  return activeCompany(state);
}

/**
 * Render the per-company tab strip at the top of the Pay Period landing, one
 * tab per ACTIVE company, highlighting `company`. With a single active company
 * there is no strip (single-company use looks exactly as before). Selecting a
 * tab re-renders the dashboard for that company via renderDashboard.
 */
function renderCompanyTabs(state, company) {
  const host = document.getElementById('ppCompanyTabs');
  if (!host) return;
  const actives = Array.isArray(state.companies)
    ? state.companies.filter(c => c.isActive !== false)
    : [];
  if (actives.length <= 1) {
    host.innerHTML = '';
    return;
  }
  const selId = String(company.id ?? '');
  host.innerHTML = '<div class="pp-subtabs">' + actives.map(c => {
    const id = String(c.id ?? '');
    const isSel = id === selId ? ' active' : '';
    return `<button type="button" class="pp-subtab${isSel}" data-pp-company="${escapeHtml(id)}">${escapeHtml(c.name)}</button>`;
  }).join('') + '</div>';

  host.querySelectorAll('[data-pp-company]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.ppCompany;
      const target = actives.find(c => String(c.id ?? '') === id);
      if (target) renderDashboard(state, target);
    };
  });
}

/**
 * One-click clock in/out (3e.9), pinned to the selected company's Pay Period
 * tab. State is global: while ANY company has an open segment, the control
 * shows the clocked-in status and offers only Clock out (one open clock at a
 * time). Otherwise it offers Clock in for the selected company.
 *
 * Persistence rides the existing per-company entry write path; the resulting
 * entry stays fully editable in the normal entry modal. Open segments never
 * reach pay totals (computeSegmentHours returns 0 for a missing clockOut).
 */
function renderClockControl(state, company) {
  const host = document.getElementById('clockControl');
  if (!host) return;

  const { mode, open, forgotten, forgottenOpen } = clockState(state.entriesByCompany);
  const companies = Array.isArray(state.companies) ? state.companies : [];

  // A clock left running past FORGOTTEN_CLOCK_HOURS gets a red button alongside
  // the normal control. It opens the offending entry so the user can add the
  // missing clock-out by hand; we never guess an end time or auto-close it.
  const forgottenBtn = forgotten
    ? `<button type="button" id="clockForgottenBtn" class="btn btn-danger">Forgotten clockout</button>`
    : '';
  const wireForgotten = () => {
    if (forgotten) host.querySelector('#clockForgottenBtn').onclick = () => doFixForgotten(state, forgottenOpen);
  };

  if (mode === 'out') {
    const oc = companies.find(c => String(c.id ?? '') === String(open.companyId));
    const ocName = oc ? oc.name : '';
    const otherCompany = String(open.companyId) !== String(company.id ?? '');
    const where = otherCompany && ocName ? ` · ${escapeHtml(ocName)}` : '';
    host.innerHTML = `
      <h3 class="card-title">Clock</h3>
      <div class="row" style="justify-content:space-between;align-items:center">
        <span>Clocked in since <strong>${escapeHtml(open.clockIn)}</strong>
          <span class="muted">${escapeHtml(open.date)}${where}</span></span>
        <div class="row" style="gap:8px">
          ${forgottenBtn}
          <button type="button" id="clockOutBtn" class="btn btn-primary">Clock out</button>
        </div>
      </div>`;
    host.querySelector('#clockOutBtn').onclick = () => doClockOut(state, open);
    wireForgotten();
    return;
  }

  host.innerHTML = `
    <h3 class="card-title">Clock</h3>
    <div class="row" style="justify-content:space-between;align-items:center">
      <span class="muted">Not clocked in</span>
      <div class="row" style="gap:8px">
        ${forgottenBtn}
        <button type="button" id="clockInBtn" class="btn btn-primary">Clock in</button>
      </div>
    </div>`;
  host.querySelector('#clockInBtn').onclick = () => doClockIn(state, company);
  wireForgotten();
}

/**
 * Open the entry editor on the segment that has been left clocked in past the
 * forgotten threshold, so the user can fill in the missing clock-out. We do not
 * auto-close it: no end time is guessed, the correction is the user's.
 */
function doFixForgotten(state, forgottenOpen) {
  if (!forgottenOpen) return;
  openEntryModal(forgottenOpen.date, state, { source: 'clock', companyId: forgottenOpen.companyId });
}

async function doClockIn(state, company) {
  // Hard guard: never start a second clock while one is ACTIVE. A prior-day
  // orphan is not active (clockState returns mode 'in'), so clock-in proceeds
  // and the orphan is left for the user to close by editing the entry.
  if (clockState(state.entriesByCompany).mode === 'out') {
    toast('Already clocked in. Clock out first.');
    renderDashboard(state);
    return;
  }
  const cid = String(company.id ?? '');
  await ensureEntriesForCompany(cid);
  const map = state.entriesByCompany?.[cid] || state.entries;
  clockInToday(map, cid);
  if (!await saveEntriesForCompany(cid)) return;
  setSyncIdle();
  toast('Clocked in');
  renderDashboard(state);
}

async function doClockOut(state, open) {
  const cid = String(open.companyId);
  await ensureEntriesForCompany(cid);
  const map = state.entriesByCompany?.[cid] || state.entries;
  const res = clockOut(map, cid);
  if (!res) { renderDashboard(state); return; }
  if (!await saveEntriesForCompany(cid)) return;
  setSyncIdle();
  toast(res.crossedMidnight
    ? 'Clocked out. Shift crossed midnight, split across two days; review the entries.'
    : 'Clocked out');
  renderDashboard(state);
}

export function renderDashboard(state, selectedCompany = selectedDashboardCompany(state)) {
  const company = selectedCompany;
  // Detect a company-tab switch (vs a period re-render that keeps the tab) so
  // the actual-hours year selector can reset to the current year on a switch.
  const companyChanged =
    String(state.ui.ppCompanyId ?? '') !== String(company.id ?? '');
  // Remember which company the landing is showing so the period buttons
  // (which re-render with no explicit company) keep the same tab.
  state.ui.ppCompanyId = company.id ?? null;
  renderCompanyTabs(state, company);
  renderClockControl(state, company);

  const cid = String(company.id ?? '');
  // Time-off types are per-company. Prefer the selected company's set; fall
  // back to state.timeOffTypes (which is the active company's set, and is the
  // SAME array reference held under its id in timeOffByCompany).
  const timeOffTypes = state.timeOffByCompany?.[cid] || state.timeOffTypes;
  // Entries are per-company. Prefer the selected company's set; fall back to
  // state.entries (the active company's set, which is the SAME object held
  // under its id in entriesByCompany).
  const entries = state.entriesByCompany?.[cid] || state.entries;
  const pp = getPayPeriodFor(state.ui.ppMode, state.ui.ppOtherDate, company);
  document.getElementById('ppRange').textContent =
    `${formatLong(pp.start)} — ${formatLong(pp.end)}`;
  document.getElementById('ppOtherPicker').style.display =
    state.ui.ppMode === 'other' ? 'block' : 'none';
  // Keep the picker in step with where the user actually is, so arrowing into
  // an arbitrary period and then opening Other does not show a stale date.
  const otherInput = document.getElementById('ppOtherDate');
  if (otherInput && state.ui.ppOtherDate) otherInput.value = state.ui.ppOtherDate;

  const inPP = Object.values(entries)
    .filter(e => e.date >= pp.start && e.date <= pp.end);
  // OT threshold is per-company now. Fall back to 40 only when missing
  // (null/undefined/NaN); a deliberately stored value, including 0, is kept.
  const otThreshold = Number.isFinite(company.otThreshold) ? company.otThreshold : 40;

  // Week breakdown. The legacy module gave us pre-labeled chunks; the new
  // module returns raw {start, end} so we relabel here to keep the UI
  // identical: a single chunk reads "Period", otherwise "Week N".
  // Pool coverage for THIS company, computed once from the engine and shared by
  // every pay surface here plus the balances tab, so they cannot drift. A pool
  // time-off day pays only when the engine marks it covered (see core/coverage).
  const pools = computeCompanyPools({
    company, timeOffTypes, entries, settings: state.settings,
    companies: state.companies, asOf: fmtDate(new Date()),
  });
  const coverage = coverageFromPools(pools);

  const wkContainer = document.getElementById('weekBreakdown');
  wkContainer.innerHTML = '';
  const weekStartDow = company.weekStartDow ?? 1;
  const rawWeeks = splitPayPeriodIntoWeeks(pp.start, pp.end, weekStartDow);
  const weeks = rawWeeks.length === 1
    ? [{ ...rawWeeks[0], label: 'Period' }]
    : rawWeeks.map((w, i) => ({ ...w, label: 'Week ' + (i + 1) }));
  for (const w of weeks) {
    wkContainer.appendChild(renderWeekCard(w, state, company, timeOffTypes, entries, coverage));
  }

  // Totals. Mirrors the per-week card buckets so they reconcile:
  //   - HOLIDAY day: workedH counts toward Regular/OT; additive bonus
  //     (paidH - workedH) counts toward Holiday.
  //   - Non-HOLIDAY time-off: paidH counts toward Time off.
  //   - Worked-only day: workedH counts toward Regular/OT.
  // Total is the sum across all buckets — equivalent to summing
  // computeHoursPaid over the period.
  let ppRegular = 0;
  let ppOT = 0;
  let ppHoliday = 0;
  let ppTimeOff = 0;

  for (const e of inPP) {
    if (e.timeOff === 'HOLIDAY') {
      ppHoliday += computeHoursBenefit(e, state.settings, timeOffTypes, state.companies);
    } else if (e.timeOff) {
      // Only the BENEFIT portion belongs here. The worked hours of this day
      // are already counted by the OT windows below, which sum
      // computeHoursWorked across every entry including time-off days. Adding
      // the full paid amount counted them twice and inflated the period total.
      ppTimeOff += benefitHoursWithCoverage(e, state.settings, timeOffTypes, state.companies, coverage);
    }
  }

  // Regular vs OT per OT WINDOW, computed on WORKED hours only. Holiday and
  // PTO/SICK do not push the worked total over the OT threshold. The window
  // size follows the company's otPeriod:
  //   - weekly:   one window per split week (as before).
  //   - biweekly: consecutive split weeks paired into 2-week blocks; a
  //               leftover single week is its own block.
  //   - semimonthly: half-month windows split at semiSecondDay (default 16),
  //               keyed by YYYY-MM plus which half.
  //   - monthly:  entries grouped by calendar month (YYYY-MM).
  const otPeriod = company.otPeriod || 'weekly';
  let otWindowGroups;
  if (otPeriod === 'biweekly') {
    otWindowGroups = [];
    for (let i = 0; i < weeks.length; i += 2) {
      const start = weeks[i].start;
      const end = (weeks[i + 1] || weeks[i]).end;
      otWindowGroups.push(inPP.filter(e => e.date >= start && e.date <= end));
    }
  } else if (otPeriod === 'semimonthly') {
    const splitDay = Number.isFinite(company.semiSecondDay) ? company.semiSecondDay : 16;
    const byHalf = new Map();
    for (const e of inPP) {
      const dom = parseInt(e.date.slice(8, 10), 10);
      const key = e.date.slice(0, 7) + (dom < splitDay ? '-A' : '-B');
      if (!byHalf.has(key)) byHalf.set(key, []);
      byHalf.get(key).push(e);
    }
    otWindowGroups = [...byHalf.values()];
  } else if (otPeriod === 'monthly') {
    const byMonth = new Map();
    for (const e of inPP) {
      const key = e.date.slice(0, 7);
      if (!byMonth.has(key)) byMonth.set(key, []);
      byMonth.get(key).push(e);
    }
    otWindowGroups = [...byMonth.values()];
  } else {
    otWindowGroups = weeks.map(w => inPP.filter(e => e.date >= w.start && e.date <= w.end));
  }

  for (const grp of otWindowGroups) {
    const windowWorked = grp.reduce((s, e) => s + computeHoursWorked(e, state.settings, state.companies), 0);
    ppRegular += Math.min(windowWorked, otThreshold);
    ppOT += Math.max(0, windowWorked - otThreshold);
  }

  const ppTotal = ppRegular + ppOT + ppHoliday + ppTimeOff;

  document.getElementById('ppTotal').textContent = ppTotal.toFixed(2);
  document.getElementById('ppRegular').textContent = ppRegular.toFixed(2);
  document.getElementById('ppOT').textContent = ppOT.toFixed(2);
  document.getElementById('ppTimeOff').textContent = ppTimeOff.toFixed(2);
  // Holiday hours for the current period, alongside the inclusive Time off.
  document.getElementById('ppHoliday').textContent = ppHoliday.toFixed(2);

  // Annual block: a single year selector drives three read-only tiles, scoped
  // to THIS company. On a company switch reset to the current year; period
  // re-renders keep the chosen year.
  const curYear = new Date().getFullYear();
  if (companyChanged || !state.ui.ppActualYear) state.ui.ppActualYear = curYear;
  const yearSel = document.getElementById('ppAnnualYear');
  if (yearSel) {
    const years = new Set();
    for (const e of Object.values(entries)) years.add(e.date.slice(0, 4));
    years.add(String(curYear));
    const sorted = [...years].sort().reverse();
    yearSel.innerHTML = sorted.map(y => `<option value="${y}">${y}</option>`).join('');
    // Clamp the remembered year to one this company actually has.
    if (!sorted.includes(String(state.ui.ppActualYear))) state.ui.ppActualYear = curYear;
    yearSel.value = String(state.ui.ppActualYear);
    // Year change recomputes the block only, leaving the rest of the dashboard.
    yearSel.onchange = () => {
      state.ui.ppActualYear = +yearSel.value;
      renderAnnualBlock(state, entries, timeOffTypes, coverage);
    };
  }
  renderAnnualBlock(state, entries, timeOffTypes, coverage);

  renderBalances(state, timeOffTypes, entries, pools);
}

/**
 * Compute and render the Annual block for the selected company's entries and
 * the year held in state.ui.ppActualYear. Window is Jan 1 through today for the
 * current year, or the full calendar year for a prior year. Three tiles:
 *   - Actual hours:   exact UNROUNDED worked hours (computeHoursWorked, round=false)
 *   - Paid time off:  Holiday additive bonus + PTO/Sick paid, excluding unpaid
 *   - Total paid:     ROUNDED worked hours (pay basis) + the paid time off
 * Read-only. Touches only the block, not the dashboard.
 */
function renderAnnualBlock(state, entries, timeOffTypes, coverage) {
  const now = new Date();
  const curYear = now.getFullYear();
  const year = +state.ui.ppActualYear || curYear;
  const isCurrent = year === curYear;
  const pad = n => String(n).padStart(2, '0');
  const start = `${year}-01-01`;
  const end = isCurrent
    ? `${curYear}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    : `${year}-12-31`;

  let actual = 0;        // exact, unrounded worked
  let roundedWorked = 0; // pay-basis worked
  let paidTimeOff = 0;   // holiday bonus + pto/sick paid, excluding unpaid
  for (const e of Object.values(entries)) {
    if (e.date < start || e.date > end) continue;
    actual += computeHoursWorked(e, state.settings, state.companies, false);
    roundedWorked += computeHoursWorked(e, state.settings, state.companies);
    if (e.timeOff === 'HOLIDAY') {
      paidTimeOff += computeHoursBenefit(e, state.settings, timeOffTypes, state.companies);
    } else if (e.timeOff) {
      const t = Array.isArray(timeOffTypes) ? timeOffTypes.find(x => x.code === e.timeOff) : null;
      if (!(t && t.unpaid)) {
        // Benefit only: roundedWorked above already includes this day's worked
        // hours, so the full paid amount would double count them in
        // annTotalPaid (roundedWorked + paidTimeOff).
        paidTimeOff += benefitHoursWithCoverage(e, state.settings, timeOffTypes, state.companies, coverage);
      }
    }
  }

  document.getElementById('annActual').textContent = formatHours(actual);
  document.getElementById('annPaidTimeOff').textContent = formatHours(paidTimeOff);
  document.getElementById('annTotalPaid').textContent = formatHours(roundedWorked + paidTimeOff);
  const labelEl = document.getElementById('annActualLabel');
  if (labelEl) labelEl.textContent = isCurrent ? 'Actual hours (YTD)' : `Actual hours ${year}`;
}

function renderWeekCard(week, state, company, timeOffTypes, entriesMap, coverage) {
  const card = document.createElement('div');
  card.className = 'card week-card';

  const entries = Object.values(entriesMap)
    .filter(e => e.date >= week.start && e.date <= week.end)
    .sort((a, b) => a.date.localeCompare(b.date));

  // Build full week (including empty days)
  const days = [];
  let d = week.start;
  while (d <= week.end) {
    const found = entries.find(e => e.date === d);
    days.push(found || { date: d, empty: true });
    d = addDays(d, 1);
  }

  let worked = 0;
  let holiday = 0;
  let timeOff = 0;
  let html = `<div class="week-head"><h3>${week.label} ·
    <span class="muted">${formatLong(week.start)}</span></h3></div>`;
  html += '<table><thead><tr><th>Day</th><th>In</th><th>Out</th>'
    + '<th class="num">Hrs</th><th>Off</th></tr></thead><tbody>';

  for (const dd of days) {
    const workedH = dd.empty ? 0 : computeHoursWorked(dd, state.settings, state.companies);
    const paidH = dd.empty ? 0 : paidHoursWithCoverage(dd, state.settings, timeOffTypes, state.companies, coverage);
    if (dd.timeOff === 'HOLIDAY') {
      worked += workedH;
      holiday += computeHoursBenefit(dd, state.settings, timeOffTypes, state.companies);
    } else if (dd.timeOff) {
      // Hours clocked on a PTO/Sick day are worked hours like any other, so
      // they feed the week's Regular/OT split. Only the benefit lands in the
      // Time off bucket. Previously workedH was dropped here entirely, so
      // working 2 hours before taking PTO left those hours out of the OT
      // calculation while the full paid amount sat under Time off.
      worked += workedH;
      timeOff += paidH - workedH;
    } else {
      worked += workedH;
    }
    const pill = dd.timeOff
      ? `<span class="pill pill-${escapeHtml(dd.timeOff.toLowerCase())}">${escapeHtml(dd.timeOff)}</span>`
      : '';
    const segs = dd.empty ? [] : entrySegments(dd);
    const firstIn = segs.length ? (segs[0].clockIn || '') : '';
    const lastOut = segs.length ? (segs[segs.length - 1].clockOut || '') : '';
    const segBadge = segs.length > 1 ? ` <span class="badge">${segs.length}×</span>` : '';

    // On a day that is part worked and part time off, the paid figure alone
    // looks wrong against the clock times in the same row: 06:58 to 08:58
    // paying 10.00 reads as an error until you know 8 of it is the time-off
    // benefit. Spell the split out, but only when both parts are non-zero, so
    // ordinary days and whole-day bookings stay a single clean number.
    const benefitH = paidH - workedH;
    const splitNote = (dd.timeOff && workedH > 0 && benefitH > 0)
      ? `<div class="hrs-split">${workedH.toFixed(2)} worked + ${benefitH.toFixed(2)} ${escapeHtml(dd.timeOff)}</div>`
      : '';
    html += `<tr style="cursor:pointer" data-date="${dd.date}">
      <td>${dayShort(dd.date)} ${dd.date.slice(8, 10)}</td>
      <td>${firstIn}${segBadge}</td>
      <td>${lastOut}</td>
      <td class="num">${paidH > 0 ? paidH.toFixed(2) : '—'}${splitNote}</td>
      <td>${pill}</td>
    </tr>`;
  }
  html += '</tbody></table>';

  // The per-week regular/OT split only makes sense when the OT window IS the
  // week (otPeriod weekly). For any other window (biweekly/semimonthly/
  // monthly) the window does not align to a single week, so we can't split it
  // here; show worked hours only and let the pay-period total carry OT.
  const otPeriod = company.otPeriod || 'weekly';
  let breakdownHtml;
  if (otPeriod === 'weekly') {
    const otThreshold = Number.isFinite(company.otThreshold) ? company.otThreshold : 40;
    const ot = Math.max(0, worked - otThreshold);
    const reg = Math.min(worked, otThreshold);
    breakdownHtml = `<span>Regular: <strong>${reg.toFixed(2)}</strong></span>`
      + (ot > 0 ? `<span>OT: <strong style="color:var(--success)">${ot.toFixed(2)}</strong></span>` : '');
  } else {
    breakdownHtml = `<span>Worked: <strong>${worked.toFixed(2)}</strong></span>`;
  }
  html += `<div class="week-totals">
    <span>Total: <strong>${(worked + holiday + timeOff).toFixed(2)}</strong></span>
    ${breakdownHtml}
    ${holiday > 0 ? `<span>Holiday: <strong>${holiday.toFixed(2)}</strong></span>` : ''}
    ${timeOff > 0 ? `<span>Time off: <strong>${timeOff.toFixed(2)}</strong></span>` : ''}
  </div>`;

  card.innerHTML = html;
  card.querySelectorAll('tr[data-date]').forEach(tr => {
    tr.onclick = () => openEntryModal(tr.dataset.date, state, { source: 'payperiod', companyId: company.id });
  });
  return card;
}

// Day figures that may be fractional (available, used) show a clean integer
// when whole and one decimal only when fractional, so a half-day draw is
// visible (e.g. 10.5) without printing "11.0" for whole values.
function dayNum(d) {
  return Number.isInteger(d) ? d : +d.toFixed(1);
}
function formatDays(d) {
  return String(dayNum(d));
}

// Segment colours for a shared pool, assigned by position in the group so the
// owner always leads. Deliberately excludes --danger, which the track reserves
// for the near/over-pool state: a type coloured red would be indistinguishable
// from a warning.
const POOL_SEG_COLORS = ['--primary', '--purple', '--success', '--warn'];

function renderBalances(state, timeOffTypes = state.timeOffTypes, entriesMap = state.entries, pools = []) {
  const container = document.getElementById('balancesList');
  const entries = Object.values(entriesMap);
  let html = '';

  // Pool results are pre-computed once per company (core/coverage), so the
  // balances rows and the pay calc read identical coverage.
  const poolByCode = {};
  for (const p of pools) poolByCode[p.owner.code] = p;

  for (const t of timeOffTypes) {
    if (!t.countsAgainstPool) {
      const usedDays = countDaysForCode(entries, t.code, 'all');
      // Hours figure per type:
      //   - Unpaid: an unpaid day is neither worked nor paid, so it carries no
      //     hours here. Show the day count only.
      //   - Holiday (additive): the flat per-day benefit, worked-on-holiday
      //     flowing to worked, not here. Reuse the dashboard's benefit sum so
      //     the two views cannot drift.
      //   - Anything else paid: total paid hours.
      let hoursLabel = '';
      if (!t.unpaid) {
        const usedHours = t.additive
          ? sumBenefitForCode(entries, t.code, 'all', state.settings, timeOffTypes, state.companies)
          : sumHoursForCode(entries, t.code, 'all', state.settings, timeOffTypes, state.companies);
        hoursLabel = ` · ${usedHours.toFixed(1)} h`;
      }
      html += `<div style="margin-bottom:12px">
        <div class="row" style="justify-content:space-between">
          <strong>${escapeHtml(t.label)}</strong>
          <span class="muted">${usedDays} day${usedDays === 1 ? '' : 's'}${hoursLabel}</span>
        </div>
        <div class="help">No pool tracked</div>
      </div>`;
      continue;
    }
    if (t.sharedPoolWith) continue;

    // Pool owner: read the pre-computed engine result (core/coverage) so the
    // displayed balance matches exactly what the pay calc now pays.
    const p = poolByCode[t.code];
    if (!p) continue;
    const r = p.result;
    const sharedTypes = p.sharedTypes;
    const group = p.group;
    const hpd = r.hoursPerDay || t.hoursPerDay || 8;

    // Current-cycle scoped figures (core/accrual). Pool = capacity drawn against
    // as of today (this year's earned + carried-in); used = past reserved;
    // reserved = future-booked; available = pool - used - reserved.
    const poolHours = r.currentCyclePoolHours;
    const usedHours = r.currentCycleUsedHours;
    const reservedHours = r.currentCycleReservedHours;
    const availableHours = r.currentCycleAvailableHours;

    // pool and reserved floor to whole days for display. available and used
    // show fractional days (one decimal) so a half-day draw is visible. In
    // every case the hours shown are derived back from the displayed day figure
    // so the days and hours never disagree on screen (e.g. 10.5 days = 84 h).
    const poolDays = hpd > 0 ? Math.floor(poolHours / hpd) : 0;
    const reservedDays = hpd > 0 ? Math.floor(reservedHours / hpd) : 0;
    const usedDaysFrac = hpd > 0 ? usedHours / hpd : 0;
    const availableDaysFrac = hpd > 0 ? availableHours / hpd : 0;

    const poolHoursDisplay = poolDays * hpd;
    const reservedHoursDisplay = reservedDays * hpd;
    const usedHoursDisplay = dayNum(usedDaysFrac) * hpd;
    const availableHoursDisplay = dayNum(availableDaysFrac) * hpd;

    const consumed = usedHours + reservedHours;
    const ratio = poolHours > 0 ? consumed / poolHours : 0;

    // Split the bar by the type that drew each hour, so a shared pool shows
    // what actually consumed it rather than one undifferentiated block. The
    // engine reports draws per booking, so group those by code over the
    // current cycle. Cycle end is the NEXT cycle's start, hence exclusive.
    const cycleStart = r.currentCycle ? r.currentCycle.start : null;
    const cycleEnd = r.currentCycle ? r.currentCycle.end : null;
    const drawnByCode = new Map();
    for (const o of (r.overdraw || [])) {
      if (cycleStart && o.date < cycleStart) continue;
      if (cycleEnd && o.date >= cycleEnd) continue;
      drawnByCode.set(o.code, (drawnByCode.get(o.code) || 0) + (o.reservedHours || 0));
    }

    // One segment per member type, in group order so the owner leads. Widths
    // are a fraction of the pool; .progress clips any overflow, and the
    // over-pool hours are spelled out in the help line below rather than
    // squeezed into a bar that only goes to 100%.
    const segHtml = group.map((bt, i) => {
      const h = drawnByCode.get(bt.code) || 0;
      if (h <= 0) return '';
      const w = poolHours > 0 ? (h / poolHours) * 100 : 0;
      return `<div class="progress-seg" style="width:${w}%;background:var(${POOL_SEG_COLORS[i % POOL_SEG_COLORS.length]})"
        title="${escapeHtml(bt.label)}: ${h.toFixed(1)} h"></div>`;
    }).join('');

    // Colour now carries type, not severity, so the near-limit warning moves to
    // the track itself. Without this, splitting the bar would have quietly
    // dropped the only at-a-glance signal that the pool is nearly gone.
    const trackClass = ratio >= 1 ? ' progress-over' : ratio >= 0.9 ? ' progress-near' : '';

    const sharedLabel = sharedTypes.length
      ? ' + ' + sharedTypes.map(x => escapeHtml(x.label)).join(' + ') + ' (shared)'
      : '';

    // Pool label shows the carry split only when something carried over.
    const poolLabel = r.currentCycleCarriedInHours > 0
      ? `pool: ${poolDays} days (${poolHoursDisplay} h) = ${Math.floor(r.currentCycleEarnedHours / hpd)} this year + ${Math.floor(r.currentCycleCarriedInHours / hpd)} carried`
      : `pool: ${poolDays} days (${poolHoursDisplay} h)`;

    html += `<div style="margin-bottom:16px">
      <div class="row" style="justify-content:space-between;align-items:baseline">
        <strong>${escapeHtml(t.label)}${sharedLabel}</strong>
        <span style="font-variant-numeric: tabular-nums;font-size:13px">
          ${poolLabel}
        </span>
      </div>
      <div class="progress${trackClass}" style="height:8px;display:flex">
        ${segHtml}
      </div>
      <div class="row" style="margin-top:8px;gap:10px;font-size:12px">
        <span style="color:var(--success)"><strong>${formatDays(availableDaysFrac)}</strong> day${dayNum(availableDaysFrac) === 1 ? '' : 's'}
          <span class="muted">available</span>
          <span class="muted">(${availableHoursDisplay} h)</span></span>
        <span><strong>${formatDays(usedDaysFrac)}</strong> days
          <span class="muted">used</span>
          <span class="muted">(${usedHoursDisplay} h)</span></span>
        <span style="margin-left:auto;color:var(--warn)"><strong>${reservedDays}</strong> days
          <span style="opacity:0.7">reserved</span>
          <span style="opacity:0.7">(${reservedHoursDisplay} h)</span></span>
      </div>`;

    // Over-pool breakdown: covered days pay; over-pool hours this cycle are
    // unpaid. Shown only when something is over pool (within budget reads as
    // before).
    if (r.currentCycleUnpaidHours > 0) {
      html += `<div class="help" style="margin-top:4px;color:var(--danger)">
        ${usedHoursDisplay} h paid · ${Math.floor(r.currentCycleUnpaidHours / hpd) * hpd} h over pool (unpaid)
      </div>`;
    }

    if (group.length > 1) {
      html += '<div class="help" style="margin-top:6px">';
      // Reports the SAME cycle-scoped draw the bar segments use. It used to
      // show an all-time sum, which disagreed with the bar beside it.
      group.forEach((bt, i) => {
        const u = drawnByCode.get(bt.code) || 0;
        html += `<span class="badge" style="margin-right:6px">`
          + `<span class="seg-swatch" style="background:var(${POOL_SEG_COLORS[i % POOL_SEG_COLORS.length]})"></span>`
          + `${escapeHtml(bt.label)}: ${u.toFixed(1)} h</span>`;
      });
      html += '</div>';
    }
    html += '</div>';
  }

  container.innerHTML = html || '<div class="muted">No time-off pools configured.</div>';
}

/**
 * Point the dashboard at the pay period `dir` steps away from the one on
 * screen. -1 is the previous period, +1 the next.
 *
 * Works by resolving a date just OUTSIDE the current period and letting
 * getPayPeriodForDate place it. That keeps this correct for every frequency
 * (weekly, biweekly, semimonthly, monthly, advanced anchor) with no
 * per-frequency arithmetic here, and no drift from the resolver the rest of
 * the app uses.
 */
function stepPayPeriod(state, dir) {
  const company = selectedDashboardCompany(state);
  if (!company) return;
  const cur = getPayPeriodFor(state.ui.ppMode, state.ui.ppOtherDate, company);
  state.ui.ppOtherDate = dir < 0 ? addDays(cur.start, -1) : addDays(cur.end, 1);

  // Snap the mode back to Current or Last when the landing period is one of
  // those, so the highlighted button keeps telling the truth and stepping home
  // does not leave the Other picker open over a period that has a proper name.
  const target = getPayPeriodFor('other', state.ui.ppOtherDate, company);
  const current = getPayPeriodFor('current', null, company);
  const last = getPayPeriodFor('last', null, company);
  if (target.start === current.start) state.ui.ppMode = 'current';
  else if (target.start === last.start) state.ui.ppMode = 'last';
  else state.ui.ppMode = 'other';

  document.querySelectorAll('.pp-selector button').forEach(x =>
    x.classList.toggle('active', x.dataset.pp === state.ui.ppMode));
  renderDashboard(state);
}

export function wireDashboard(state) {
  document.querySelectorAll('[data-pp-step]').forEach(b => {
    b.onclick = () => stepPayPeriod(state, Number(b.dataset.ppStep));
  });
  document.querySelectorAll('.pp-selector button').forEach(b => {
    b.onclick = () => {
      state.ui.ppMode = b.dataset.pp;
      document.querySelectorAll('.pp-selector button').forEach(x =>
        x.classList.toggle('active', x === b));
      renderDashboard(state);
    };
  });
  document.getElementById('ppOtherDate').onchange = e => {
    state.ui.ppOtherDate = e.target.value;
    renderDashboard(state);
  };
}
