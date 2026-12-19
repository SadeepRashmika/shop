import { toDateObject, getNow } from './timeService';

const toDayKey = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const roundReorderQty = (rawNeeded, isWeighed) => {
  if (rawNeeded <= 0) return 0;
  if (isWeighed) {
    if (rawNeeded >= 50) return Math.ceil(rawNeeded / 10) * 10;
    if (rawNeeded >= 15) return Math.ceil(rawNeeded / 5) * 5;
    return Math.ceil(rawNeeded);
  }
  if (rawNeeded >= 40) return Math.ceil(rawNeeded / 10) * 10;
  if (rawNeeded >= 15) return Math.ceil(rawNeeded / 5) * 5;
  return Math.ceil(rawNeeded);
};

const SINHALA_DAYS = ['ඉරිදා', 'සඳුදා', 'අඟහරුවාදා', 'බදාදා', 'බ්‍රහස්පතින්දා', 'සිකුරාදා', 'සෙනසුරාදා'];

const FIXED_FESTIVALS = [
  { month: 0, day: 1, label: '🎉 අලුත් අවුරුදු දිනය', boost: 1.18 },
  { month: 0, day: 14, label: '🪔 තෛපොංගල් උත්සවය', boost: 1.15 },
  { month: 0, day: 15, label: '🪔 තෛපොංගල් සමය', boost: 1.12 },
  { month: 1, day: 4, label: '🇱🇰 නිදහස් දිනය', boost: 1.1 },
  { month: 3, day: 12, label: '🌞 අවුරුදු සමය', boost: 1.25 },
  { month: 3, day: 13, label: '🌞 සිංහල/දෙමළ අවුරුදු', boost: 1.35 },
  { month: 3, day: 14, label: '🌞 සිංහල/දෙමළ අවුරුදු', boost: 1.3 },
  { month: 4, day: 1, label: '🌸 මැයි දිනය', boost: 1.1 },
  { month: 11, day: 24, label: '🎄 නත්තල් සමය', boost: 1.2 },
  { month: 11, day: 25, label: '🎄 නත්තල් දිනය', boost: 1.25 },
  { month: 11, day: 31, label: '🎆 වසර අවසාන සමය', boost: 1.22 }
];

const getSeasonalContext = (dateObj) => {
  const m = dateObj.getMonth();
  const day = dateObj.getDate();
  const dow = dateObj.getDay();

  const festival = FIXED_FESTIVALS.find(f => f.month === m && f.day === day);
  if (festival) {
    return { factor: festival.boost, eventTag: festival.label, isFestival: true };
  }

  // Month-end / beginning payday retail bump (25th to 3rd)
  if (day >= 25 || day <= 3) {
    return {
      factor: 1.07,
      eventTag: dow === 0 || dow === 6 ? '🛒 සති අන්තය + වැටුප් සමය' : '📅 මාස අග/මුල වැටුප් සමය',
      isFestival: false
    };
  }

  if (dow === 0 || dow === 6) {
    return { factor: 1.0, eventTag: '🛒 සති අන්තය', isFestival: false };
  }

  return { factor: 1.0, eventTag: null, isFestival: false };
};

/**
 * Computes a 14-day actual sales series + 7-day AI sales forecast
 * combining weighted moving average, short-term trend, day-of-week patterns,
 * and Sri Lankan festival/payday seasonality.
 */
