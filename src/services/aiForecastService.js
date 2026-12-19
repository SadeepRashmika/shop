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
      if (line.id) recordSale(salesById, line.id, qty, daysAgo);
      if (line.name) recordSale(salesByName, line.name.trim().toLowerCase(), qty, daysAgo);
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

    if (dailyVelocity <= 0.02) return;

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