export function computeSalesForecast(transactions = [], referenceNow = getNow()) {
  const now = referenceNow instanceof Date ? referenceNow : new Date(referenceNow);
  const dailySalesMap = {};
  const dailyTxnCounts = {};

  transactions.forEach(txn => {
    const dt = toDateObject(txn.timestamp || txn.date);
    if (!dt) return;
    const key = toDayKey(dt);
    dailySalesMap[key] = (dailySalesMap[key] || 0) + (Number(txn.total) || 0);
    dailyTxnCounts[key] = (dailyTxnCounts[key] || 0) + 1;
  });

  // Collect last 45 days for day-of-week & baseline analysis
  const history45 = [];
  for (let i = 44; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const key = toDayKey(d);
    history45.push({
      date: d,
      key,
      dow: d.getDay(),
      sales: dailySalesMap[key] || 0,
      isToday: i === 0
    });
  }

  // Last 14 days for the chart
  const last14 = history45.slice(-14);

  // Use completed prior days for baseline (include today only if it already has >=50% of prior avg)
  const completed14 = last14.slice(0, 13);
  const completedNonZero = completed14.filter(d => d.sales > 0);
  const rawCompletedAvg = completedNonZero.length > 0
    ? completedNonZero.reduce((s, d) => s + d.sales, 0) / completedNonZero.length
    : 0;

  const todayEntry = last14[last14.length - 1];
  const includeToday = todayEntry && todayEntry.sales >= rawCompletedAvg * 0.5 && todayEntry.sales > 0;
  const baselineWindow = includeToday ? last14 : completed14;
  const activeBaselineDays = baselineWindow.filter(d => d.sales > 0);

  // Recent 7 vs previous 7 completed days for trend %
  const recent7 = completed14.slice(-7);
  const prev7 = history45.slice(-21, -14);
  const recent7Active = recent7.filter(d => d.sales > 0);
  const prev7Active = prev7.filter(d => d.sales > 0);

  const recentAvg = recent7Active.length > 0
    ? recent7Active.reduce((s, d) => s + d.sales, 0) / recent7Active.length
    : rawCompletedAvg;
  const prevAvg = prev7Active.length > 0
    ? prev7Active.reduce((s, d) => s + d.sales, 0) / prev7Active.length
    : recentAvg;

  let trendPct = 0;
  if (prevAvg > 0) {
    trendPct = ((recentAvg - prevAvg) / prevAvg) * 100;
  }
  const clampedTrendPct = Math.max(-45, Math.min(45, trendPct));
  const trendDirection = clampedTrendPct > 3 ? 'up' : clampedTrendPct < -3 ? 'down' : 'stable';

  // Weighted base daily revenue (65% recent 7d, 35% 14d average)
  const overallAvg = activeBaselineDays.length > 0
    ? activeBaselineDays.reduce((s, d) => s + d.sales, 0) / activeBaselineDays.length
    : 0;
  const baseDailyRevenue = recentAvg > 0 ? (recentAvg * 0.65 + overallAvg * 0.35) : overallAvg;

  // Learn day-of-week multipliers from up to 45 days of non-zero history
  const dowTotals = Array(7).fill(0);
  const dowCounts = Array(7).fill(0);
  history45.slice(0, -1).forEach(d => {
    if (d.sales > 0) {
      dowTotals[d.dow] += d.sales;
      dowCounts[d.dow] += 1;
    }
  });
  const totalNonZero45 = dowCounts.reduce((a, b) => a + b, 0);
  const globalAvg45 = totalNonZero45 > 0
    ? dowTotals.reduce((a, b) => a + b, 0) / totalNonZero45
    : 0;

  const dowMultipliers = Array(7).fill(1);
  if (globalAvg45 > 0) {
    for (let dow = 0; dow < 7; dow++) {
      if (dowCounts[dow] >= 2) {
        const rawFactor = (dowTotals[dow] / dowCounts[dow]) / globalAvg45;
        // Blend 70% observed DOW factor + 30% neutral 1.0, clamped to [0.78, 1.38]
        dowMultipliers[dow] = Math.max(0.78, Math.min(1.38, rawFactor * 0.7 + 0.3));
      } else if (dow === 0 || dow === 6) {
        dowMultipliers[dow] = 1.08;
      }
    }
  }

  // Weekend vs Weekday comparison
  const weekdayVals = [];
  const weekendVals = [];
  history45.slice(0, -1).forEach(d => {
    if (d.sales <= 0) return;
    if (d.dow === 0 || d.dow === 6) weekendVals.push(d.sales);
    else weekdayVals.push(d.sales);
  });
  const weekdayAvg = weekdayVals.length > 0 ? weekdayVals.reduce((a, b) => a + b, 0) / weekdayVals.length : 0;
  const weekendAvg = weekendVals.length > 0 ? weekendVals.reduce((a, b) => a + b, 0) / weekendVals.length : 0;
  const weekendDiffPct = weekdayAvg > 0 && weekendAvg > 0
    ? Math.round(((weekendAvg - weekdayAvg) / weekdayAvg) * 100)
    : 0;

  // Gentle daily drift factor derived from weekly trend (damped per future day)
  const weeklyDriftFactor = 1 + (clampedTrendPct / 100) * 0.35;

  // Build next 7 forecast days
  const forecastDays = [];
  const upcomingEvents = [];
  for (let offset = 1; offset <= 7; offset++) {
    const fd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    const label = fd.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const dow = fd.getDay();
    const seasonal = getSeasonalContext(fd);
    const stepDrift = Math.pow(weeklyDriftFactor, offset / 7);
    const predicted = baseDailyRevenue > 0
      ? Math.round(baseDailyRevenue * dowMultipliers[dow] * seasonal.factor * stepDrift)
      : 0;

    const entry = {
      name: label,
      dateKey: toDayKey(fd),
      dayNameSinhala: SINHALA_DAYS[dow],
      actualSales: null,
      forecastSales: predicted,
      isForecast: true,
      eventTag: seasonal.eventTag,
      isFestival: seasonal.isFestival
    };
    forecastDays.push(entry);

    if (seasonal.eventTag) {
      upcomingEvents.push({
        label,
        dayNameSinhala: SINHALA_DAYS[dow],
        eventTag: seasonal.eventTag,
        predicted,
        isFestival: seasonal.isFestival
      });
    }
  }

  // Build combined chart data (14 actual + 7 forecast, bridging from last actual point)
  const actualChartPoints = last14.map((d, idx) => {
    const label = d.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const isLast = idx === last14.length - 1;
    return {
      name: label,
      dateKey: d.key,
      dayNameSinhala: SINHALA_DAYS[d.dow],
      actualSales: Math.round(d.sales),
      forecastSales: isLast ? Math.round(d.sales) : null,
      isForecast: false,
      eventTag: getSeasonalContext(d.date).eventTag
    };
  });

  const combinedChartData = [...actualChartPoints, ...forecastDays];
  const next7DaysTotal = forecastDays.reduce((s, d) => s + (d.forecastSales || 0), 0);
  const avgDailyForecast = forecastDays.length > 0 ? next7DaysTotal / forecastDays.length : 0;

  return {
    hasData: activeBaselineDays.length > 0,
    combinedChartData,
    forecastDays,
    next7DaysTotal,
    avgDailyForecast,
    trendPct: Math.round(clampedTrendPct),
    trendDirection,
    weekendDiffPct,
    upcomingEvents
  };
}

/**
 * Predicts days until stockout for each inventory item using weighted 14d/30d sales velocity
 * and generates actionable Sinhala reorder alerts.
 */
export function computeReorderPredictions(itemsList = [], transactions = [], referenceNow = getNow()) {
  const now = referenceNow instanceof Date ? referenceNow : new Date(referenceNow);
  const msPerDay = 24 * 60 * 60 * 1000;
  const nowMs = now.getTime();
  const cutoff30Ms = nowMs - 30 * msPerDay;

  const salesById = {};
  const salesByName = {};
  const itemIdsSet = new Set(itemsList.map(i => i?.id).filter(Boolean));

  const recordSale = (map, key, qty, daysAgo) => {
    if (!key || qty <= 0) return;
    if (!map[key]) {
      map[key] = { sold14: 0, sold30: 0, maxDaysAgo: 0, activeDays: new Set() };
    }
    const bucket = map[key];
    bucket.sold30 += qty;
    if (daysAgo <= 14) bucket.sold14 += qty;
    if (daysAgo > bucket.maxDaysAgo) bucket.maxDaysAgo = daysAgo;
    bucket.activeDays.add(Math.floor(daysAgo));
  };

  transactions.forEach(txn => {
    const dt = toDateObject(txn.timestamp || txn.date);
    if (!dt) return;
    const ms = dt.getTime();
    if (ms < cutoff30Ms || ms > nowMs + msPerDay) return;
    const daysAgo = Math.max(0, (nowMs - ms) / msPerDay);

    (txn.items || []).forEach(line => {
      if (line.isCustom || line.isReload || line.isMilling) return;
      const qty = Number(line.quantity) || 0;
      if (qty <= 0) return;
      if (line.id && itemIdsSet.has(line.id)) {
        recordSale(salesById, line.id, qty, daysAgo);
      } else if (line.name) {
        recordSale(salesByName, line.name.trim().toLowerCase(), qty, daysAgo);
      }
    });
  });

  const predictions = [];
  const byItemId = {};

  itemsList.forEach(item => {
    if (!item || !item.id) return;
    const nameKey = (item.name || '').trim().toLowerCase();
    const stats = salesById[item.id] || (nameKey ? salesByName[nameKey] : null);
    if (!stats || stats.sold30 <= 0) return;

    const window30 = Math.max(7, Math.min(30, Math.ceil(stats.maxDaysAgo || 14)));
    const window14 = Math.min(14, window30);
    const rate30 = stats.sold30 / window30;
    const rate14 = stats.sold14 / window14;
    const dailyVelocity = stats.sold14 > 0 ? (rate14 * 0.65 + rate30 * 0.35) : rate30;

    if (dailyVelocity <= 0) return;

    const stock = Math.max(0, Number(item.stock) || 0);
    const daysRemaining = stock <= 0 ? 0 : Math.floor(stock / dailyVelocity);
    const isWeighed = item.itemType === 'weighed';
    const unitLabel = isWeighed ? 'කිලෝ' : 'ඒකක';
    const unitShort = isWeighed ? 'kg' : 'pcs';

    // Target 14 days of stock cover
    const targetDays = 14;
    const rawNeeded = Math.max(1, dailyVelocity * targetDays - stock);
    const suggestedOrderQty = roundReorderQty(rawNeeded, isWeighed);

    let urgency = 'healthy';
    if (stock <= 0 || daysRemaining <= 3) urgency = 'critical';
    else if (daysRemaining <= 7) urgency = 'warning';
    else if (daysRemaining <= 14) urgency = 'upcoming';

    const message = stock <= 0
      ? `${item.name} තොග අවසන්! ${unitLabel} ${suggestedOrderQty}ක් ඇණවුම් කරන්න`
      : `${item.name} තව දින ${daysRemaining}කින් අවසන් වේ, ${unitLabel} ${suggestedOrderQty}ක් ඇණවුම් කරන්න`;

    const entry = {
      id: item.id,
      itemNo: item.itemNo || null,
      name: item.name,
      category: item.category || '',
      itemType: item.itemType || 'non-weighed',
      isWeighed,
      unitLabel,
      unitShort,
      stock,
      sold14: stats.sold14,
      sold30: stats.sold30,
      dailyVelocity,
      daysRemaining,
      suggestedOrderQty,
      estimatedOrderCost: suggestedOrderQty * (Number(item.purchasePrice) || 0),
      urgency,
      message
    };

    byItemId[item.id] = entry;
    if (urgency !== 'healthy') {
      predictions.push(entry);
    }
  });

  predictions.sort((a, b) => {
    if (a.daysRemaining !== b.daysRemaining) return a.daysRemaining - b.daysRemaining;
    return b.dailyVelocity - a.dailyVelocity;
  });

  return {
    predictions,
    byItemId,
    criticalCount: predictions.filter(p => p.urgency === 'critical').length,
    warningCount: predictions.filter(p => p.urgency === 'warning').length,
    upcomingCount: predictions.filter(p => p.urgency === 'upcoming').length
  };
}

const KNOWN_BRAND_GROUPS = [
  { key: 'brand:munchee', label: 'මන්චි (Munchee)', aliases: ['මන්චි', 'මන්චී', 'මන්වි', 'මන්වී', 'munchee', 'manchi'] },
  { key: 'brand:maliban', label: 'මැලිබන් (Maliban)', aliases: ['මැලිබන්', 'මැලිබං', 'මලිබන්', 'maliban'] },
  { key: 'brand:ritzbury', label: 'රිට්ස්බරි (Ritzbury)', aliases: ['රිට්ස්බරි', 'ritzbury'] },
  { key: 'brand:tiara', label: 'ටියාරා (Tiara)', aliases: ['ටියාරා', 'tiara'] },
  { key: 'brand:little_lion', label: 'ලිට්ල් ලයන්', aliases: ['ලිට්ල් ලයන්', 'little lion'] },
  { key: 'brand:kandos', label: 'කැන්ඩොස් (Kandos)', aliases: ['කැන්ඩොස්', 'kandos'] },
  { key: 'brand:sunlight', label: 'සන්ලයිට් (Sunlight)', aliases: ['සන්ලයිට්', 'sunlight'] },
  { key: 'brand:lifebuoy', label: 'ලයිෆ්බෝයි (Lifebuoy)', aliases: ['ලයිෆ්බෝයි', 'lifebuoy'] },
  { key: 'brand:lux', label: 'ලක්ස් (Lux)', aliases: ['ලක්ස්', 'lux'] },
  { key: 'brand:dettol', label: 'ඩෙටෝල් (Dettol)', aliases: ['ඩෙටෝල්', 'dettol'] },
  { key: 'brand:anchor', label: 'ඇන්කර් (Anchor)', aliases: ['ඇන්කර්', 'anchor'] },
  { key: 'brand:ratthi', label: 'රත්ති (Ratthi)', aliases: ['රත්ති', 'ratthi'] },
  { key: 'brand:milo', label: 'මයිලෝ (Milo)', aliases: ['මයිලෝ', 'milo'] },
  { key: 'brand:nescafe', label: 'නෙස්කැෆේ (Nescafe)', aliases: ['නෙස්කැෆේ', 'nescafe'] },
  { key: 'brand:prima', label: 'ප්‍රීමා (Prima)', aliases: ['ප්‍රීමා', 'prima'] },
  { key: 'brand:maggi', label: 'මැගී (Maggi)', aliases: ['මැගී', 'maggi'] }
];

const getFirstMeaningfulWord = (name) => {
  const words = (name || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  const first = words[0].replace(/[()[\],.:-]+/g, '');
  if (first.length < 2 || /^\d+(?:g|kg|ml|l)?$/i.test(first)) return '';
  return first;
};

/**
 * Extracts clickable brand / sub-type filter groups from a list of items or predictions.
 */
export function extractBrandGroups(list = []) {
  const groups = [];
  const coveredIds = new Set();

  KNOWN_BRAND_GROUPS.forEach(brand => {
    const matches = list.filter(item => {
      const lower = (item.name || '').toLowerCase();
      return brand.aliases.some(alias => lower.includes(alias));
    });
    if (matches.length > 0) {
      matches.forEach(m => coveredIds.add(m.id || m.name));
      groups.push({
        key: brand.key,
        label: brand.label,
        aliases: brand.aliases,
        count: matches.length
      });
    }
  });

  // Auto-detect repeated leading words not already grouped under a known brand
  const wordBuckets = {};
  list.forEach(item => {
    if (coveredIds.has(item.id || item.name)) return;
    const first = getFirstMeaningfulWord(item.name);
    if (!first) return;
    const norm = first.toLowerCase();
    if (!wordBuckets[norm]) {
      wordBuckets[norm] = { label: first, count: 0 };
    }
    wordBuckets[norm].count += 1;
  });

  Object.entries(wordBuckets).forEach(([norm, info]) => {
    if (info.count >= 2) {
      groups.push({
        key: `word:${norm}`,
        label: info.label,
        aliases: [norm],
        count: info.count
      });
    }
  });

  groups.sort((a, b) => b.count - a.count);
  return groups;
}

/**
 * Checks whether an item/prediction matches the selected brandKey or text query.
 */
export function matchesBrandOrQuery(item, brandKey, queryText = '', brandGroups = []) {
  const nameLower = (item?.name || '').toLowerCase();
  const catLower = (item?.category || '').toLowerCase();
  const noStr = item?.itemNo !== undefined && item?.itemNo !== null ? String(item.itemNo) : '';

  if (brandKey && brandKey !== 'all') {
    const group = brandGroups.find(g => g.key === brandKey);
    if (group) {
      const hit = group.aliases.some(alias => nameLower.includes(alias.toLowerCase()));
      if (!hit) return false;
    } else if (brandKey.startsWith('word:')) {
      const w = brandKey.slice(5);
      if (!nameLower.includes(w)) return false;
    }
  }

  const q = (queryText || '').trim().toLowerCase();
  if (q) {
    const isExplicitItemNo = /^(?:#|itm|item|no\.?\s*)\d+$/i.test(q);
    const isShortDigits = /^\d{1,4}$/.test(q);
    const cleanNoQ = q.replace(/^(?:#|itm|item|no\.?\s*)/i, '').trim();

    if (isExplicitItemNo || isShortDigits) {
      return noStr !== '' && noStr === cleanNoQ;
    }

    // Allow Sinhala Munchee/Maliban typo-friendly matching in search too
    const knownHit = KNOWN_BRAND_GROUPS.find(b => b.aliases.some(a => a === q || q.includes(a)));
    const qMatch = nameLower.includes(q) ||
      catLower.includes(q) ||
      (noStr && cleanNoQ && noStr === cleanNoQ) ||
      (knownHit && knownHit.aliases.some(a => nameLower.includes(a)));
    if (!qMatch) return false;
  }

  return true;
}

const getRecordData = (rec) => (rec && typeof rec.data === 'function' ? rec.data() : rec) || {};

const getCreditAmountValue = (h) => {
  const billTot = Number(h.total) || 0;
  const upfront = Number(h.paidAmount !== undefined ? h.paidAmount : (h.tenderedAmount || 0));
  if (h.creditAmount !== undefined && h.creditAmount !== null) {
    return Math.floor(Number(h.creditAmount));
  }
  if (h.paymentMethod === 'credit') {
    return upfront > 0 ? Math.floor(Math.max(0, billTot - upfront)) : Math.floor(billTot || Number(h.amount) || 0);
  }
  return Math.floor(Number(h.amount || h.total || 0));
};

/**
 * Analyzes each debtor's historical credit and payment records using FIFO settlement
 * tracking to calculate average days to pay, repayment reliability, overdue days,
 * and a 0-100 Risk Score ('low' | 'medium' | 'high' | 'new').
 */
export function computeDebtorRiskProfiles(
  debtors = [],
  payRecords = [],
  creditTxnRecords = [],
  reloadRecords = [],
  referenceNow = getNow(),
  options = {}
) {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const nowMs = (referenceNow instanceof Date ? referenceNow : new Date(referenceNow)).getTime();
  const payFetchOk = options.payFetchOk !== false;

  const paymentsById = {};
  const paymentsByName = {};
  const creditsById = {};
  const creditsByName = {};
  const txnBillNumbersByDebtor = {};

  const pushTo = (map, key, item) => {
    if (!key) return;
    if (!map[key]) map[key] = [];
    map[key].push(item);
  };

  payRecords.forEach(raw => {
    const d = getRecordData(raw);
    const debtorId = d.debtorId;
    const debtorName = (d.debtorName || '').trim().toLowerCase();
    const dt = toDateObject(d.timestamp || d.date || d.createdAt || d.paymentDate);
    const tsMs = dt ? dt.getTime() : 0;
    const amount = Math.floor(Number(d.amount || d.total || 0));

    if (!tsMs || amount <= 0) return;
    if (d.type === 'payment') {
      if (debtorId) pushTo(paymentsById, debtorId, { tsMs, amount });
      else if (debtorName) pushTo(paymentsByName, debtorName, { tsMs, amount });
    } else if (d.type === 'loan' || d.type === 'opening') {
      if (debtorId) pushTo(creditsById, debtorId, { tsMs, amount });
      else if (debtorName) pushTo(creditsByName, debtorName, { tsMs, amount });
    }
  });

  creditTxnRecords.forEach(raw => {
    const d = getRecordData(raw);
    if (d.paymentMethod !== 'credit') return;
    const debtorId = d.debtorId;
    const debtorName = (d.debtorName || '').trim().toLowerCase();
    const dt = toDateObject(d.timestamp || d.date || d.createdAt);
    const tsMs = dt ? dt.getTime() : 0;
    const amount = getCreditAmountValue(d);

    if (d.billNumber) {
      const bKey = debtorId || debtorName;
      if (bKey) {
        if (!txnBillNumbersByDebtor[bKey]) txnBillNumbersByDebtor[bKey] = new Set();
        txnBillNumbersByDebtor[bKey].add(d.billNumber);
      }
    }
    if (!tsMs || amount <= 0) return;
    if (debtorId) pushTo(creditsById, debtorId, { tsMs, amount });
    else if (debtorName) pushTo(creditsByName, debtorName, { tsMs, amount });
  });

  reloadRecords.forEach(raw => {
    const d = getRecordData(raw);
    if (d.paymentMethod !== 'credit') return;
    const debtorId = d.debtorId;
    const debtorName = (d.debtorName || '').trim().toLowerCase();
    const bKey = debtorId || debtorName;
    if (d.billNumber && bKey && txnBillNumbersByDebtor[bKey]?.has(d.billNumber)) return;

    const dt = toDateObject(d.timestamp || d.date || d.createdAt);
    const tsMs = dt ? dt.getTime() : 0;
    const amount = getCreditAmountValue(d);
    if (!tsMs || amount <= 0) return;
    if (debtorId) pushTo(creditsById, debtorId, { tsMs, amount });
    else if (debtorName) pushTo(creditsByName, debtorName, { tsMs, amount });
  });

  const profiles = {};

  debtors.forEach(debtor => {
    const debtorNameClean = (debtor.name || '').trim().toLowerCase();
    const payments = [
      ...(paymentsById[debtor.id] || []),
      ...(debtorNameClean ? (paymentsByName[debtorNameClean] || []) : [])
    ].sort((a, b) => a.tsMs - b.tsMs);

    const credits = [
      ...(creditsById[debtor.id] || []),
      ...(debtorNameClean ? (creditsByName[debtorNameClean] || []) : [])
    ].sort((a, b) => a.tsMs - b.tsMs);

    const maxPayFromRec = payments.reduce((mx, p) => (p.tsMs > mx ? p.tsMs : mx), 0);
    const fallbackLastPay = toDateObject(debtor.lastPaymentDate)?.getTime() || 0;
    const lastPay = payFetchOk ? maxPayFromRec : Math.max(maxPayFromRec, fallbackLastPay);

    const maxCreditFromRec = credits.reduce((mx, c) => (c.tsMs > mx ? c.tsMs : mx), 0);
    const lastAct = Math.max(maxCreditFromRec, toDateObject(debtor.lastCreditDate)?.getTime() || 0);

    const createdMs = toDateObject(debtor.createdAt)?.getTime() || 0;
    const idMatch = debtor.id?.match(/^debtor_(\d{10,13})/);
    const idCreatedMs = idMatch ? Number(idMatch[1]) : 0;
    const effectiveCreatedMs = createdMs > 0 ? createdMs : idCreatedMs;

    const totalPayments = payments.reduce((sum, p) => sum + p.amount, 0);
    const totalRecordedCredits = credits.reduce((sum, c) => sum + c.amount, 0);
    const currentOwed = Math.max(0, Number(debtor.totalOwed) || 0);

    // Account for legacy/opening unrecorded balance
    const allCredits = [...credits];
    if (currentOwed + totalPayments > totalRecordedCredits + 1 && effectiveCreatedMs > 0) {
      allCredits.unshift({
        tsMs: effectiveCreatedMs,
        amount: (currentOwed + totalPayments) - totalRecordedCredits
      });
      allCredits.sort((a, b) => a.tsMs - b.tsMs);
    }

    // FIFO simulation for settlement duration and oldest unpaid credit
    const openQueue = allCredits.map(c => ({ tsMs: c.tsMs, rem: c.amount }));
    let queueIdx = 0;
    let weightedDaysSum = 0;
    let settledAmtSum = 0;

    payments.forEach(p => {
      let payRem = p.amount;
      while (payRem > 0.5 && queueIdx < openQueue.length) {
        const cur = openQueue[queueIdx];
        if (cur.rem <= 0.5) {
          queueIdx += 1;
          continue;
        }
        const applied = Math.min(payRem, cur.rem);
        if (p.tsMs >= cur.tsMs - DAY_MS) {
          const cycleDays = Math.max(1, (p.tsMs - cur.tsMs) / DAY_MS);
          weightedDaysSum += applied * cycleDays;
          settledAmtSum += applied;
        }
        cur.rem -= applied;
        payRem -= applied;
        if (cur.rem <= 0.5) queueIdx += 1;
      }
    });

    let oldestUnpaidCreditMs = -1;
    for (let i = queueIdx; i < openQueue.length; i++) {
      if (openQueue[i].rem > 0.5) {
        oldestUnpaidCreditMs = openQueue[i].tsMs;
        break;
      }
    }

    let avgDaysToPay = null;
    if (settledAmtSum > 0) {
      avgDaysToPay = Math.max(1, Math.round(weightedDaysSum / settledAmtSum));
    } else if (payments.length > 0 && effectiveCreatedMs > 0) {
      // Legacy fallback if payments existed before credit logs
      const firstPayDiff = Math.max(1, Math.round((payments[0].tsMs - effectiveCreatedMs) / DAY_MS));
      if (firstPayDiff <= 365) avgDaysToPay = firstPayDiff;
    }

    let currentIdleDays = 0;
    if (currentOwed > 0) {
      let refDate = 0;
      if (lastPay > 0) {
        refDate = (oldestUnpaidCreditMs > 0 && oldestUnpaidCreditMs > lastPay) ? oldestUnpaidCreditMs : lastPay;
      } else if (oldestUnpaidCreditMs > 0) {
        refDate = oldestUnpaidCreditMs;
      } else {
        refDate = effectiveCreatedMs;
      }
      currentIdleDays = refDate > 0 ? Math.max(0, Math.floor((nowMs - refDate) / DAY_MS)) : 999;
    }

    const totalEverBorrowed = Math.max(totalRecordedCredits, totalPayments + currentOwed);
    const repaymentRate = totalEverBorrowed > 0
      ? Math.min(100, Math.round((totalPayments / totalEverBorrowed) * 100))
      : 100;

    let riskScore = 0;
    let riskLevel = 'new';
    let riskLabel = 'නව ගිණුම';
    let shortBadge = 'නව';
    let summaryText = 'තවම ගෙවීම් රටාවක් නැත';
    let predictionHint = null;

    if (payments.length === 0 && currentOwed === 0 && allCredits.length === 0) {
      riskLevel = 'new';
      riskScore = 0;
      riskLabel = 'ගනුදෙනු නැත';
      shortBadge = 'ගනුදෙනු නැත';
      summaryText = 'තවම ණය ගනුදෙනු සිදු කර නැත';
    } else if (payments.length === 0 && currentOwed > 0) {
      if (currentIdleDays >= 30) {
        riskScore = currentIdleDays >= 60 ? 95 : 88;
        riskLevel = 'high';
        riskLabel = 'High Risk';
        shortBadge = 'High Risk';
        summaryText = currentIdleDays >= 999
          ? 'කිසිදා ගෙවා නැත — මාසෙකට වඩා ප්‍රමාද වීමේ අවදානම වැඩියි (High Risk)'
          : `දින ${currentIdleDays}ක් ගෙවා නැත — මාසෙකට වඩා ප්‍රමාද වීමේ අවදානම වැඩියි (High Risk)`;
      } else if (currentIdleDays >= 18) {
        riskScore = 58;
        riskLevel = 'medium';
        riskLabel = 'Medium Risk';
        shortBadge = `Medium (දින ${currentIdleDays})`;
        summaryText = `තවම ගෙවීමක් නැත (දින ${currentIdleDays}) — මධ්‍යම අවදානම`;
      } else {
        riskScore = 24;
        riskLevel = 'new';
        riskLabel = 'නව ණය';
        shortBadge = `නව (දින ${currentIdleDays || 1})`;
        summaryText = `නව ණය ගිණුම (දින ${currentIdleDays || 1}) — තවම ගෙවීම් රටාවක් නැත`;
      }
    } else if (avgDaysToPay !== null) {
      const speedPts =
        avgDaysToPay <= 7 ? 10 :
        avgDaysToPay <= 14 ? 22 :
        avgDaysToPay <= 21 ? 38 :
        avgDaysToPay <= 30 ? 54 :
        Math.min(72, 58 + Math.round((avgDaysToPay - 30) * 0.7));

      const idlePenalty =
        currentOwed <= 0 ? 0 :
        currentIdleDays >= 45 ? 38 :
        currentIdleDays >= 30 ? 28 :
        currentIdleDays >= 20 ? 15 :
        currentIdleDays >= 14 ? 8 : 0;

      const relAdj =
        (currentOwed > 0 && repaymentRate < 35 && allCredits.length >= 3) ? 10 :
        (currentOwed === 0 && repaymentRate >= 90) ? -8 : 0;

      riskScore = Math.max(5, Math.min(99, speedPts + idlePenalty + relAdj));

      if (riskScore >= 65 || (currentOwed > 0 && currentIdleDays >= 30) || (avgDaysToPay >= 31 && currentOwed > 0)) {
        riskLevel = 'high';
        riskLabel = 'High Risk';
        shortBadge = `High Risk (~දින ${avgDaysToPay})`;
        if (avgDaysToPay >= 30) {
          summaryText = `සාමාන්‍යයෙන් දින ${avgDaysToPay}කින් ගෙවයි — මාසෙකට වඩා ප්‍රමාද වීමේ අවදානම වැඩියි (High Risk)`;
        } else if (currentOwed > 0 && currentIdleDays >= 30) {
          summaryText = `සාමාන්‍ය ගෙවීම දින ${avgDaysToPay}ක් වුවත් දැනට දින ${currentIdleDays}ක් ප්‍රමාදයි — අවදානම වැඩියි (High Risk)`;
        } else {
          summaryText = 'මාසෙකට වඩා ප්‍රමාද වීමේ අවදානම වැඩියි (High Risk)';
        }
      } else if (riskScore >= 35 || avgDaysToPay >= 18) {
        riskLevel = 'medium';
        riskLabel = 'Medium Risk';
        shortBadge = `Medium (~දින ${avgDaysToPay})`;
        summaryText = `මොහු සාමාන්‍යයෙන් දින ${avgDaysToPay}කින් ගෙවනවා (මධ්‍යම අවදානම)`;
      } else {
        riskLevel = 'low';
        riskLabel = 'Low Risk';
        shortBadge = `Low (~දින ${avgDaysToPay})`;
        summaryText = `මොහු සාමාන්‍යයෙන් දින ${avgDaysToPay}කින් ගෙවනවා (විශ්වාසදායකයි)`;
      }

      if (currentOwed > 0) {
        const expectedInDays = avgDaysToPay - currentIdleDays;
        if (expectedInDays > 0) {
          predictionHint = `පැරණි රටාව අනුව තව දින ~${expectedInDays}කින් ගෙවීමට ඉඩ ඇත`;
        } else if (expectedInDays === 0) {
          predictionHint = 'සාමාන්‍ය ගෙවීම් දිනය අදයි';
        } else {
          predictionHint = `සාමාන්‍ය කාලය (දින ${avgDaysToPay}) ඉක්මවා දින ${Math.abs(expectedInDays)}ක් ගත වී ඇත`;
        }
      }
    }

    profiles[debtor.id] = {
      debtorId: debtor.id,
      riskScore,
      riskLevel,
      riskLabel,
      shortBadge,
      avgDaysToPay,
      currentIdleDays,
      repaymentRate,
      paymentCount: payments.length,
      creditCount: allCredits.length,
      totalPayments,
      lastPaymentDate: lastPay > 0 ? new Date(lastPay) : null,
      lastActivityDate: lastAct > 0 ? new Date(lastAct) : null,
      summaryText,
      predictionHint
    };
  });

  return profiles;
}
